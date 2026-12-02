import { parseArgs } from "node:util";
import { listenBoardHttp } from "../../adapters/board-http/index.ts";
import { boardRoutes } from "./routes.ts";

const usage =
  "Usage: forge board serve [--port PORT] [--token-env NAME]\n" +
  "Listens on 127.0.0.1. PORT defaults to 0 (an available port).\n" +
  "NAME defaults to FORGE_BOARD_TOKEN. The listener prints its URL on stdout.\n";

function refuse(message: string): number {
  process.stderr.write(`${message}\n`);
  return 1;
}

export async function serveBoard(args: readonly string[]): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: {
        help: { type: "boolean", short: "h" },
        port: { type: "string", default: "0" },
        "token-env": { type: "string", default: "FORGE_BOARD_TOKEN" },
      },
    }));
  } catch {
    return refuse("Invalid Board arguments. See forge board serve --help.");
  }
  if (values.help) {
    process.stdout.write(usage);
    return 0;
  }
  const port = Number(values.port);
  if (!/^\d{1,5}$/.test(values.port) || port > 65535)
    return refuse("Invalid Board port. Expected an integer from 0 to 65535.");
  const name = values["token-env"];
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
    return refuse("Invalid Board token environment variable name.");
  const token = process.env[name];
  if (!token || !/^[A-Za-z0-9._~+/-]+=*$/.test(token))
    return refuse(`Set ${name} to a valid Board bearer token.`);
  try {
    const origin = await listenBoardHttp(port, boardRoutes(token));
    process.stdout.write(`${origin}\n`);
    return 0;
  } catch {
    return refuse("Unable to listen on the requested Board port.");
  }
}
