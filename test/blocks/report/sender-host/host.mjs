import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const [installed, root, device, home, preload, work] = process.argv.slice(2);
const now = Number(process.env.FORGE_SENDER_TEST_NOW);
if (now > 0) Date.now = () => now;
const launchLog = join(work, "launch.log");
const senderEntry = join(installed, "dist", "bin", "forge-report-sender.js");
function launch(deviceRoot) {
  appendFileSync(launchLog, "launch\n");
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--import", pathToFileURL(preload).href, senderEntry, deviceRoot],
      {
        cwd: deviceRoot,
        detached: true,
        env: { ...process.env, FORGE_SENDER_TEST_MODE: "ack" },
        shell: false,
        stdio: "ignore",
        windowsHide: true,
      },
    );
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve(true);
    });
  });
}
const { createAssembly, localCall } = await import(
  pathToFileURL(join(installed, "dist/src/assembly/index.js")).href
);
const { runCli } = await import(
  pathToFileURL(join(installed, "dist/src/surface/cli.js")).href
);
function terminalLog(name, value) {
  appendFileSync(join(work, "terminal.log"), `${name}\n`);
  return value;
}
const terminal = {
  tty: () => terminalLog("tty", { stdin: false, stderr: false }),
  confirm: async () => terminalLog("confirm", false),
  code: async () => terminalLog("code", undefined),
};
const assembly = await createAssembly({
  root,
  deviceRoot: device,
  providers: { env: { HOME: home, USERPROFILE: home } },
  terminal,
  reportSender: { supported: true, launch },
});
function report(step, value) {
  const result = value?.result;
  process.stdout.write(
    `${JSON.stringify({
      step,
      ok: value?.ok === true,
      count: typeof result?.count === "number" ? result.count : undefined,
      launches: existsSync(launchLog)
        ? readFileSync(launchLog, "utf8").trim().split("\n").filter(Boolean)
            .length
        : 0,
    })}\n`,
  );
}
let failed = false;
try {
  const options = localCall(assembly);
  const cli = await runCli(
    assembly.catalog,
    ["report", "create", "Show a short confirmation"],
    options,
  );
  report("cli-report", cli.envelope);
  failed ||= cli.envelope.ok !== true;
} finally {
  await assembly.close();
}
process.exitCode = failed ? 1 : 0;
