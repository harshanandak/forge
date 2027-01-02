# Try one Home with two devices

Start with [two computers](two-computers.md) for a quick remote folder listing. This lab tests Home,
including claims, offline retries and project notes, then calls a tiny local tool.

Use Bash, Node 24.15+ in the 24 series or Node 26+, and a disposable project. The packed CLI was tested on one Linux computer. Issues and project notes travel through Home. Mesh tools talk directly. Two limits matter here: an offline edit needs a manual retry, and the shipped CLI has no file offer or download command.

## Prepare three terminals

From the Forge source checkout run `bun run build` and `npm pack --ignore-scripts`. In a new private folder install the resulting archive with `npm install ./southbrick-forge-0.0.18.tgz` (use your archive name). Open three terminals there. On two computers put Home (H) and A on the first, install the same archive on B and run `ssh -N -L 18787:127.0.0.1:18787 -L 14820:127.0.0.1:14820 user@desk` from B in another terminal. Substitute your SSH destination. Only 127.0.0.1 was tested.

Set `d=h`, `d=a` or `d=b` in the corresponding terminal, then run this in each. Use a fresh folder with no existing Forge data.

```bash
export PATH="$PWD/node_modules/.bin:$PATH" HOME="$PWD/$d" FORGE_DEVICE_ROOT="$PWD/$d/state" FORGE_DEVICE_ID="$d" FORGE_DAEMON=0
mkdir -p "$HOME/demo" && chmod 700 "$HOME" && cd "$HOME/demo"
```

On H, run `forge up --template home` to enable `serve`, `cloud`, `work` and
`memory` and create `.forge/project.json`. A and B need the same
[project manifest](reference/project-manifest.md), so copy H's
`.forge/project.json` into `demo/.forge/` on A and B before running
`forge up --template home` there (running `forge up` first creates a
different random id; for a real project, commit `.forge/project.json` and
clone it first). On A and B, run `forge up --template home` and then enable
`forge/mesh` for the tool step below:

```bash
forge config apply --patch '[{"op":"set","path":"/blocks/mesh","value":{"source":{"builtin":"forge/mesh"}}}]' --expect-revision "$(forge config show | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).result.revision')"
```

## Connect and compare

Personally run `forge serve up --data-dir ../home --project demo --port 18787` on H. Wait for **Forge ready**, then press Ctrl+C to free that terminal. Mint two credentials and restart with the same command.

```bash
forge serve device mint --data-dir ../home --project demo --device a --session main --ttl-ms 604800000 --json
forge serve device mint --data-dir ../home --project demo --device b --session main --ttl-ms 604800000 --json
forge serve up --data-dir ../home --project demo --port 18787
```

Privately transfer only each device's own `result.token` into its `../token` file (mode 600). On A and B run `forge remote connect http://127.0.0.1:18787 --token-file ../token --project demo`. Expect `binding: created`. Prefix each shared command with the minted session as shown. Follow the terminal labels in order, substituting your returned issue ID and revision.

```bash
FORGE_SESSION=main forge issue create --title Shared --kind task  # A
FORGE_SESSION=main forge issue list                              # B sees Shared
FORGE_SESSION=main forge issue comment demo-1 --body Seen         # B
FORGE_SESSION=main forge issue comments demo-1                    # A sees Seen
FORGE_SESSION=main forge issue claim demo-1                       # A
FORGE_SESSION=main forge issue show demo-1                        # B sees lease holder a
FORGE_SESSION=main forge memory add marigold --level project      # A
FORGE_SESSION=main forge memory search marigold --level project   # B gets one hit
```

Stop H with Ctrl+C. On A run `FORGE_SESSION=main forge issue update demo-1 --title Revised --expect-revision 1`. It says “The Home is unreachable. This action needs a live claim. Nothing was changed at the Home.” Run `forge remote status` to check the saved connection. Restart H and repeat B's show command. The title stays Shared. Check the claim and revision, repeat A's update while connected, then show again on B. Expect Revised at revision 2.

## Pair and call a small tool

On A save this as `ping.mjs` in the current folder.

```text
import {createInterface} from 'node:readline'
for await (const line of createInterface({input:process.stdin})) {
  const {id,method,params}=JSON.parse(line)
  if (id==null) continue
  const result=method==='initialize'?{protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'tiny',version:'1'}}:method==='tools/list'?{tools:[{name:'ping',inputSchema:{type:'object',properties:{}}}]}:{content:[{type:'text',text:'pong'}]}
  console.log(JSON.stringify({jsonrpc:'2.0',id,result}))
}
```

Use personal terminals outside an agent session for trust, tools add, tools on, listen and untrust. Compare keys privately, replace KEY_A and KEY_B with the respective `result.key` values and type each requested confirmation yourself. Every trusted peer can call enabled tools.

```bash
forge mesh key --name desk --role hub                 # A
forge mesh key --name laptop --role worker            # B
forge mesh trust laptop --role worker --key KEY_B     # A
forge mesh trust desk --role hub --key KEY_A --lan 127.0.0.1 --port 14820  # B
forge mesh tools add tiny --program "$(command -v node)" --arg "$PWD/ping.mjs"  # A
forge mesh tools on                                   # A
forge mesh listen --port 14820                        # A, leave running
forge mesh status desk                                # B sees up true
forge mesh tools list desk                            # B sees ping
forge mesh tools call desk ping --arguments '{}'       # B sees pong
```

[File sharing](mesh.md#files) requires a block that offers and fetches files. Folder listing alone cannot copy one.

## Undo

Stop A's listener with Ctrl+C. Run `forge mesh tools off` and `forge mesh untrust laptop` on A, then `forge mesh untrust desk` on B. On A run `FORGE_SESSION=main forge issue release demo-1`. Run `forge remote disconnect` on both. Stop H and any SSH forwarding with Ctrl+C. Close the test shells and remove only the disposable folders, including tokens and Home data. Disconnect leaves server credentials valid on a retained Home, so [revoke them](serve.md#commands) there.
