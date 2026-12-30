# Connect your own devices

One of your devices can ask another whether it is up, which Forge build it
runs and how loaded it is, and can copy the files you offer it. They talk
directly, with no cloud. The commands work in any folder.

## Name this device

`forge mesh key --name desk --role hub` makes the key the first time and shows
the name, role, public key and a `trustCommand` for your other devices. Later,
`forge mesh key` shows them again. The role is `worker` unless you give one.

For renewable access, run the returned `mintCommand` on the home after adjusting the data directory, project, device and session. It passes the public coordinate (`publicKey`) to `forge serve device mint --public-key`. Connect with the issued token and `--expires-at` set to its ISO expiry. Once renewal is due, any writing command renews access. Reads, checks and dry runs only warn.

## Pair two devices

If the connection drops just after the inviting device finishes, start a fresh
invite to repair the pairing.

## Choose a local tool server

Run `forge mesh tools add desktop-commander --program /opt/bin/desktop-commander`
on the server device. Use an absolute path to an ordinary stdio MCP program.
Repeat `--arg` in order, using `--arg=--json` for flags. Keep secrets out of
arguments. Built-in guard rules know only desktop-commander tools.

Each device saves one server. Adding or replacing it with `--replace` leaves
tools off. Add and `forge mesh tools on` require personal confirmation in a
terminal outside an agent session. Check status with `forge mesh key`.
Any agent can run `forge mesh tools off`. If settings are unreadable, off
removes them. Add the server again before enabling it.

**Enabling tools gives every paired device the power of your OS account.**
The listener shares one server started in your home folder. Turning tools or
mesh off, changing peers or breaking settings stops it and running calls.
Access is checked every 100 ms and before dispatch. Unknown access means off.

The answering device applies Forge’s local guard for Desktop Commander and
any extra rules in `mesh-guard.json`. A block, approval request or failed
check stops the call before input reaches the tool. The guard can miss
disguised commands. Only pair devices you trust.

## Ask another device to run a tool

```sh
forge mesh tools list desk --json
forge mesh tools call desk list_sessions --arguments '{}' --json
```

List shows input schemas. Call accepts a JSON object. Check `answer.isError`
and use the preview or saved file for large answers. Requests including
headers are limited to 256 KiB. After 55 seconds a command may still run.
Forge never retries. If the answer is lost, look up the call ID in the
answering device’s `mesh-tools.jsonl`. It records caller, tool, rule and
outcome without arguments or output. The server may keep its own history.

## Listen

`forge mesh listen --port 4820` answers the devices you trust until you press
Ctrl-C or close the terminal. It accepts connections on 127.0.0.1 only by default.
Changes to trusted devices take effect while it runs.

Use `forge mesh listen --on lan` or `forge mesh listen --on tailscale` to
also accept connections on that network. Repeat `--on` for both. The default
is TCP port 4820 with either option. Override it with `--port` and save the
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

While `forge mesh listen` runs, a trusted device can copy a file that a block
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
`AUTH_FORBIDDEN` means the other device does not trust this one.

## List folders on another device

Upgrade Forge and restart the listener on every device before turning this on.
On the desk, confirm `forge mesh files on` in a terminal. All trusted devices
can then see names, kinds, sizes and modification times in **any folder your
account can access**. Listing starts off. Check it with `forge mesh key`.

From the laptop, run `forge mesh list desk` for the desk's home folder or
`forge mesh list desk "My Documents"` for a folder under it. An entry without a
size is one the desk could not read. Quote `~` to
expand it on the desk. Absolute paths use the desk's path conventions.
Confirm `forge mesh files off` on the desk to stop listing immediately.

### Extra command rules

For optional Git approvals, run `forge mesh guard set templates/mesh-guard-git.json`
from the Forge package directory. The starter covers force pushes (including
`-f` and `--force-with-lease`) and commits or pushes with `--no-verify`.
It stays off until you confirm the replacement.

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

`forge mesh guard check --shell bash --command "npm publish" --json`
returns `{"decision":"refused","rule":"user-1"}` in `result`. It checks
Desktop Commander's `start_process` without running or echoing the command.
Shells are `bash`, `powershell` and `cmd`. An allowed command has a null rule.
A `require_approval` match reports `needs approval`.
If private `mesh-guard.json` is unreadable or damaged, checks fail until you
repair it locally. This stops honest mistakes and is not a sandbox.

## Share settings with another device

Confirm `forge mesh settings on` in your settings folder (or `--path <dir>`) to
share committed bundles (at most 8 MiB, secret-free) while listening. Starts off
and blocks pairing new devices. Run `forge mesh settings off` to stop.
