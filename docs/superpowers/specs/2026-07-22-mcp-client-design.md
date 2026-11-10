# MCP Client Design (stdio + streamable HTTP)

Date: 2026-07-22  
Status: Approved for implementation (continues reserved “MCP” backlog under aicode safety defaults)

## Goal

Let aicode load external tools from local MCP servers declared in the workspace, register them into the existing tool registry, and execute them under the same approval/hook policy as built-in tools.

## Non-goals (this slice)

- Legacy standalone SSE/WebSocket transports
- MCP resources / prompts / sampling / roots beyond optional ignore
- Auto-installing MCP servers or fetching packages
- OS sandboxing of MCP child processes
- Dynamic tool list refresh mid-turn (reload is explicit)

## Approach

**Implemented: transport-neutral connection + bridge into `ToolRegistry`.**

| Approach | Pros | Cons |
| --- | --- | --- |
| A. Transport-neutral stdio + streamable HTTP client | No new deps; local and remote fixtures share lifecycle and approval | Manual protocol subset |
| B. Vendor full MCP SDK | Spec complete | Dependency weight, version churn for MVP |
| C. Plugin-only shell wrappers | Already exists | Not real MCP; no schema tools |

## Config

Path: `.aicode/mcp.json` (workspace-relative)

```json
{
  "servers": {
   "demo": {
      "transport": "stdio",
      "command": "node",
      "args": ["scripts/mcp-echo-server.js"],
      "env": { "FOO": "bar" },
      "cwd": ".",
      "enabled": true
    }
  }
}
```

Remote servers use an explicit transport and keep bearer material outside the manifest:

```json
{
  "servers": {
    "remote": {
      "transport": "streamable-http",
      "url": "https://mcp.example.test/mcp",
      "authEnv": "MCP_REMOTE_TOKEN",
      "headers": { "X-Org": "demo" },
      "enabled": true
    }
  }
}
```

Rules:

- Missing file → no MCP servers (not an error)
- Invalid JSON / schema → hard error at load (same as plugins)
- Server names: `^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$`
- Stdio uses `command` + optional `args` / `env` / `cwd` / `enabled`
- Streamable HTTP uses `url`, optional non-secret `headers`, and optional `authEnv`
- `enabled: false` skips spawn
- `cwd` defaults to workspace root; must stay inside workspace
- Env is merged over process.env; `AICODE_*` / API key vars are not auto-injected beyond process.env

## Protocol subset

Transports: stdio with **Content-Length** framing and streamable HTTP POST with JSON
or `text/event-stream` responses. SSE data may arrive in arbitrary chunks.

Client lifecycle per server:

1. Spawn child (`stdio: pipe`, `windowsHide: true`)
2. `initialize` request (protocolVersion `2024-11-05`, clientInfo `aicode`)
3. `notifications/initialized`
4. `tools/list` (optional cursor paging until exhausted)
5. On tool call: `tools/call` with `name` + `arguments`
6. On shutdown: send `close` if supported, then kill process; always dispose stdio

Timeouts:

- Initialize: 15s
- tools/list: 15s
- tools/call: 60s default, clamp 1–120s
- HTTP calls abort the underlying fetch on timeout or client close

Failures:

- One server failing to start/init **does not** abort the CLI; surface in `/mcp` and doctor as fail detail; other servers still load
- Unknown/malformed server messages are ignored or mark connection unhealthy without crashing the agent loop

## Tool bridge

Registered name: `mcp_<server>_<tool>` after sanitizing tool name to `[a-zA-Z0-9_]+` (other chars → `_`).

- Description: `[mcp:<server>] <description>`
- inputHint: JSON schema summary or `'{...}'` from inputSchema
- Risk:
  - `annotations.readOnlyHint === true` → `write`
  - else `annotations.destructiveHint === true` → `write`
  - else → `shell` (conservative; needs approval in `ask` mode)
- validate: accept object input; pass through as `arguments`
- execute: `tools/call`; map text content blocks to `output`; `isError` → `ok: false`
- Still goes through registry approval + hooks

Name collisions with built-in tools: skip MCP tool and record warning.

## UX

- Startup: connect enabled servers before REPL/prompt (after plugins)
- `/mcp` → list servers (status, tool count, last error)
- `/mcp reload` → reconnect all
- `/tools` already lists bridged tools
- Doctor: check config parse + report connected count / errors
- Env: `AICODE_MCP=0` disables all MCP loading

## Safety alignment

- Remote URLs reject credentials, redirects, loopback/private/link-local/metadata
  targets, and plaintext `Authorization`; bearer tokens come from `authEnv`
- No auto-push / no remote secrets from MCP config
- MCP tools default to non-read risk so `ask` mode prompts
- Child cwd confined to workspace
- Do not log full tool arguments if they look secret-shaped (reuse existing redaction patterns where applicable)

## Testing

- Framing encode/decode unit tests
- Config normalize / reject invalid
- Fake stdio server process (node script fixture) for initialize + list + call
- Bridge name/risk mapping
- Registry execute with approval deny
- Disabled via `AICODE_MCP=0`
- HTTP JSON response, split SSE response, auth header, timeout, close abort, and SSRF rejection

## Acceptance

- typecheck + full test suite green
- audit includes MCP files/needles
- capability matrix: MCP → Implemented MVP (stdio)
- mock smoke still works with no mcp.json
