import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
  type ClientCapabilities,
} from "@modelcontextprotocol/sdk/types.js";
import { mcpServerURL, packageVersion } from "./config.js";
import { getAccessToken, type GetAccessTokenOptions } from "./oauth.js";

const uiExtension = "io.modelcontextprotocol/ui";

// Forward only the UI extension. Sampling, elicitation, roots and tasks would
// require additional proxy handlers before this bridge could advertise them.
export function appCapabilities(capabilities?: ClientCapabilities): ClientCapabilities {
  const ui = capabilities?.extensions?.[uiExtension];
  return ui ? { extensions: { [uiExtension]: structuredClone(ui) } } : {};
}

export function createAuthorizedFetch(
  resolveToken: (options: GetAccessTokenOptions) => Promise<string> = getAccessToken,
  baseFetch: FetchLike = fetch,
): FetchLike {
  return async (url, init) => {
    if (init?.signal?.aborted) {
      throw init.signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
    }
    const token = await resolveToken({ interactive: true });
    if (init?.signal?.aborted) {
      throw init.signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
    }
    const headers = new Headers(init?.headers);
    headers.set("Authorization", `Bearer ${token}`);
    const response = await baseFetch(url, { ...init, headers });
    if (init?.signal?.aborted) {
      await response.body?.cancel().catch(() => {});
      throw init.signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
    }
    if (response.status !== 401) {
      return response;
    }

    await response.body?.cancel().catch(() => {});
    const refreshedToken = await resolveToken({
      interactive: true,
      forceRefresh: true,
      rejectedToken: token,
    });
    if (init?.signal?.aborted) {
      throw init.signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
    }
    const retryHeaders = new Headers(init?.headers);
    retryHeaders.set("Authorization", `Bearer ${refreshedToken}`);
    return baseFetch(url, { ...init, headers: retryHeaders });
  };
}

async function connectRemote(capabilities: ClientCapabilities): Promise<Client> {
  const client = new Client(
    { name: "ditto-mcp-stdio-bridge", version: packageVersion },
    { capabilities },
  );
  const transport = new StreamableHTTPClientTransport(new URL(mcpServerURL()), {
    fetch: createAuthorizedFetch(),
  });
  try {
    await client.connect(transport);
  } catch (error) {
    await client.close().catch(() => {});
    throw error;
  }
  return client;
}

function isResettableRemoteError(error: unknown): boolean {
  return error instanceof StreamableHTTPError && (error.code === 401 || error.code === 404);
}

export function createStdioBridge(connect = connectRemote): Server {
  const server = new Server(
    {
      name: "ditto-memory",
      version: packageVersion,
    },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
    },
  );

  // The local initialize must finish before creating the upstream client:
  // otherwise the backend never learns that the real host supports MCP Apps.
  // Concurrent initial requests share a connection; a failed login/connect or
  // mid-session auth/session failure retires the upstream client so later
  // requests reconnect without interrupting sibling in-flight calls.
  interface ManagedRemote {
    pending: Promise<Client>;
    inFlight: number;
    retired: boolean;
    closed: boolean;
  }

  let remote: ManagedRemote | undefined;
  const retiredRemotes = new Set<ManagedRemote>();
  let closed = false;

  const closeManaged = (entry: ManagedRemote) => {
    if (entry.closed) return;
    entry.closed = true;
    retiredRemotes.delete(entry);
    void entry.pending.then((client) => client.close()).catch(() => {});
  };

  const retireRemote = (entry: ManagedRemote) => {
    if (remote === entry) {
      remote = undefined;
    }
    entry.retired = true;
    if (entry.inFlight === 0) {
      closeManaged(entry);
    } else {
      retiredRemotes.add(entry);
    }
  };

  const getRemote = (): ManagedRemote => {
    if (closed) {
      return {
        pending: Promise.reject(new Error("Ditto MCP bridge is closed")),
        inFlight: 0,
        retired: true,
        closed: true,
      };
    }
    if (!remote) {
      const entry: ManagedRemote = {
        pending: Promise.resolve(undefined as unknown as Client),
        inFlight: 0,
        retired: false,
        closed: false,
      };
      entry.pending = connect(appCapabilities(server.getClientCapabilities()))
        .then((client) => {
          const prevOnClose = client.onclose;
          client.onclose = () => {
            if (remote === entry) {
              remote = undefined;
            }
            entry.retired = true;
            entry.closed = true;
            retiredRemotes.delete(entry);
            prevOnClose?.();
          };
          return client;
        })
        .catch((error) => {
          if (remote === entry) {
            remote = undefined;
          }
          entry.retired = true;
          entry.closed = true;
          retiredRemotes.delete(entry);
          throw error;
        });
      remote = entry;
    }
    return remote;
  };

  const withRemote = async <T>(call: (client: Client) => Promise<T>): Promise<T> => {
    const entry = getRemote();
    entry.inFlight++;
    try {
      const client = await entry.pending;
      return await call(client);
    } catch (error) {
      if (isResettableRemoteError(error)) {
        retireRemote(entry);
      }
      throw error;
    } finally {
      entry.inFlight--;
      if (entry.retired && entry.inFlight === 0) {
        closeManaged(entry);
      }
    }
  };

  server.onclose = () => {
    closed = true;
    const active = remote;
    remote = undefined;
    if (active) {
      closeManaged(active);
    }
    for (const entry of [...retiredRemotes]) {
      closeManaged(entry);
    }
  };

  server.setRequestHandler(ListToolsRequestSchema, async (request) => {
    return withRemote((client) => client.listTools(request.params));
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    return withRemote((client) => client.callTool(request.params));
  });

  server.setRequestHandler(ListResourcesRequestSchema, async (request) => {
    return withRemote((client) => client.listResources(request.params));
  });

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    return withRemote((client) => client.readResource(request.params));
  });

  server.setRequestHandler(ListResourceTemplatesRequestSchema, async (request) => {
    return withRemote((client) => client.listResourceTemplates(request.params));
  });

  return server;
}

export async function serveStdio(): Promise<void> {
  const server = createStdioBridge();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
