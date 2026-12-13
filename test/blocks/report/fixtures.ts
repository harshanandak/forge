import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type * as Assembly from "../../../src/assembly/index.ts";
import { LocalState } from "../../../src/assembly/state.ts";
import { runCli } from "../../../src/surface/cli.ts";
import { dispatch, record } from "../../../src/surface/dispatch.ts";
import { withOwnerApproval } from "../../fixtures/owner-approval.mjs";

export async function open(
  root: string,
  deviceRoot: string,
  home: string,
  overrides: Assembly.AssemblyOptions["providers"],
  terminal?: Assembly.AssemblyOptions["terminal"],
  sender?: Assembly.AssemblyOptions["reportSender"],
) {
  const url = pathToFileURL(
    resolve(import.meta.dirname, "../../../dist/src/assembly/index.js"),
  );
  const { createAssembly, localCall } = (await import(
    url.href
  )) as typeof Assembly;
  const assembly = await createAssembly({
    root,
    deviceRoot,
    providers: { env: { HOME: home, USERPROFILE: home }, ...overrides },
    ...(terminal && { terminal }),
    ...(sender && { reportSender: sender }),
  });
  const options = localCall(assembly);
  return {
    assembly,
    options,
    cli: (args: string[]) => runCli(assembly.catalog, args, options),
    call: withOwnerApproval((op: string, input: unknown) =>
      dispatch(assembly.catalog, op, input, options),
    ),
  };
}

export function reportFixture(
  checkout = "report-checkout",
  terminal?: Assembly.AssemblyOptions["terminal"],
) {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "forge-report-")));
  const root = join(work, checkout);
  const device = join(work, "device");
  const planted = "Plover Fixture House";
  const home = join(
    work,
    userInfo().username === planted ? "Heron Fixture House" : planted,
  );
  const config = join(root, ".forge/config.yaml");
  mkdirSync(join(root, ".forge"), { recursive: true });
  mkdirSync(home);
  return {
    root,
    device,
    home,
    config,
    configure(blocks: object) {
      writeFileSync(
        config,
        JSON.stringify({ schemaVersion: "forge.config/1", blocks }),
      );
    },
    async withAssembly(
      run: (opened: Awaited<ReturnType<typeof open>>) => void | Promise<void>,
      providers?: Assembly.AssemblyOptions["providers"],
      cwd = root,
      sender?: Assembly.AssemblyOptions["reportSender"],
    ) {
      const opened = await open(cwd, device, home, providers, terminal, sender);
      try {
        await run(opened);
      } finally {
        await opened.assembly.close();
      }
    },
    [Symbol.dispose]: () => rmSync(work, { recursive: true, force: true }),
  };
}

export const feedbackBlock = {
  source: { path: "./feedback" },
  rename: { feedback: "report" },
};

export function stageFeedback(root: string, alias = false, name = "feedback") {
  const folder = join(root, name);
  cpSync(
    resolve(import.meta.dirname, "../../../examples/hello-block"),
    folder,
    {
      recursive: true,
    },
  );
  for (const file of ["forge.block.json", "docs.json", "index.cjs"]) {
    const path = join(folder, file);
    let text = readFileSync(path, "utf8")
      .replaceAll("hello.say", `${name}.create`)
      .replace("example.org/hello", `example.org/${name}`);
    if (alias && file === "forge.block.json")
      text = text.replace(
        `"${name}.create": {`,
        `"${name}.create": {"cli":"report.create",`,
      );
    writeFileSync(path, text);
  }
  return folder;
}

export async function admitFeedback(
  call: Awaited<ReturnType<typeof open>>["call"],
  name = "feedback",
) {
  const added = await call("block.add", { path: `./${name}` });
  if (!added.ok) throw Error(JSON.stringify(added));
  const digest = record(added.result)?.digest;
  const admitted = await call("block.admit", { digest });
  if (!admitted.ok) throw Error(JSON.stringify(admitted));
  return digest;
}

export async function withDeviceReportState<T>(
  device: string,
  run: (state: LocalState) => T | Promise<T>,
) {
  const state = LocalState.deviceRecords(device);
  try {
    return await run(state);
  } finally {
    await state.close();
  }
}

export function readDeviceReport(
  device: string,
  namespace: string,
  fingerprint: string,
) {
  return withDeviceReportState(device, async (state) => {
    const owner = await state.open(false);
    return {
      row: owner?.get(namespace, fingerprint),
      rows: owner?.list(namespace) ?? [],
      events: owner?.events(namespace) ?? [],
    };
  });
}
