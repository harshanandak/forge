# Use your PC and laptop together

Use the same Forge build and fresh device profiles. Run commands yourself in Bash outside agent sessions.
Replace `192.168.1.20` throughout with the PC's private IPv4 address on your existing network.
For a disposable Home lab with offline edits and project notes, see [Try sync](try-sync.md).

## List the PC's files from the laptop

Start in any empty folder. No project or Home is needed.

1. PC — run `forge mesh key --name desk --role hub --json`.
2. Laptop — run `forge mesh key --name laptop --role worker --json`.
3. PC — run `forge mesh invite --on lan --address 192.168.1.20`.
   Laptop — run `forge join` and paste the private invitation at the hidden prompt.
   Compare names, roles, addresses and SHA-256 fingerprints. Say yes on the laptop,
   then enter its code on the PC within five minutes. Sharing remains off.
   If prompted, repeat with `--address` and that computer's private IPv4 address.
4. PC — confirm `forge mesh files on`. Every trusted peer can now list accessible folders.
   Leave `forge mesh listen --on lan --address 192.168.1.20 --port 4820` running.
5. Laptop — run `forge mesh list desk`. Look for names and sizes under `result.entries`.
   Try `forge mesh list desk "My Documents"` for a folder under the PC's home directory.

If listing fails, run `forge mesh status desk` on the laptop. Check `up`, both trust entries and the route.
For two profiles on one machine use `forge mesh invite` and `forge join` and run the printed listener command.
In a second PC terminal confirm `forge mesh files off` to stop listing. Tools have separate permissions.

## Optional guard rules

On the PC, before enabling tools, try a rule that blocks publishing. This replaces all extra rules.
Keep your original rules file. Confirm the change and expect `refused` and `user-1` from the dry run.

```bash
echo '[{"field":"command","words":["npm","publish"],"result":"block","message":"Use CI."}]' >rules.json
forge mesh guard set rules.json
forge mesh guard check --shell bash --command "npm publish" --json
```

## Optional reading and searching

**Every trusted device can run tools as your PC account.** Review [outside requests and limits](mesh.md).
On the PC run these commands and confirm both Forge prompts. Adding the server leaves it disabled
until you turn it on.

```bash
npm --prefix "$HOME/desk-tools" install --ignore-scripts @wonderwhy-er/desktop-commander@0.3.6
server="$HOME/desk-tools/node_modules/@wonderwhy-er/desktop-commander/dist/index.js"
forge mesh tools add desktop-commander --program "$(command -v node)" --arg "$server"
forge mesh tools on
mkdir -p "$HOME/demo-files"
echo marigold >"$HOME/demo-files/note.txt"
echo "$HOME/demo-files"
```

On the laptop substitute the printed PC path below. Expect tool names, then `marigold`, then a search ID.
Replace SEARCH_ID with that ID for the final command. Check for a match in note.txt and any answer errors.

```bash
forge mesh tools list desk
forge mesh tools call desk read_file --arguments '{"path":"/home/me/demo-files/note.txt"}'
forge mesh tools call desk start_search \
  --arguments '{"path":"/home/me/demo-files","pattern":"marigold","searchType":"content"}'
forge mesh tools call desk get_more_search_results --arguments '{"sessionId":"SEARCH_ID"}'
```

On the PC run `forge mesh tools off`. New calls should fail. If you tried the guard rule, restore your
rules with `forge mesh guard set rules.json` after replacing the file with your original or `[]`.

## Optional settings

Use a dedicated Git repository with committed settings. Check its entire history for secrets first.
On the PC confirm `forge mesh settings on --path "$HOME/settings"` with your repository root.
Check `settings` in `forge mesh key`, then confirm `forge mesh settings off` to stop offering the bundle.
Mesh cannot apply it. For Git sync see [agent config](../src/blocks/agent-config/README.md).

## Optional shared issues through Home

HTTP carries tokens. Use an encrypted private network. On the PC, create a
fresh folder and run `forge up --template home` to enable `serve`, `cloud`,
`work` and `memory` and create `.forge/project.json`. On the laptop, create
`demo/.forge` and copy the PC's `.forge/project.json` into it before running
`forge up --template home` (for a real project, commit `.forge/project.json`
and clone the repository first). Running `forge up --template home` before
copying creates a different random project id. If `.forge/config.yaml` already
exists, run `forge template import home --expect-revision <revision>` using
the revision from `forge config show` instead.

```bash
mkdir demo && cd demo
forge up --template home
```

On the PC run `forge serve up --data-dir ../home --project demo --host 192.168.1.20`.
At **Forge ready** press Ctrl+C. Mint separate seven-day tokens, then restart the same server.

```bash
for device in desk laptop; do
  forge serve device mint --data-dir ../home --project demo --device "$device" \
    --session main --ttl-ms 604800000 --json
done
forge serve up --data-dir ../home --project demo --host 192.168.1.20
```

Keep admin.token private. Save both `result.id` values. Transfer only the laptop’s `result.token` securely.
In a free terminal in each `demo` folder, use `laptop` instead of `desk` on the laptop.
Paste that device's token at the hidden prompt. Expect `binding` to be `created`.

```bash
export FORGE_DEVICE_ID=desk FORGE_SESSION=main
read -rsp 'Device token: ' token
printf '%s' "$token" | forge remote connect http://192.168.1.20:8787 --token-stdin --project demo
unset token
```

PC — `forge issue create --title Shared --kind task`. Find its ID on the laptop with `forge issue list`.
Run `forge remote disconnect` on both, then `unset FORGE_SESSION FORGE_DEVICE_ID`. Stop Home with Ctrl+C.
On the PC run `forge serve device revoke --data-dir ../home --project demo --id TOKEN_ID` for each ID.
Check both revocation times with `forge serve device list --data-dir ../home --project demo`.

## Remove trust

Stop the listener with Ctrl+C. Confirm `forge mesh untrust laptop` on the PC and
`forge mesh untrust desk` on the laptop. Check `forge mesh status` on both for remaining peers.
