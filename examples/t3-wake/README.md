# Start a T3 Code thread

`t3.wake` starts a fresh thread in the selected project with its defaults. It asks the agent to read the issue and run the named check. It never answers an existing thread or waits for work to finish.

Set `T3_CLI` to the absolute path of a trusted T3 executable. Forge passes no PATH. On Windows the desktop app’s `t3.cmd` does not work yet. The block refuses both `.cmd` and `.bat` files. For an npm install of `t3`, point `T3_CLI` at the absolute path to `node_modules/t3/bin/t3.mjs`. Forge runs existing `.mjs` and `.js` files with the current Node executable without a shell. The program runs with your rights.

From the project, run these commands on each device, replacing DIGEST with the digest you reviewed from the first command. Confirm the approval prompts.

```sh
forge block check ./examples/t3-wake
forge block add ./examples/t3-wake
forge block admit DIGEST
forge config grant DIGEST --effects '["external:process","environment:read"]'
forge t3 wake --input '{"issueId":"forge-3413","checkName":"lint","projectId":"project:42"}'
```

To disable it on this device, run `forge block revoke DIGEST` and confirm.

There is no duplicate protection or repository check for the check name. After a 12-second timeout, a non-zero exit, or an unreadable reply, `unknown` means a thread may already exist. Check T3 before trying again. The block never retries. Earlier context stays behind until the CLI supports forking.
