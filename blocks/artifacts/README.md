# Artifacts block

The block `southbrick/artifacts` keeps copies of project files, such as screenshots, reports and logs, on this device, also in projects connected to Forge cloud. Nothing is sent anywhere. It is not installed by default. The project needs an identity first: `npx forge project init` creates one and asks the owner for approval. The package is not on npm: copy this folder into the project, or install it from the folder (`npm install <folder>`) and use its package name, `npx forge block add @southbrick/forge-block-artifacts`. Then run:

```sh
npx forge block add ./artifacts
npx forge block admit <digest>
npx forge config grant --input '{"digest":"<digest>","effects":["artifact:write","artifact-store:read","artifact-store:write","files:read","files:write"]}'
npx forge artifact put shots/login.png
npx forge artifact list
npx forge artifact get <id> copy.png
npx forge artifact delete <id>
```

- One file can be up to 16 MiB (16,777,216 bytes). A larger one is refused and nothing is stored. Text that looks like it holds a secret, or cannot be checked, is refused too. The result says when text holds an email address or phone number, and when a file is not text and was not checked.
- `--classification` accepts `public`, `team` or `internal` (the default). It is a label only. The same content is kept once per project: another put returns the first artifact with its first name and label.
- `list` shows unusual characters in names as `\u{...}`. A stopped `put` is never listed; a later one clears it. On Windows, when a `put` is killed at the last moment, its bytes can stay on disk for an hour or more, until a later `put` clears them.
