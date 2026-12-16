export function stockInstallScript(env: NodeJS.ProcessEnv): boolean {
  return env.npm_config_user_agent?.startsWith("npm/") === true;
}
