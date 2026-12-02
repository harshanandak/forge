import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import {
  boardHttpError as error,
  type BoardHttpListener,
} from "../../ports/board-http.ts";

const loopback = "127.0.0.1";
const bodyLimit = 1024 * 1024;
const invalidHost = error(403, "forbidden", "Untrusted Host.");
const invalidTarget = error(400, "invalid_request", "Invalid target.");
const tooLarge = error(413, "payload_too_large", "Body too large.");

function targetPath(target: string): string | undefined {
  if (
    !/^\/(?!\/)[a-z0-9._~!$&'()*+,;=:@/?%-]*$/i.test(target) ||
    /%(?![a-f0-9]{2})/i.test(target)
  )
    return;
  const path = target.split("?", 1)[0] ?? "";
  if (!/(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(path)) return path;
}

export const listenBoardHttp: BoardHttpListener = (port, route) =>
  new Promise((resolve, reject) => {
    let host = "";
    function answer(input: IncomingMessage) {
      const { host: hosts, authorization } = input.headersDistinct;
      if (hosts?.length !== 1 || hosts[0] !== host) return invalidHost;
      const path = targetPath(input.url ?? "");
      if (path === undefined) return invalidTarget;
      if (Number(input.headers["content-length"]) > bodyLimit) return tooLarge;
      return route({
        method: input.method ?? "",
        path,
        authorization:
          authorization?.length === 1 ? authorization[0] : undefined,
        origin: `http://${host}`,
      });
    }
    function serve(input: IncomingMessage, output: ServerResponse) {
      const { status, body } = answer(input);
      output.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        connection: "close",
      });
      output.end(JSON.stringify(body));
    }
    const server = createServer(
      { requireHostHeader: false, headersTimeout: 10_000 },
      serve,
    );
    server.maxHeadersCount = 0;
    server.on("checkContinue", serve);
    server.once("error", reject);
    server.listen(port, loopback, () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        return reject(new Error("Board listener has no TCP address."));
      }
      host = `${loopback}:${address.port}`;
      resolve(`http://${host}`);
    });
  });
