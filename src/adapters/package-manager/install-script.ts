export function stockInstallScript(env: NodeJS.ProcessEnv): boolean {
  const agent = env.npm_config_user_agent;
  return (
    agent?.startsWith("npm/") === true || agent?.startsWith("bun/") === true
  );
}
