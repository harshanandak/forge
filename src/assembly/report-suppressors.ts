const names = [
  "DO_NOT_TRACK",
  "FORGE_REPORTS_DEBUG",
  "FORGE_NO_TELEMETRY",
] as const;

type Suppressors = Partial<Record<(typeof names)[number], "1" | "0" | "">>;

export function reportSuppressors(
  env: Readonly<Record<string, string | undefined>>,
  platform: string,
): Suppressors {
  const result: Suppressors = {};
  for (const [key, value] of Object.entries(env)) {
    const name = names.find(
      (candidate) =>
        candidate === (platform === "win32" ? key.toUpperCase() : key),
    );
    if (name === undefined || value === undefined) continue;
    if (value !== "" && value !== "0") result[name] = "1";
    else if (result[name] !== "1") result[name] = result[name] || value;
  }
  return result;
}
