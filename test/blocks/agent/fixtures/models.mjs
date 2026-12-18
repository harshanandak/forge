const args = process.argv.slice(2);
const value = (flag) => {
  const at = args.indexOf(flag);
  return at === -1 ? undefined : args[at + 1];
};
const role = args[0] === "route" ? args[1] : undefined;
const project = value("--project");
const size = value("--size");
if (role === "unknown") {
  process.stderr.write(
    'Unknown role "unknown". Roles: build, ops. Aliases: edit\n',
  );
  process.exit(1);
}
if (project === "invalid-path") {
  process.stdout.write(
    "invalid " + JSON.stringify("C:\\Users\\private name\\models.mjs"),
  );
  process.exit(0);
}
if (project === "fail") {
  process.stderr.write("fixture policy failure\n");
  process.exit(1);
}
if (project === "garbage") {
  process.stderr.write("fixture garbage stderr\n");
  process.stdout.write("not-json\n");
  process.exit(0);
}
const payload = {
  role,
  providerInstanceId: "fixture-provider",
  model: "fixture-model",
  options: {
    effort: "high",
    project,
    ...(size === undefined ? {} : { size }),
  },
  fallbacks: [
    {
      providerInstanceId: "fallback-provider",
      model: "fallback-model",
      options: { effort: "low" },
    },
  ],
  modelRules: [{ when: "fallback", use: "fallback-provider" }],
  policyHash: `sha256:${"1".repeat(64)}`,
  catalogHash: `sha256:${"2".repeat(64)}`,
};
process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
