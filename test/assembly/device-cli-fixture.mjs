import { registerHooks } from "node:module";

const replacements = new Map([
  [
    "daemon-client.ts",
    `export function daemonCliCall(){ throw Error("unexpected daemon call") }`,
  ],
  [
    "device.ts",
    `
    import {deviceCall as call} from SOURCE;
    export async function deviceCall(request,foreground,root,project,approve){
      return call(request,foreground,root,project,approve,{home:process.env.HOME,attended:()=>true});
    }`,
  ],
  [
    "approval.ts",
    `import {codeConfirmation as confirm} from SOURCE; export async function codeConfirmation(ask,read){await read(ask,"TEST-TEST",performance.now()+60000);process.stderr.write("prompted\\n");return confirm(ask,async (_,code)=>code)}`,
  ],
  [
    "command.ts",
    `
    export async function dispatchLocalCommand(argv,assembly,catalog){
      process.env.FORGE_DEVICE_ROOT=process.cwd()+"/store";
      const request={schemaVersion:"forge.invocation/1",op:"device.forget",input:{},requestId:"fixture",caller:"human",context:{actor:{kind:"human",id:"local-cli"}}};
      const invoke = req => assembly.catalog.invoke(req);
      const clone=await invoke({...request});
      const direct=await catalog.invoke(request);
      const replay=await invoke(request);
      console.log(JSON.stringify([clone.ok,direct.ok,replay.ok]));
      return 0;
    }`,
  ],
]);
registerHooks({
  resolve(specifier, context, next) {
    const result = next(specifier, context);
    const name = result.url.split("/").at(-1);
    const parent = context.parentURL;
    if (
      !replacements.has(name) ||
      !result.url.includes("/src/assembly/") ||
      !(
        parent?.endsWith("/bin/forge.ts") ||
        parent?.endsWith("/src/assembly/index.ts")
      )
    )
      return result;
    const source = JSON.stringify(result.url);
    return {
      shortCircuit: true,
      url:
        "data:text/javascript," +
        encodeURIComponent(
          "export * from " +
            source +
            ";" +
            replacements.get(name).replaceAll("SOURCE", source),
        ),
    };
  },
});
