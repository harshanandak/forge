# Project routing

Run `bun run gen` at the repository root before copying or packing this folder.
Add the block, admit its digest and grant `files:read` at an attended terminal in
each project. This grant also gives the block the project's routing policy and
quota snapshot through `forge.routing-source@1`.

After `forge setup init`, `forge setup trust` and `forge setup apply`, run
`forge routing get --role build` or expose `routing.get` in `mcp.expose` and call it through MCP. The project
directory name must match the trusted scope. For another project use
`forge setup route --role build --project <name>`.
