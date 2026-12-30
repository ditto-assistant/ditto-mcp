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
    const token = await resolveToken({ interactive: true });
    const headers = new Headers(init?.headers);
    headers.set("Authorization", `Bearer ${token}`);
    const response = await baseFetch(url, { ...init, headers });
    if (response.status !== 401 || init?.signal?.aborted) {
      return response;
    }

    await response.body?.cancel().catch(() => {});
    const refreshedToken = await resolveToken({
      interactive: true,
      forceRefresh: true,
      rejectedToken: token,
    });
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
  // mid-session auth/session failure resets the upstream client so later
  // requests can recover rather than poisoning the bridge permanently.
  let remote: Promise<Client> | undefined;
  let closed = false;
  const resetRemote = (target: Promise<Client>) => {
    if (remote !== target) return;
    remote = undefined;
    void target.then((client) => client.close()).catch(() => {});
  };
  const getRemote = (): Promise<Client> => {
    if (closed) return Promise.reject(new Error("Ditto MCP bridge is closed"));
    if (!remote) {
      const pending = connect(appCapabilities(server.getClientCapabilities()))
        .then((client) => {
          const prevOnClose = client.onclose;
          client.onclose = () => {
            if (remote === pending) {
              remote = undefined;
            }
            prevOnClose?.();
          };
          return client;
        })
        .catch((error) => {
          if (remote === pending) {
            remote = undefined;
          }
          throw error;
        });
      remote = pending;
    }
    return remote;
  };
  const withRemote = async <T>(call: (client: Client) => Promise<T>): Promise<T> => {
    const pending = getRemote();
    const client = await pending;
    try {
      return await call(client);
    } catch (error) {
      if (isResettableRemoteError(error)) {
        resetRemote(pending);
      }
      throw error;
    }
  };
  server.onclose = () => {
    closed = true;
    const active = remote;
    remote = undefined;
    void active?.then((client) => client.close()).catch(() => {});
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
