# Artifacts block

The block `southbrick/artifacts` keeps copies of project files, such as screenshots, reports and logs, on this device, also in projects connected to Forge cloud. Nothing leaves this device unless you offer it to another of your devices. It is not installed by default. The project must be a Git repository and needs an identity first: `npx forge project init` creates one and asks the owner for approval. The package is not on npm: copy this folder into the project, or install it from the folder (`npm install <folder>`) and use its package name, `npx forge block add @southbrick/forge-block-artifacts`. Then run:

```sh
npx forge block add ./artifacts
npx forge block admit <digest>
npx forge config grant --input '{"digest":"<digest>","effects":["artifact:write","artifact-store:read","artifact-store:write","files:read","files:write"]}'
npx forge artifact put shots/login.png
npx forge artifact list
npx forge artifact get <id> copy.png
npx forge artifact delete <id>
```

Use `forge artifact view <id>` at an attended terminal to read local UTF-8 HTML up to 256 KiB. Page lines start with `| `. Forge checks the raw HTML and the page text after expanding tabs. It refuses text over 262,144 characters without printing a partial page. Custom, inert and aria-hidden text stays visible. The viewer skips hidden attributes and inline hiding rules, ignores stylesheets and never follows links. It marks omitted media and forms, deleted text and empty cells, and warns about merged cells. It stops at 8,192 parser events or 64 nested elements.

Known limits: Forge does not evaluate styles beyond simple inline hiding rules. An author can deliberately break up a secret. Inline tags add no separator, so `<span>Key</span><span>ghp_...</span>` prints as `Keyghp_...`. As in a plain text file, the scanner misses a token joined to the preceding word.

- One file can be up to 16 MiB (16,777,216 bytes). A larger one is refused and nothing is stored. Text that looks like it holds a secret, or cannot be checked, is refused too. The result says when text holds an email address or phone number, and when a file is not text and was not checked.
- `--classification` accepts `public`, `team` or `internal` (the default). It is a label only. The same content is kept once per project: another put returns the first artifact with its first name and label.
- `list` shows unusual characters in names as `\u{...}`. A stopped `put` or `fetch` is never listed. A later `put` or `fetch` clears a stopped `put` once its time limit has passed. If a `fetch` is killed or runs out of time at the very end, an unlisted copy can stay on disk. On Windows, when a `put` is killed at the last moment, its bytes can stay on disk for an hour or more, until a later `put` clears them.

## Copy a file to another of your devices

The file goes straight from one device to the other, with no cloud. Until you set this up, `fetch` answers `This device trusts no other device yet` and stores nothing.

Both devices need the same project (one `.forge/project.json` id) and this block. Each device must trust the other: follow [the mesh steps](https://github.com/harshanandak/forge/blob/main/docs/mesh.md). Grant the two extra effects by name. This form also works in PowerShell:

```sh
echo '{"digest":"<digest>","effects":["external:share-artifacts-with-devices","external:fetch-artifacts-from-devices"]}' | npx forge config grant --input -
```

On the device that has the file, here called `desktop`, keep `npx forge mesh listen --port 4820` running in one terminal. In another:

```sh
npx forge artifact put shots/login.png
npx forge artifact offer <id> --to laptop --from desktop
```

`--from` is this device's name in the other device's settings. The result holds a `command`. Run it as printed on `laptop`:

```sh
npx forge artifact fetch sha256:<digest> desktop shots/login.png
npx forge artifact get <new id> login.png
```

- `offer` sends nothing itself: the other device must be listening when you run `fetch`. An offer or withdrawal counts at once, without a restart. If the other device is offline, `fetch` says so and stores nothing. The offer stays, so run the same command again later.
- The name comes only from the command. Special characters in it are printed as `+` and a code: `+20` is a space and `+2B` is a plus sign.
- Fetched text is checked for secrets like in `put`. Content the device already holds is not fetched again, even under another name.
- `npx forge artifact offers` shows what is offered to whom. `npx forge artifact withdraw <id> --device laptop` stops one device; without `--device` it stops all. A copy that was already fetched stays there. Deleting a file also withdraws it.
