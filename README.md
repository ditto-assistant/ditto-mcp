# HeyDitto MCP

HeyDitto MCP is from [HeyDitto](https://heyditto.ai), formerly Ditto. [Read the MCP docs](https://heyditto.ai/docs/mcp-server).

This local stdio bridge for HeyDitto memory handles browser OAuth authorization locally and proxies MCP traffic over stdio to HeyDitto's hosted Streamable HTTP server at `https://api.heyditto.ai/mcp`.

- **Package**: `@heyditto/mcp` (MIT, Node `22.23.4+`, binary `ditto-mcp`).

## Quick Start

Install locally with `npm i @heyditto/mcp`.

Add to your MCP client config (Claude Desktop, Cursor, etc.):

```json
{
  "mcpServers": {
    "ditto": {
      "command": "npx",
      "args": ["-y", "@heyditto/mcp", "stdio"]
    }
  }
}
```

## Commands

```bash
npx -y @heyditto/mcp login     # authenticate with HeyDitto via browser OAuth
npx -y @heyditto/mcp status    # inspect stored session/config status
npx -y @heyditto/mcp stdio     # run the stdio MCP bridge (triggers login if needed)
npx -y @heyditto/mcp logout    # clear local OAuth credentials
```

## Environment Variables

- `DITTO_API_BASE`: HeyDitto API base URL (default `https://api.heyditto.ai`).
- `DITTO_CONFIG_DIR`: directory for local OAuth credentials (default `$XDG_CONFIG_HOME/heyditto/mcp` or `~/.config/heyditto/mcp`).

## MCP Apps Passthrough

The bridge waits for local host initialization, forwards the host's `io.modelcontextprotocol/ui` extension capability when opening the upstream MCP session, preserves tool/resource/result metadata, and keeps text-only hosts on the standard tool path. The HeyDitto backend owns all UI resources, tools, authorization, and text fallbacks — the bridge never implements a UI or second tool catalog.

## Development

Requires Node `22.23.4+` (`.nvmrc`). Defined in [package.json](package.json) and [Justfile](Justfile):

```bash
npm ci
npm run check          # tsc -p tsconfig.json --noEmit (just check)
npm run build          # compile dist/ (just build)
npm test               # build + node --test test/*.test.mjs (offline; no real HeyDitto login)
just verify            # check + build + npm pack --dry-run
just local-status      # run against http://localhost:3400 (also local-login, local-stdio)
```

| Path | Purpose |
| --- | --- |
| `src/cli.ts` | CLI commands (`login`, `status`, `stdio`, `logout`, `config`) |
| `src/stdio.ts` | Stdio ↔ Streamable HTTP MCP proxy and `io.modelcontextprotocol/ui` passthrough |
| `src/oauth.ts`, `src/browser.ts`, `src/store.ts`, `src/config.ts` | OAuth browser flow, credential store, and config resolution |
| `test/stdio.test.mjs` | End-to-end two-hop MCP transport tests using official SDK transports |
| `.github/workflows/ci.yml` | PR check (`npm ci --ignore-scripts`, `npm run check`, `npm test`) |
| `.github/workflows/publish.yml` | `semantic-release` publish to npm on pushes to `main` |

## Agent Guidance

- **Conventional commits & squash merges**: `publish.yml` runs `semantic-release` on `main` — use conventional PR titles (`feat:`, `fix:`, `docs:`, `chore:`) and never manually bump `package.json` `version` or commit `dist/`.
- **Thin bridge invariant**: keep tool definitions, authorization, and UI resources in `ditto-assistant/backend`; `ditto-mcp` is strictly an authenticated stdio transport bridge.
- **Offline tests**: keep `npm test` runnable without network credentials or mutating a real HeyDitto account.

## License

[MIT](LICENSE)
