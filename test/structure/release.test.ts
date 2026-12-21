import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import assert from "node:assert/strict";
import { nativeTargets } from "../../tools/release/native-packages.ts";

const journeySetup = "./.github/actions/journey-setup";
const publishCondition = "inputs.readback_only != true";
const recoveryCondition = "inputs.readback_only == true";
const recoverySummary = "recovery: publish skipped after byte check";

interface Job {
  if?: unknown;
  "continue-on-error"?: unknown;
  "timeout-minutes"?: number;
  defaults?: { run: Record<string, string> };
  env?: Record<string, string>;
  environment?: string;
  permissions?: Record<string, string>;
  needs?: string[];
  outputs?: Record<string, string>;
  steps: {
    if?: unknown;
    "continue-on-error"?: unknown;
    name?: string;
    id?: string;
    shell?: string;
    "working-directory"?: string;
    uses?: string;
    run?: string;
    env?: Record<string, string>;
    with?: Record<string, string>;
  }[];
}
function workflow() {
  return parse(
    readFileSync(
      new URL("../../.github/workflows/release.yml", import.meta.url),
      "utf8",
    ),
  ) as {
    on: { workflow_dispatch: { inputs: Record<string, unknown> } };
    jobs: Record<string, Job>;
    defaults: { run: Record<string, string> };
    env: Record<string, string>;
  };
}

function journeySetupAction() {
  return parse(
    readFileSync(
      new URL(
        "../../.github/actions/journey-setup/action.yml",
        import.meta.url,
      ),
      "utf8",
    ),
  ) as {
    runs: { using: string; steps: Job["steps"] };
  };
}

function noLoaders(value: unknown): void {
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (key === "env" && child && typeof child === "object")
      for (const name of Object.keys(child))
        assert.doesNotMatch(
          name,
          /^(NODE_OPTIONS|NODE_PATH|BUN_OPTIONS|BUN_PRELOAD|NPM_CONFIG_NODE_OPTIONS|NPM_CONFIG_SCRIPT_SHELL|BASH_ENV|BASH_FUNC_.+|ENV|ZDOTDIR|SHELLOPTS|BASHOPTS|LD_.+|DYLD_.+|PYTHONPATH|PYTHONHOME|PYTHONSTARTUP|PERL5OPT|PERL5LIB|RUBYOPT|RUBYLIB)$/i,
        );
    noLoaders(child);
  }
}

function requiredReadback(w: ReturnType<typeof workflow>) {
  assert.deepEqual(w.defaults, { run: { shell: "bash" } });
  assert.deepEqual(w.env, {
    TARBALL: "${{ github.workspace }}/packed/southbrick-forge.tgz",
    NPM_CONFIG_REGISTRY: "https://registry.npmjs.org",
  });
  const version = { VERSION: "${{ needs.verify.outputs.version }}" };
  const verify = w.jobs.verify!;
  assert.equal(
    verify.outputs?.source_sha,
    "${{ steps.source.outputs.source_sha }}",
  );
  const check = verify.steps.find((step) => step.id === "check");
  assert.equal(check?.env?.READBACK_ONLY, "${{ inputs.readback_only }}");
  noLoaders(w);
  for (const [name, job] of Object.entries(w.jobs)) {
    assert.equal(job["timeout-minutes"], 10, `${name} job timeout`);
    assert.equal(
      job.defaults,
      undefined,
      "jobs inherit only the pinned Bash defaults",
    );
    assert.deepEqual(job.env, name === "promote" ? version : undefined);
    for (const step of job.steps) {
      assert.equal(step.shell, undefined);
      assert.equal(step["working-directory"], undefined);
    }
  }

  for (const name of [
    "publish",
    "registry-visibility",
    "readback",
    "promote",
    "tag",
  ]) {
    const job = w.jobs[name]!;
    assert.equal(job.if, undefined, `${name} cannot be conditional`);
    assert.equal(job["continue-on-error"], undefined);
    for (const step of job.steps) {
      let condition: string | undefined;
      if (name === "publish" && step.run?.includes("npm publish"))
        condition = publishCondition;
      if (name === "publish" && step.run?.includes(recoverySummary))
        condition = recoveryCondition;
      assert.equal(step.if, condition, `${name} step condition`);
      assert.equal(step["continue-on-error"], undefined);
    }
  }
  const steps = w.jobs.readback!.steps;
  assert.deepEqual(
    steps.find((step) => step.uses === journeySetup),
    {
      uses: journeySetup,
      with: {
        mode: "release",
        version: version.VERSION,
        "release-run-id": "${{ inputs.run_id }}",
        "ecosystem-tools": "${{ runner.temp }}/fixture-tools",
        "python-packages": "${{ runner.temp }}/fixture-python",
      },
    },
  );
  const journey = steps.find(
    (step) => step.name === "Required registry journeys",
  );
  assert.deepEqual(journey, {
    name: "Required registry journeys",
    run: 'node tools/release/journeys.mjs "$GITHUB_WORKSPACE" "$FORGE_RELEASE_READBACK_ROOT/npm-smoke" "$TARBALL"',
  });
  const visibility = w.jobs["registry-visibility"]!;
  assert.deepEqual(visibility.needs, ["verify", "publish"]);
  assert.equal(visibility.permissions, undefined);
  assert.deepEqual(w.jobs.readback?.needs, ["verify", "registry-visibility"]);
  assert.deepEqual(w.jobs.promote?.needs, ["verify", "readback"]);
  const poll = visibility.steps.find(
    (step) =>
      step.name === "Wait for registry visibility and verify the release",
  );
  const single = steps.find(
    (step) => step.name === "Verify registry integrity, next and provenance",
  );
  assert.ok(poll?.run);
  assert.deepEqual(poll.env, { ...version, REGISTRY_VISIBILITY_WAIT: "true" });
  assert.deepEqual(single, {
    name: "Verify registry integrity, next and provenance",
    run: poll.run,
  });
  assert.match(
    poll.run,
    /requestMs = 10000, pollMs = 10000, visibilityMs = 480000;/,
  );
  assert.match(
    poll.run,
    /AbortSignal\.timeout\(Math\.min\(requestMs, remaining\)\)/,
  );
  const runs = steps.map((s) => s.run ?? "").join("\n");
  for (const command of [
    "npm install --ignore-scripts",
    "allow-scripts=@southbrick/forge",
    "npm rebuild @southbrick/forge --foreground-scripts",
    "npm audit signatures",
    "npm --prefix node_modules/@southbrick/forge run postinstall",
    "./node_modules/.bin/forge",
    "tools/release/readback.mjs",
  ])
    assert.ok(runs.includes(command), `required readback command: ${command}`);
  assert.doesNotMatch(runs, /--allow-scripts(?:=|\s|$)/);
  assert.doesNotMatch(runs, /--dangerously-allow-all-scripts/);
  assert.doesNotMatch(runs, /bun pm trust/);
  assert.doesNotMatch(runs, /npx --yes/);
}
test("release approvals, dependency chain and OIDC cannot be bypassed", () => {
  const w = workflow();
  expect(Object.keys(w.on)).toEqual(["workflow_dispatch"]);
  expect(w.on.workflow_dispatch.inputs.readback_only).toEqual({
    description:
      "Recover a published release. next must already equal the version. The promote approval still follows.",
    default: false,
    type: "boolean",
  });
  for (const name of ["publish", "promote"]) {
    expect(w.jobs[name]?.environment).toBe("release");
    expect(w.jobs[name]?.permissions?.["id-token"]).toBe("write");
  }
  expect(w.jobs.publish?.needs).toEqual(["verify"]);
  expect(w.jobs["registry-visibility"]?.needs).toEqual(["verify", "publish"]);
  expect(w.jobs.readback?.needs).toEqual(["verify", "registry-visibility"]);
  expect(w.jobs.promote?.needs).toEqual(["verify", "readback"]);
  const tag = w.jobs.tag!;
  expect(tag.needs).toEqual(["verify", "promote"]);
  expect(tag.permissions).toEqual({ contents: "write", actions: "read" });
  expect(tag.steps).toHaveLength(3);
  const [download, digest, create] = tag.steps;
  expect(download?.uses).toStartWith("actions/download-artifact@");
  expect(digest?.env).toEqual({
    VERSION: "${{ needs.verify.outputs.version }}",
    PLATFORM_DIGEST: "${{ needs.verify.outputs.platform_digest }}",
  });
  expect(digest?.run?.trim()).toBe(
    [
      "cd platform-packed",
      `digest=$(sha256sum --text -- southbrick-forge-{${Object.keys(nativeTargets).join(",")}}-"$VERSION".tgz | sha256sum)`,
      '[[ "${digest%% *}" == "$PLATFORM_DIGEST" ]]',
    ].join("\n"),
  );
  const preflight = w.jobs.verify!.steps.find(
    (step) => step.env?.TAG_MODE === "check",
  );
  expect(preflight?.env).toMatchObject({
    VERSION: "${{ steps.check.outputs.version }}",
    SOURCE_SHA: "${{ steps.source.outputs.source_sha }}",
  });
  expect(create?.env).toMatchObject({
    TAG_MODE: "create",
    VERSION: "${{ needs.verify.outputs.version }}",
    SOURCE_SHA: "${{ needs.verify.outputs.source_sha }}",
  });
  expect(create?.run).toBe(preflight?.run);
  const steps = w.jobs.publish!.steps;
  const publish = steps.filter((step) => step.run?.includes("npm publish"));
  const hash = steps.find((s) => s.run?.includes("process.env.EXPECTED"));
  expect(hash?.env?.EXPECTED).toBe("${{ needs.verify.outputs.sha256 }}");
  expect(hash?.run).toContain(
    'hash("sha256",readFileSync(packInput(process.env.TARBALL)))!==process.env.EXPECTED',
  );
  expect(steps.indexOf(hash!)).toBeLessThan(steps.indexOf(publish[0]!));
  expect(publish).toHaveLength(1);
  expect(publish[0]?.if).toBe(publishCondition);
  const summary = steps.find((step) => step.run?.includes(recoverySummary));
  expect(summary?.env).toEqual(publish[0]?.env);
  expect(summary?.run).toStartWith("bun tools/release/source.ts\n");
  expect(summary?.run).toContain('>> "$GITHUB_STEP_SUMMARY"');
  expect(summary?.if).toBe(recoveryCondition);
}, 1000);
test("release actions are immutable and no npm token is configured", () => {
  const w = workflow();
  expect(JSON.stringify(w)).not.toMatch(/NODE_AUTH_TOKEN|secrets\.NPM/);
  for (const [name, job] of Object.entries(w.jobs)) {
    for (const step of job.steps) {
      if (name === "readback" && step.uses === journeySetup) continue;
      if (step.uses) expect(step.uses).toMatch(/@[a-f0-9]{40}$/);
    }
  }
  const action = journeySetupAction();
  noLoaders(action);
  expect(action.runs.using).toBe("composite");
  expect(JSON.stringify(action)).not.toMatch(/NODE_AUTH_TOKEN|secrets\.NPM/);
  for (const step of action.runs.steps)
    if (step.uses) expect(step.uses).toMatch(/@[a-f0-9]{40}$/);
}, 1000);

test("cold installs use runner-scoped caches and a private Windows consumer root", () => {
  const job = workflow().jobs.readback;
  expect(job?.env).toBeUndefined();
  const cold = job?.steps.find((step) =>
    step.run?.includes("npm install --ignore-scripts"),
  );
  expect(cold?.env).toEqual({
    CI_RUN: "${{ inputs.run_id }}",
    EXPECTED_COMMIT: "${{ needs.verify.outputs.source_sha }}",
    npm_config_cache: "${{ runner.temp }}/release-npm-cache",
    BUN_INSTALL_CACHE_DIR: "${{ runner.temp }}/release-bun-cache",
  });
  const setup = journeySetupAction().runs.steps.find((step) =>
    step.run?.includes("FORGE_RELEASE_READBACK_ROOT="),
  );
  expect(setup?.run).toContain('readback_root="$RUNNER_TEMP"');
  expect(setup?.run).toContain(
    'if [[ "$RUNNER_OS" == Windows ]]; then\n  [[ -n "$USERPROFILE" ]]\n  readback_root="$(cygpath -am "$USERPROFILE")/forge-release"',
  );
  expect(setup?.run).toContain(
    '"FORGE_DEVICE_ROOT=$readback_root/release-forge"',
  );
  for (const consumer of ["npm-smoke", "bun-smoke"])
    expect(cold?.run).toContain(
      `cd "$FORGE_RELEASE_READBACK_ROOT/${consumer}"`,
    );
  expect(cold?.run).not.toMatch(/\$RUNNER_TEMP\/(npm|bun)-smoke/);
}, 1000);

test("readback verifies before activation and runs only the Forge postinstall", () => {
  const cold = workflow().jobs.readback?.steps.find((step) =>
    step.run?.includes("npm install --ignore-scripts"),
  );
  assert.ok(cold);
  assert.ok(cold.run);
  const run = cold.run;
  const at = (command: string) => {
    const index = run.indexOf(command);
    assert.notEqual(index, -1, command);
    return index;
  };
  const npmInstall = at(
    'npm install --ignore-scripts "@southbrick/forge@$VERSION"',
  );
  const npmAudit = at("npm audit signatures --json --include-attestations");
  const npmVerify = at('"$GITHUB_WORKSPACE/platform-packed" verify');
  const npmRebuild = at("npm rebuild @southbrick/forge --foreground-scripts");
  const npmNative = at('"$GITHUB_WORKSPACE/platform-packed" native');
  const npmVersion = at(
    'forge_version=$("./node_modules/.bin/forge" --version)',
  );
  assert.ok(npmInstall < npmAudit);
  assert.ok(npmAudit < npmVerify);
  assert.ok(npmVerify < npmRebuild);
  assert.ok(npmRebuild < npmNative);
  assert.ok(npmNative < npmVersion);
  assert.ok(
    run.indexOf('[[ "$forge_version" == "$VERSION" ]]', npmVersion) >
      npmVersion,
  );
  const bunAdd = at('bun add --ignore-scripts "@southbrick/forge@$VERSION"');
  const bunVerify = run.indexOf(
    '"$GITHUB_WORKSPACE/platform-packed" verify',
    bunAdd,
  );
  const bunPostinstall = at(
    "npm --prefix node_modules/@southbrick/forge run postinstall",
  );
  const bunNative = run.indexOf(
    '"$GITHUB_WORKSPACE/platform-packed" native',
    bunPostinstall,
  );
  const bunVersion = run.indexOf(
    'forge_version=$("./node_modules/.bin/forge" --version)',
    bunNative,
  );
  assert.ok(bunAdd < bunVerify);
  assert.ok(bunVerify < bunPostinstall);
  assert.ok(bunPostinstall < bunNative);
  assert.ok(bunNative < bunVersion);
  assert.ok(
    run.indexOf('[[ "$forge_version" == "$VERSION" ]]', bunVersion) >
      bunVersion,
  );
  assert.equal(run.match(/npm rebuild/g)?.length, 1);
  assert.equal(
    run.match(/npm --prefix node_modules\/@southbrick\/forge run postinstall/g)
      ?.length,
    1,
  );
}, 1000);

test("promotion derives the channel and polls the tag after the write", () => {
  const promote = workflow().jobs.promote?.steps.find((step) =>
    step.run?.includes("npm dist-tag add"),
  );
  const run = promote?.run ?? "";
  expect(run).toMatch(
    /if \[\[ "\$VERSION" == \*-\* \]\]; then\s+TAG=beta\s+else\s+TAG=latest\s+fi/,
  );
  expect(run).toContain('npm dist-tag add "@southbrick/forge@$VERSION" "$TAG"');
  assert.match(run, /dist-tags\?nocache=\$\{crypto\.randomUUID\(\)\}/);
  assert.match(run, /'Cache-Control': 'no-cache'/);
  assert.match(run, /read_tag before\n[^]*npm dist-tag add.*\nread_tag after/);
  assert.match(
    run,
    /READ_MODE="\$1" STATE="\$RUNNER_TEMP\/forge-dist-tag-\$TAG" bun run -/,
  );
  assert.match(
    run,
    /import \{afterTag, beforeTag\} from '\.\/tools\/release\/dist-tag\.ts'/,
  );
  assert.match(
    run,
    /writeFileSync\(state, \(await beforeTag\(tag, version, \{read\}\)\) \?\? ''\)/,
  );
  assert.match(run, /readFileSync\(state, 'utf8'\) \|\| undefined/);
  assert.match(
    run,
    /await afterTag\(tag, version, before, \{read, log: console\.error\}\)/,
  );
  expect(run).not.toMatch(/npm view/);
  expect(run).not.toMatch(/npm dist-tag add[^\n]*\blatest\b/);
  const helper = readFileSync(
    new URL("../../tools/release/dist-tag.ts", import.meta.url),
    "utf8",
  );
  expect(helper).toContain("Bun.semver.order(current, version) > 0)");
  expect(helper).toContain("180_000");
  expect(helper).toContain("10_000");
  expect(helper).toContain("seen.current !== before");
  expect(helper).toContain(
    "registry ${tag}: expected ${version}, got ${seen.current}",
  );
  assert.match(
    helper,
    /expected \$\{version\}, got \$\{[^}]+\} after \$\{elapsed\}ms/,
  );
  expect(helper).toContain("unproven for ${elapsed}ms");
}, 1000);

test("promotion requires the installed registry journey and exact identity/provenance policy", () => {
  requiredReadback(workflow());
  const job = workflow().jobs.readback!;
  const runs = job.steps.map((step) => step.run ?? "").join("\n");
  expect(runs).toContain("--include-attestations");
  expect(runs).toContain("tools/release/readback.mjs");
  expect(runs.match(/readback\.mjs[^\n]*platform-packed/g)).toHaveLength(4);
  const proof = new URL("../../tools/release/readback.mjs", import.meta.url);
  const proofText = readFileSync(proof, "utf8");
  expect(proofText).toContain('"--version", "--json"');
  expect(proofText).toContain("gunzipSync");
  expect(proofText).toContain('".bin", "forge"');
  const journeys = new URL("../../tools/release/journeys.mjs", import.meta.url);
  expect(readFileSync(journeys, "utf8")).toMatch(/\b480_000\b/);
  expect(workflow().jobs.promote?.needs).toContain("readback");
}, 1000);

for (const change of [
  "omitted",
  "commented journey",
  "swallowed journey",
  "if false",
  "ignored step failure",
  "ignored job failure",
  "conditional promotion",
  "conditional readback",
  "unconditional publish",
  "dispatch source",
  "changed request bound",
  "wait in matrix",
  "visibility bypass",
  "unverified setup version",
  "unverified setup run ID",
]) {
  test(`release guard refuses ${change}`, () => {
    const w = workflow();
    const cold = w.jobs.readback!.steps.find((s) =>
      s.run?.includes("npm install --ignore-scripts"),
    )!;
    if (change === "omitted")
      cold.run = cold.run!.replaceAll(
        "npm audit signatures",
        "echo signatures omitted",
      );
    const journey = w.jobs.readback!.steps.find(
      (s) => s.name === "Required registry journeys",
    )!;
    if (change === "commented journey")
      journey.run = journey.run!.replace(
        "node tools/release/journeys.mjs",
        "# node tools/release/journeys.mjs",
      );
    if (change === "swallowed journey") journey.run += " || true";
    if (change === "if false") cold.if = false;
    if (change === "ignored step failure") cold["continue-on-error"] = true;
    if (change === "ignored job failure")
      w.jobs.readback!["continue-on-error"] = true;
    if (change === "conditional promotion") w.jobs.promote!.if = "always()";
    if (change === "conditional readback") w.jobs.readback!.if = false;
    if (change === "unconditional publish") {
      const publication = w.jobs.publish!.steps.find((s) =>
        s.run?.includes("npm publish"),
      )!;
      delete publication.if;
    }
    if (change === "dispatch source")
      w.jobs.verify!.outputs!.source_sha = "${{ github.sha }}";
    if (change === "changed request bound") {
      for (const name of ["registry-visibility", "readback"]) {
        const registry = w.jobs[name]!.steps.find((s) =>
          s.run?.includes("AbortSignal.timeout"),
        )!;
        registry.run = registry.run!.replace(
          "requestMs = 10000",
          "requestMs = 10001",
        );
      }
    }
    if (change === "wait in matrix") {
      const registry = w.jobs.readback!.steps.find((s) =>
        s.run?.includes("AbortSignal.timeout"),
      )!;
      registry.env = { REGISTRY_VISIBILITY_WAIT: "true" };
    }
    if (change === "visibility bypass")
      w.jobs.readback!.needs = ["verify", "publish"];
    const setup = w.jobs.readback!.steps.find((s) => s.uses === journeySetup)!;
    if (change === "unverified setup version")
      setup.with!.version = "unverified";
    if (change === "unverified setup run ID")
      setup.with!["release-run-id"] = "0";
    expect(() => requiredReadback(w)).toThrow();
  }, 1000);
}

for (const change of [
  "step shell",
  "step directory",
  "job shell",
  "workflow shell",
  "step NODE_OPTIONS",
  "job NODE_OPTIONS",
  "workflow NODE_OPTIONS",
  "step extra env",
  "job extra env",
  "workflow extra env",
  "extra step key",
  "loader on another step",
]) {
  test(`release execution settings refuse ${change}`, () => {
    const w = workflow(),
      job = w.jobs.readback!;
    const step = job.steps.find(
      (s) => s.name === "Required registry journeys",
    )!;
    if (change === "step shell") step.shell = 'bash -c "exit 0" {0}';
    if (change === "step directory") step["working-directory"] = "foreign";
    if (change === "job shell")
      job.defaults = { run: { shell: 'bash -c "exit 0" {0}' } };
    if (change === "workflow shell")
      w.defaults.run.shell = 'bash -c "exit 0" {0}';
    const options = {
      NODE_OPTIONS: "--import=data:text/javascript,process.exit(0)",
    };
    if (change === "step NODE_OPTIONS") step.env = options;
    if (change === "job NODE_OPTIONS") job.env = options;
    if (change === "workflow NODE_OPTIONS") Object.assign(w.env, options);
    if (change === "step extra env") step.env = { UNREVIEWED: "yes" };
    if (change === "job extra env") job.env = { UNREVIEWED: "yes" };
    if (change === "workflow extra env") w.env.UNREVIEWED = "yes";
    if (change === "extra step key")
      Object.assign(step, { uses: "foreign/action@main" });
    if (change === "loader on another step")
      job.steps[0]!.env = { BASH_ENV: "exit-zero.sh" };
    expect(() => requiredReadback(w)).toThrow();
  }, 1000);
}

test("verify approves one digest for the five downloaded platform artifacts", () => {
  const { jobs } = workflow();
  expect(jobs.verify?.outputs?.platform_digest).toBe(
    "${{ steps.platform.outputs.digest }}",
  );
  const downloads = Object.entries(jobs).map(([name, job]) => ({
    name,
    found: job.steps.filter((step) =>
      step.with?.pattern?.startsWith("native-package-"),
    ),
  }));
  for (const { name, found } of downloads) {
    expect(found, name).toHaveLength(1);
    expect(found[0]?.with).toMatchObject({
      pattern: "native-package-*",
      path: "platform-packed",
      "merge-multiple": true,
      "run-id": "${{ inputs.run_id }}",
      "github-token": "${{ github.token }}",
    });
  }
  const platform = jobs.verify?.steps.find((step) => step.id === "platform");
  expect(platform?.run?.trim()).toBe(
    'digest=$(bun tools/release/platform-packages.ts verify platform-packed "$TARBALL")\necho "digest=$digest" >> "$GITHUB_OUTPUT"',
  );
  const check = jobs.verify?.steps.findIndex((step) => step.id === "check");
  const approved = jobs.verify?.steps.findIndex(
    (step) => step.id === "platform",
  );
  expect(check).toBeGreaterThanOrEqual(0);
  expect(approved).toBeGreaterThan(check!);
}, 1000);

test("platform writes precede the @southbrick/forge publish and tag write", () => {
  const { jobs } = workflow();
  const publish = jobs.publish?.steps.find((step) =>
    step.run?.includes("npm publish"),
  )?.run;
  const promote = jobs.promote?.steps.find((step) =>
    step.run?.includes("npm dist-tag add"),
  )?.run;
  expect(publish).toMatch(
    /platform-packages\.ts publish[^\n]*\nnpm publish "\$TARBALL"/,
  );
  expect(promote).toMatch(
    /platform-packages\.ts promote[^\n]*\nnpm dist-tag add "@southbrick\/forge@\$VERSION"/,
  );
}, 1000);

test("readback-only recovery never publishes or moves tags", () => {
  const { jobs } = workflow();
  const recovery = jobs.publish?.steps.find((step) =>
    step.run?.includes(recoverySummary),
  );
  expect(recovery?.if).toBe(recoveryCondition);
  expect(recovery?.run).not.toContain("platform-packages.ts publish");
  expect(recovery?.run).not.toContain("npm publish");
  expect(
    jobs.promote?.steps.some((step) => step.run?.includes(recoverySummary)),
  ).toBe(false);
}, 1000);

test("release validates live main before both approved registry mutations", () => {
  const { jobs } = workflow();
  expect(jobs.verify?.outputs?.main_sha).toBe(
    "${{ steps.source.outputs.main_sha }}",
  );
  for (const [name, mutation] of [
    ["publish", "npm publish"],
    ["promote", "npm dist-tag add"],
  ] as const) {
    const job = jobs[name]!;
    const write = job.steps.findIndex((step) => step.run?.includes(mutation));
    const step = job.steps[write];
    expect(step).toMatchObject({
      env: {
        RUN_ID: "${{ inputs.run_id }}",
        READBACK_ONLY: "${{ inputs.readback_only }}",
        GH_TOKEN: "${{ github.token }}",
        APPROVED_MAIN_SHA: "${{ needs.verify.outputs.main_sha }}",
      },
    });
    expect(step?.if).toBe(name === "publish" ? publishCondition : undefined);
    expect(step?.["continue-on-error"]).toBeUndefined();
    const platform =
      name === "publish"
        ? "bun tools/release/platform-packages.ts publish platform-packed"
        : "bun tools/release/platform-packages.ts promote platform-packed";
    expect(step?.run).toContain(
      `bun tools/release/source.ts\nunset GH_TOKEN\n${platform} "$PLATFORM_DIGEST"\n${mutation}`,
    );
    expect(job.permissions?.actions).toBe("read");
    expect(
      job.steps
        .slice(0, write)
        .some((step) => step.uses?.startsWith("actions/checkout@")),
    ).toBe(true);
    expect(
      job.steps
        .slice(0, write)
        .some((step) => step.uses?.startsWith("oven-sh/setup-bun@")),
    ).toBe(true);
  }
}, 1000);
