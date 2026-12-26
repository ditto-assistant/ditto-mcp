# HeyDitto MCP memory server

Keep a project decision available when you switch from Claude Code to Cursor. Both clients can connect to the same [HeyDitto memory](https://heyditto.ai/product/memory) over Streamable HTTP. This repository contains the local bridge for clients that need stdio.

## Connect Claude Code

Run this in your project, then open Claude Code and use `/mcp` to sign in.

```sh
claude mcp add --transport http heyditto https://api.heyditto.ai/mcp
```

## Connect Cursor

[Add HeyDitto to Cursor](https://cursor.com/install-mcp?name=heyditto&config=eyJ1cmwiOiJodHRwczovL2FwaS5oZXlkaXR0by5haS9tY3AifQ%3D%3D). Review the server URL, confirm the installation and sign in with the same account.

For manual setup, add `"heyditto": { "url": "https://api.heyditto.ai/mcp" }` inside `mcpServers` in `~/.cursor/mcp.json`. Choose one setup method per client.

## Test recall across tools

1. In Claude Code, ask “Save this to HeyDitto memory. Project Juniper uses UTC for invoice dates because customers work across time zones.” Confirm the save succeeded.
2. Start a fresh chat in Cursor. Ask “Search HeyDitto memory for Project Juniper. Which time zone should invoice tests use, and why?”
3. Check that the result includes UTC and the reason. If it comes up empty, check the signed-in account and tool permissions in both clients.

Connecting a client does not automatically save every conversation. See the [MCP setup guide](https://heyditto.ai/docs/mcp-server) for other clients and sign-in help.

## Local stdio bridge

Use `@heyditto/mcp` when a client requires a local process. The bridge handles browser OAuth locally and forwards requests to the hosted server. It requires Node.js in a [supported version range](./package.json).

Install locally with `npm i @heyditto/mcp`.

Add this entry to your client configuration.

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
| `.github/workflows/publish.yml` | Versions with `semantic-release`, then stages the package on npm for 2FA approval |

## Agent Guidance

- **Conventional commits & squash merges**: `publish.yml` runs `semantic-release` on `main` — use conventional PR titles (`feat:`, `fix:`, `docs:`, `chore:`) and never manually bump `package.json` `version` or commit `dist/`.
- **Thin bridge invariant**: keep tool definitions, authorization, and UI resources in `ditto-assistant/backend`; `ditto-mcp` is strictly an authenticated stdio transport bridge.
- **Offline tests**: keep `npm test` runnable without network credentials or mutating a real HeyDitto account.

## Releases

Merging a releasable commit to `main` runs `.github/workflows/publish.yml` in two jobs. `version` runs semantic-release, tags the version, creates the GitHub release and packs the tarball. It has no npm access. `stage` can reach npm through OIDC, but only downloads that tarball and runs `npm stage publish`. It never installs dependencies or runs package scripts.

A staged version is not public. A maintainer approves it with 2FA on the package page on npmjs.com, or with `npm stage list` and `npm stage approve <stage-id>`. Compare the SHA-512 in the run summary with `npm stage download <stage-id>` first. The tag and GitHub release exist before approval.

If `stage` fails, fix the cause and re-run only that job. Do not publish by hand or add an npm token. If you reject a version, land another `fix:` commit to release the next one.

## License

[MIT](LICENSE)
