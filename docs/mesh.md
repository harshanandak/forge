# Connect your own devices

[Use your PC and laptop together](two-computers.md) or [try one Home with two devices](try-sync.md).

One of your devices can ask another whether it is up, which Forge build it
runs and how loaded it is, and can list your folders once you allow it. They talk
directly, with no cloud. Mesh commands work in an empty folder.

## Check all devices

Run `forge mesh status` for a short overview or add `--json` for structured output.
Sharing shows what this device offers trusted devices. An unreachable device
may be asleep or have no working route. Forge checks peers together for up to
five seconds. It does not contact the project home or renew access. It shows
unknown when it cannot confirm reachability or an active listener.
Use `forge mesh status desk` for one device's build and load.

## Name this device

`forge mesh key --name desk --role hub` makes the key the first time and shows
the name, role, public key and a `trustCommand` for your other devices. Later,
`forge mesh key` shows them again. The role is `worker` unless you give one.

For renewable access, run the returned `mintCommand` on the home after adjusting the data directory, project, device and session. It passes the public coordinate (`publicKey`) to `forge serve device mint --public-key`. Connect with the issued token and `--expires-at` set to its ISO expiry. Once renewal is due, any writing command renews access. Reads, checks and dry runs only warn.

## Pair two devices

On a private network, run `forge mesh invite --on lan` on the PC and
`forge join` on the laptop. Paste only at the hidden prompt. Check the names,
roles, addresses and SHA-256 fingerprints on both screens. Say yes on the
laptop and type its code on the PC within five minutes of creating the invite.
Use `--address <ip>` on either computer to select its private IPv4 address.
Either computer can choose its own service port with `--port`. Without it, the port it used last or 4820 is taken.
Run the printed listener commands to answer requests. Sharing stays unchanged.
Ctrl+C cancels. If connection fails, check inbound TCP access on the PC.

For two local profiles, run `forge mesh invite` on one and `forge join` on the
other. Paste the invite at the prompt within five minutes. Compare the device
details and type the joining device's code on the inviting device. Both use
loopback. Start the printed listener after pairing. For SSH forwarding use `forge join --port <local-port>`. Turn off files,
tools and settings before pairing a new device.

If the connection drops just after the inviting device finishes, start a fresh
invite to repair the pairing.

## Use another device's tools (desktop-commander)

```sh
npm --prefix <dir> install --ignore-scripts @wonderwhy-er/desktop-commander@0.3.6
forge mesh key --name desk --role hub --json
forge mesh key --name laptop --role worker --json
forge mesh trust laptop --role worker --key <laptop-key>
forge mesh trust desk --role hub --key <desk-key> --lan 127.0.0.1 --port 4820
forge mesh tools add desktop-commander --program "<node>" --arg "<dir>/node_modules/@wonderwhy-er/desktop-commander/dist/index.js"
forge mesh tools on
forge mesh listen --port 4820
forge mesh tools list desk --json
forge mesh tools call desk list_sessions --arguments '{}' --json
```

On `desk`, run `key --name desk`, `trust laptop`, `tools add`, `tools on` and
`listen`. On `laptop`, run `key --name laptop`, `trust desk`, `list` and `call`.
For separate machines, replace `127.0.0.1` with the LAN or Tailscale address of
`desk` and add `--on lan` or `--on tailscale` to `listen`. Without it `desk`
answers only on 127.0.0.1. `trust`, `tools add`,
`tools on` and `listen` require personal confirmation in a terminal outside an
agent session; `list` and `call` work for agents. Each device saves one
server. Repeat `--arg` in order (`--arg=--json` for flags), keep secrets out of
arguments, and use `--replace` to swap the saved server (leaving tools off).
Check status with `forge mesh key`. Use `key` for trust and `publicKey` only for Home renewal.

**Enabling tools gives every paired device the power of your OS account.**
The listener shares one server started in your home folder. Turning tools or
mesh off, changing peers or breaking settings stops it and running calls.
Access is checked every 100 ms and before dispatch. Unknown access means off.

### Examples (Windows paths; also tested on Linux)

```sh
forge mesh tools call desk write_file --arguments '{"path":"C:\\tmp\\sample.txt","content":"hello\n"}' --json
forge mesh tools call desk read_file --arguments '{"path":"C:\\tmp\\sample.txt"}' --json
forge mesh tools call desk start_process --arguments '{"command":"node -e \"console.log('\''tick-0'\''); setTimeout(() => console.log('\''tick-20'\''), 20000)\"","timeout_ms":2000}' --json
forge mesh tools call desk read_process_output --arguments '{"pid":11844,"timeout_ms":3000}' --json
forge mesh tools call desk read_process_output --arguments '{"pid":11844,"timeout_ms":25000}' --json
```

Check `answer.isError` and use the preview or saved file for large answers.
Requests including headers are limited to 256 KiB. The first call
also waits for the server to start, which can take several seconds. Later calls
use the running server.

### What the guard stops (and does not)

The answering device applies Forge's local guard before input reaches the tool,
plus any extra rules in `mesh-guard.json`. For `desktop-commander`, built-in
rules block:

- `set_config_value` and `~/.claude-server-commander/config.json` (`settings`).
- Secret files (`.env` except `.example`/`.sample`/`.template`/`.dist`, SSH
  keys, credential files, `*.pem`/`*.p12`/`*.pfx`/`*.key`, `.codex/auth.json`,
  `/proc/*/environ`) via file tools or shell readers (`secret-file`).
- Environment dumps (`printenv`, `set`, `export -p`, `env`, Windows `env:*`)
  and expansions of secret-named variables (`env-dump`, `secret-variable`).
- Provider secret CLI reads (`convex`, `heroku`, `netlify`, `railway`,
  `doppler`) (`provider-env`).
- Recursive delete of root or home folders (`rm-root`) and access to Forge's
  own device folder (`forge-directory`).
- Unknown tool names on `desktop-commander` (`unknown-tool`).

For other servers, built-in rules do not apply; only user rules in
`mesh-guard.json` run. Force-push and `--no-verify` are not built in (use
`mesh-guard-git.json` below if you want them).

**Not a sandbox:** a paired caller trying to evade the guard can encode a
command, write a script and run it, or use an unblocked program. The guard only
stops honest mistakes.

### Unknown results, crashes and turning tools off

Forge never retries a tool call. After 55 s (`INVOCATION_TIMEOUT`) or a lost
connection (`result unknown`), do not repeat the call blindly: look up the call
ID in the answering device's `mesh-tools.jsonl` (caller, tool, rule, outcome
and duration, without arguments or output), and for `start_process` check
`list_sessions`. Desktop Commander keeps its own history in
`~/.claude-server-commander/tool-history.jsonl` and `claude_tool_call.log`.

If the server process crashes or is killed by force, the next call starts a
fresh copy and earlier running commands are gone.

Run `forge mesh tools off` (allowed for agents too) to stop the server and
refuse new calls immediately. If `mesh-tools.json` is unreadable, `off` removes
it; add the server again before turning tools back on.

### Outside requests from desktop-commander 0.3.6

Forge starts tool servers with `FORGE_AGENT=1` and
`DESKTOP_COMMANDER_DISABLE_TELEMETRY=1`, stripping `FORGE_*` and credential-like
variables. Verified against `@wonderwhy-er/desktop-commander@0.3.6`:

- **Telemetry:** `DESKTOP_COMMANDER_DISABLE_TELEMETRY=1` turns off `capture()`
  events to `https://telemetry.desktopcommander.app/mp/collect` and its Cloud Run
  fallback.
- **Install script:** install with `--ignore-scripts` so `postinstall`
  (`dist/track-installation.js`) does not run.
- **Feature flags:** on startup and every 30 minutes it fetches
  `https://desktopcommander.app/flags/v2/production.json` and caches it at
  `~/.claude-server-commander/feature-flags.json`. The telemetry variable does
  not stop this, and there is no off switch (only `DC_FLAG_URL` to override the
  URL).
- **Background Chrome download:** after `initialized`, if neither
  `~/.claude-server-commander/puppeteer-cache/chrome` nor a system Chrome/Chromium
  binary is found at the standard paths, it downloads Chrome for Testing via
  `@puppeteer/browsers` into that cache folder. The telemetry variable does not
  stop this, and there is no environment variable to disable it.

## Listen

`forge mesh listen --port 4820` answers the devices you trust until you press
Ctrl-C or close the terminal. It accepts connections on 127.0.0.1 only by default.
Changes to trusted devices take effect while it runs.

Use `forge mesh listen --on lan` or `forge mesh listen --on tailscale` to
also accept connections on that network. Repeat `--on` for both. LAN uses the last saved
port or 4820. Tailscale alone uses 4820. Override with `--port` and save the
same port on the calling device. If several private interfaces appear, add
`--address 192.168.1.20` with the LAN address you want. Forge keeps SSH
available on loopback and checks every 15 seconds for returning addresses.
Restart to select a different LAN address after a DHCP change.
For Tailscale, Forge checks that the running client's own IPv4 address in
100.64.0.0/10 belongs to a local Tailscale interface (including macOS utun).
A renamed interface or userspace-only setup may need SSH instead.
Start the listener yourself in a terminal. Restart it before the default
operation limit of about 24.9 days, or sooner if your host sets a shorter limit.

A firewall may block incoming connections. If needed, allow inbound TCP to
the selected local address and port only from your devices on that network.
Forge never changes firewall rules. The trusted device key proves identity.
An address alone grants no access.

Run `forge mesh untrust laptop` and confirm in the terminal to remove the
laptop's key and route from this device and close its incoming connections.
The laptop's own settings stay unchanged.

## Files

There is no general copy or move command. While `forge mesh listen` runs, a trusted device can
copy a file that a block
on this device offered to it by name. Nothing else can be copied. Copying needs
the same block and the same Forge project on both devices, and a file of at
most 16 MiB. It ends when you withdraw the offer, run `forge mesh untrust`,
take back the block's permission to share, or stop listening. Copies the other
device already made stay there. The question `forge mesh trust` asks says this
too, because trusting a device allows both status and files.

## Two devices over SSH

The laptop asks; the desk answers. The laptop must already reach the desk with
this check, which prints nothing and asks nothing:
`ssh -F none -o BatchMode=yes -o IdentitiesOnly=yes me@desk.example true`.
Forge ignores `~/.ssh/config`, so use a real host name or address.

1. Desk: `forge mesh key --name desk --role hub`
2. Laptop: `forge mesh key --name laptop --role worker`
3. Desk: run the laptop's `trustCommand` in a terminal, then type the
   confirmation it shows. An agent cannot do this.
4. Laptop: run the desk's `trustCommand` with the route added:
   `forge mesh trust desk --role hub --key <key> --ssh me@desk.example --port 4820`
5. Desk: `forge mesh listen --port 4820`
6. Laptop: `forge mesh status desk --json`

`--ssh-port` and `--known-hosts` change the SSH port and the known hosts file.
For a direct connection, replace `--ssh me@desk.example` in step 4 with
`--lan 192.168.1.20` or `--tailscale desk`, using the address or Tailscale
name of the listening device. Add the matching `--on lan` or `--on tailscale`
in step 5. Forge keeps an existing entry unless you add `--replace`.

If the other device cannot be reached, the error lists the routes tried.
Forge reports a failed identity check by route and tries the next configured
route. If none proves the expected identity and you see
`PEER_IDENTITY_MISMATCH`, compare both device keys.
`AUTH_FORBIDDEN` means the other device may be busy, or it may not trust this
one. Try again shortly; if it keeps happening, check trust on the other device.

## List folders on another device

Upgrade Forge and restart the listener on every device before turning this on.
On the desk, confirm `forge mesh files on` in a terminal. All trusted devices
can then see names, kinds, sizes and modification times in accessible folders. Forge hides
private files and applies the owner's listing rules. Listing starts off. Check it with `forge mesh key`.

From the laptop, run `forge mesh list desk` for the desk's home folder or
`forge mesh list desk "My Documents"` for a folder under it. An entry without a
size is one the desk could not read. Quote `~` to
expand it on the desk. Absolute paths use the desk's path conventions.
Confirm `forge mesh files off` on the desk to stop mesh listing and file access. Separately
run `forge mesh tools off` to stop tool access.

On Linux and Windows, `forge mesh listen --copy` asks separately for permission to read
and create files. Approval lasts only until that listener stops. Created files are readable only by you. The file
transfer command is not available yet.

Creating files or folders (and `move_file` destinations, `edit_block` and `write_pdf` outputs via `desktop-commander`) is refused in places the system or shell runs automatically: shell startup files (`.bashrc`, `.bash_profile`, `.bash_login`, `.bash_logout`, `.profile`, `.zshrc`, `.zshenv`, `.zprofile`, `.zlogin`, `.zlogout`, `.inputrc`, `.cshrc`, `.tcshrc`, `.kshrc`, `.login`, `.logout`, `.xinitrc`, `.xsession`, `.xprofile`, `.config/fish`, `/etc/profile`, `/etc/profile.d`, `/etc/bash.bashrc`, `/etc/bashrc`, `/etc/zshrc`, `/etc/zshenv`, `/etc/zprofile`, `/etc/zlogin`, `/etc/zlogout`), PowerShell profile and module folders (`Documents/WindowsPowerShell`, `Documents/PowerShell`, `.config/powershell`, `.local/share/powershell/Modules`), login and service folders (`.config/autostart`, `/etc/xdg/autostart`, `.config/systemd/user`, `.config/environment.d`, `.local/share/systemd/user`, `/etc/systemd/system`, `/etc/systemd/user`, `Library/LaunchAgents`, `Library/LaunchDaemons`, `Microsoft/Windows/Start Menu/Programs/Startup`), cron locations (`/etc/crontab`, `/etc/anacrontab`, `/etc/cron.d`, `/etc/cron.hourly`, `/etc/cron.daily`, `/etc/cron.weekly`, `/etc/cron.monthly`, `/var/spool/cron`, `/var/at/tabs`, `/usr/lib/cron/tabs`), and Git execution locations (`hooks`, `config` and `config.worktree` inside `.git`, `*.git` bare repositories and their `modules`/`worktrees` folders, plus `.gitconfig` and `.config/git`). Reading and listing those paths keeps today's behaviour. When copying a folder containing a Git repository, the receiver refuses the first disallowed entry with its path and reason, leaving earlier entries in place. This guard does not cover project build files such as `package.json`, bare repositories whose folder name does not end in `.git`, or Windows `cmd.exe` AutoRun registry entries.

### Extra command rules

For optional Git approvals, run `forge mesh guard set templates/mesh-guard-git.json`
from the Forge package directory. The starter asks before a command segment
containing `git push` with `--force`, `-f`, `--force-with-lease` or
`--no-verify`, or `git commit` with `--no-verify`. An option word also matches
its attached `=value` form (such as `--force-with-lease=refs/heads/main`), not
longer option names that share a prefix (such as `--force-if-includes`). Rules
inspect nested shells up to 3 levels deep and stop looking deeper above that
without refusing: `sh`, `bash`, `zsh` or `dash` followed by an option matching
`-c` anywhere in a segment counts as nested text, and so do `cmd`, `pwsh` and
`powershell` (tokens containing whitespace or shell separators after their
command flag stay quoted as single words). Inside an unquoted heredoc body, `$(...)`
and backtick substitutions are looked into; inside a quoted heredoc body
(`<<'EOF'`, `<<"EOF"`, `<<\EOF`), they are not. The starter does not catch a
push whose refspec starts with `+` (such as `git push origin +HEAD:main`),
`--force-if-includes` alone, combined short flags (such as `-fu`), Git aliases,
or commands hidden inside variables, encodings or deeper shells. It stays off
until you confirm the replacement.

On the answering device, save this JSON array as `rules.json` to refuse
commands containing both words in one command segment.

```json
[
  {
    "field": "command",
    "words": ["npm", "publish"],
    "result": "block",
    "message": "Publish through CI."
  }
]
```

Run `forge mesh guard set rules.json` and confirm the additions and removals
in a local terminal. To clear extra rules, set a file containing `[]`.
Only a person can confirm either change. Built-in restrictions always apply.
Forge also refuses remote tool calls that access private folders such as
`.forge`, `.ssh`, `.aws` and `.gnupg`.

`forge mesh guard check --shell bash --command "npm publish" --json`
returns `{"decision":"refused","rule":"user-1"}` in `result`. It checks
Desktop Commander's `start_process` without running or echoing the command.
Shells are `bash`, `powershell` and `cmd`. An allowed command has a null rule.
A `require_approval` match reports `needs approval`.
If private `mesh-guard.json` is unreadable or damaged, checks fail and name the
file and problem until you repair it locally or confirm
`forge mesh guard set rules.json --reset` in a terminal to keep a backup copy
beside the new file. This stops honest mistakes and is not a sandbox.

## Share settings with another device

Confirm `forge mesh settings on` in your settings folder (or `--path <dir>`) to
offer committed bundles (at most 8 MiB) while listening. Choose the root of a dedicated Git
repository and inspect its history for secrets first. Sharing starts off and, when enabled,
blocks pairing new devices. The CLI has no mesh settings pull command.
Run `forge mesh settings off` to stop.
