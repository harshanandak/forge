import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

function ambientReads(source: string) {
  return source
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) =>
      /\bprocess\s*(?:\.\s*(?:env|cwd|chdir)\b|\[\s*["'](?:env|cwd|chdir)["'])|\b(?:homedir|tmpdir)\s*\(/.test(
        line,
      ),
    );
}

test("warm paths use caller values, with host defaults only at ordinary command boundaries", () => {
  const defaults: Record<string, string[]> = {
    "assembly/index": [
      "options.providers?.env ?? (process.env as Readonly<Record<string, string>>);",
      "harness: harnessIdentity(process.env),",
      "process.env,",
      "if (!attendedTerminal(process.env, stdin, stderr)) return undefined;",
      "if (attendedTerminal(process.env, stdin, stderr)) {",
      "} else if (!agentSession(process.env) && POLICY_OPS.has(request.op)) {",
      "return success(request.op, installMcp(input, process.env));",
      "process.env,",
      "if (!attendedTerminal(process.env, stdin, stderr))",
      "env: NodeJS.ProcessEnv = process.env,",
      "return sessionIdentity(process.env, fallback);",
      "const root = process.cwd();",
      'deviceRoot: deviceRootOverride(process.env) ?? join(homedir(), ".forge"),',
      "env: NodeJS.ProcessEnv = process.env,",
    ],
    "adapters/process/windows-launch": ["const root = process.env.SystemRoot;"],
    "assembly/providers": ["Object.entries(process.env).filter("],
    "assembly/reports": ["const labels = [basename(home || homedir())];"],
    "assembly/report-sender": ["const env = options.env ?? process.env;"],
    "adapters/store-sqlite/caller": [
      "storeCaller.getStore()?.cwd ?? process.cwd();",
      "storeCaller.getStore()?.env ?? process.env;",
      "export const storeTemp = (): string => storeCaller.getStore()?.temp ?? tmpdir();",
    ],
    "adapters/process/resolve": [
      "callerResolution.getStore()?.temp ?? tmpdir();",
      "return caller ? caller.systemRoot : process.env.SystemRoot;",
      "const home = caller ? caller.home : homedir();",
    ],
  };
  for (const path of [
    ...Object.keys(defaults),
    "assembly/engine",
    "assembly/command",
    "assembly/state",
    "assembly/sqlite",
    "assembly/cloud-authority",
    "assembly/identity",
    "assembly/resolve-outside",
    "adapters/store-sqlite/index",
    "adapters/store-sqlite/private-acl",
    "adapters/fs/private-location",
    "adapters/vcs-git/index",
    "surface/command",
    "surface/dispatch",
  ]) {
    const source = readFileSync(`src/${path}.ts`, "utf8");
    expect(ambientReads(source), path).toEqual(defaults[path] ?? []);
  }
}, 10000);

test("the warm path guard detects accidental host reads and folder changes", () => {
  for (const code of [
    "process.env.PATH",
    "process['env']",
    "process.cwd()",
    "process.chdir(root)",
    "homedir()",
  ])
    expect(ambientReads(code)).toEqual([code]);
}, 10000);
