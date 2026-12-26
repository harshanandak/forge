export function deviceRootOverride(
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const value = env.FORGE_DEVICE_ROOT;
  return value === undefined || value.trim().length === 0 ? undefined : value;
}
