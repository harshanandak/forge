export function envValue(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  platform: NodeJS.Platform | undefined,
): string | undefined {
  if (platform !== "win32") return env[name];
  const wanted = name.toUpperCase();
  const key = Object.keys(env)
    .sort()
    .find((candidate) => candidate.toUpperCase() === wanted);
  return key === undefined ? undefined : env[key];
}
