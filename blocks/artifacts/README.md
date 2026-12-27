# Artifacts block

Keeps copies of project files, such as screenshots, reports and traces, on this device. It uses no network and is not
installed by default. Copy this folder into a project, then run:

```sh
npx forge block check ./artifacts
npx forge block add ./artifacts
npx forge block admit <digest>
npx forge config grant --input '{"digest":"<digest>","effects":["artifact:write","artifact-store:read","artifact-store:write","files:read","files:write"]}'
npx forge artifact put shots/login.png
npx forge artifact list
npx forge artifact get <id> copy.png
npx forge artifact delete <id>
```

- Files can be up to 32 MiB. Text that looks like it holds a secret, an email address or a phone number is refused.
  Other files are stored without that check, and the result says so.
- `--classification` accepts `public`, `team` or `internal` (the default). It is a label only.
- The same content is kept once per project. Another put returns the first artifact with its first name and label.
- `list` shows control characters, backslashes and angle brackets in names as `\u{...}`.
- A stopped `put` is never listed. A later `put` or `delete` clears it, once its two-minute limit has passed.
- It does not work on Windows or in projects connected to Forge cloud.
