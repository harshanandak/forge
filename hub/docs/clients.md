# Connect a Forge hub client

> The Hub is paused until after the cloud launch and is not ready for use.
> It ships off by default and has not been released.
> Do not release it or turn it on until forge-2240 lands.
>
> When the Hub restarts, agents in Slack-enabled sessions will answer through the
> explicit Hub reply tool using exact item IDs. With Slack off, the reply tool is not
> offered and agents answer with `send`. T3 final messages will no longer auto-post
> (forge-2240).

Use a person bearer for MCP. Use a separate host key file for the Claude Code hooks. Load the bearer into the client's environment as `FORGE_HUB_TOKEN`.

Choose the hub URL from your deployment. For a local hub, use the numeric loopback address configured in `allowedHosts`, such as `http://127.0.0.1:3775` or `http://[::1]:3775`. Keep any configured base path. Set `FORGE_HUB_URL` to the base without a trailing slash or the `/mcp` suffix. Remote hook connections use HTTPS.

## Claude Code

Add this to the client MCP configuration. Claude Code expands the environment references.

```json
{
  "mcpServers": {
    "forge-hub": {
      "type": "http",
      "url": "${FORGE_HUB_URL}/mcp",
      "headers": { "Authorization": "Bearer ${FORGE_HUB_TOKEN}" }
    }
  }
}
```

When the hub's hooks are enabled, install the following hook settings. The `node` command on the hook host's PATH must be Node 24 or newer. Replace the placeholder with the absolute installation path. Keep the quotes around each script path.

```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node \"<absolute path>/bin/session-start.mjs\""
          }
        ]
      }
    ],
    "PreToolUse": [
      {
        "matcher": ".*",
        "hooks": [
          {
            "type": "command",
            "command": "node \"<absolute path>/bin/pre-tool.mjs\"",
            "onFailure": "block"
          }
        ]
      }
    ]
  }
}
```

Set `FORGE_HUB_HOST_KEY_FILE` to the protected key file outside any repository or agent working directory. Use owner-only access (mode 0600 on POSIX). Install both entries only when hooks are enabled. If you rename the MCP server, set `FORGE_HUB_MCP_SERVER` to the configured name.

The PreToolUse setting requires Claude Code 2.1.295 or newer. The hooks are a local guard against accidental execution after an untrusted read. The server boundary checks person credentials and the named session's mode. An agent acting deliberately as the same OS user can access files its user can read, and the owner can remove the hooks. The local Forge guard runs on Claude Code. Codex and OpenCode rely on the server boundary. While the hub is unavailable, the Claude guard still permits reads that resolve inside the working directory. Other tools need a fresh hub response.

SessionStart prints the registered Forge session ID as best-effort context. Call `hello` with `host: "claude"`, that `sessionId` and the intended projectId before using `inbox` or `wait`. Use the same registered ID for every Forge tool. If you need a different project, start a new Claude session and register it before binding that project.

For a forked Claude Code session (`source: "fork"`), SessionStart prints `Forge hub unavailable: INVALID_INPUT` and leaves the session unregistered.

## Codex

Use a literal URL in the client settings. Put the bearer in the named environment variable.

```toml
[mcp_servers.forge-hub]
url = "http://127.0.0.1:3775/mcp"
bearer_token_env_var = "FORGE_HUB_TOKEN"
```

## OpenCode

OpenCode v2 uses `mcp.servers`.

```json
{
  "mcp": {
    "servers": {
      "forge-hub": {
        "type": "remote",
        "url": "http://127.0.0.1:3775/mcp",
        "oauth": false,
        "headers": { "Authorization": "Bearer {env:FORGE_HUB_TOKEN}" }
      }
    }
  }
}
```

OpenCode v1 puts the same `forge-hub` object directly under `mcp`.

Codex and OpenCode can open a session with `hello`. Pass `host: "codex"` or `host: "opencode"` and the intended `projectId`, then use the returned `sessionId` for `inbox` and `wait`.

## Messages and recovery

On the hub host, with CLI messaging enabled, `forge-hub inbox --person <personId> --project <projectId>` returns a session id. Use `--session <sessionId>` to reuse it. Acknowledge handled items with `--ack <id>,<id>` and use `--limit <n>` to bound the result.

Send through `forge-hub send --person <personId> --project <projectId> --session <sessionId> --to <personId> --stdin`. Use `--file <path>` in place of `--stdin` to read a file. Use `--target-session <sessionId>` to name a recipient session. Enter message text through the chosen input. CLI messages carry no owner approval.

Persist the `sessionId` and `projectId` together after binding. After a dropped connection, reconnect and initialize MCP. When the saved project matches the intended project, call `hello` with the saved `sessionId` and intended projectId before `inbox` or `wait`. If the saved project differs or is unknown, open a fresh session in the intended project. On hooked Claude, start a fresh Claude session and use its registered ID.

Redelivered items carry `redelivered: true`. Never automatically retry `ask`, `reply` or `send` after a lost response. Reconcile through the inbox, the Slack thread or the last known `pendingTo` before trying again. A transport header gives no owner proof.

A T3 agent link forwards T3 operations. Remote Forge MCP still needs its own port reachability and person bearer. Check T3 port forwarding on the installed version. The local port can change, and forwarding ends when the desktop app quits. Use the explicit Forge `reply` tool to answer an inbox conversation. Without a working doorbell, check for updates using `inbox` and `wait` with the bound session.
