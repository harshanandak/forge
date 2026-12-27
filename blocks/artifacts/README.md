# Artifacts block

Keeps copies of project files, such as screenshots, reports and logs, on this device, also in projects connected to
Forge cloud. Nothing is sent anywhere. It is not installed by default. Copy this folder into a project, then run:

```sh
npx forge block add ./artifacts
npx forge block admit <digest>
npx forge config grant --input '{"digest":"<digest>","effects":["artifact:write","artifact-store:read","artifact-store:write","files:read","files:write"]}'
npx forge artifact put shots/login.png
npx forge artifact list
npx forge artifact get <id> copy.png
npx forge artifact delete <id>
```

If you install the folder with npm instead (`npm install <folder>`), add it by its package name:
`npx forge block add @forge/artifacts`. The other commands stay the same.

- Files can be up to 32 MiB. Text that looks like it holds a secret, or cannot be checked, is refused. The result
  says when text holds an email address or phone number, and when a file is not text and was not checked.
- `--classification` accepts `public`, `team` or `internal` (the default). It is a label only. The same content is kept once per
  project: another put returns the first artifact with its first name and label.
- `list` shows unusual characters in names as `\u{...}`. A stopped `put` is never listed; a later one clears it.
