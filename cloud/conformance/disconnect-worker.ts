import worker, { Project as Base, Directory } from "./fault-worker.ts";
export { Directory };
export default worker;
declare const LOCAL_GITHUB: string;
const local = globalThis.fetch;
globalThis.fetch = (async (input: string, init?: RequestInit) => {
  const target = new URL(input);
  if (target.origin !== "https://api.github.com")
    throw Error("Unexpected origin");
  const r = await local(LOCAL_GITHUB + target.pathname + target.search, init);
  return new Response(r.body, r);
}) as typeof fetch;
export class Project extends Base {
  override async fetch(request: Request) {
    const kind = request.headers.get("x-disconnect");
    if (kind)
      request.signal.addEventListener("abort", () => {
        void local(LOCAL_GITHUB + "/aborted/" + kind);
      });
    if (kind === "update") {
      request = new Request(request, { body: await request.text() });
      await local(LOCAL_GITHUB + "/hold");
    }
    const result = await super.fetch(request);
    if (kind)
      await local(
        LOCAL_GITHUB + "/done/" + kind + "/" + request.signal.aborted,
      );
    return result;
  }
}
