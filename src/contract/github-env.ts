const GH_COM_TOKEN_ENV: readonly string[] = ["GH_TOKEN", "GITHUB_TOKEN"];
const GH_CONFIG_ENV: readonly string[] = ["GH_CONFIG_DIR", "XDG_CONFIG_HOME"];
export const GH_COM_ENV: readonly string[] = [
  ...GH_COM_TOKEN_ENV,
  "GH_HOST",
  ...GH_CONFIG_ENV,
];
export const GH_ENV: readonly string[] = [
  ...GH_COM_TOKEN_ENV,
  "GH_HOST",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  ...GH_CONFIG_ENV,
];
