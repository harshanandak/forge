export const GH_COM_TOKEN_ENV: readonly string[] = ["GH_TOKEN", "GITHUB_TOKEN"];
export const GH_ENTERPRISE_TOKEN_ENV: readonly string[] = [
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
];
export const GH_TOKEN_ENV: readonly string[] = [
  ...GH_COM_TOKEN_ENV,
  ...GH_ENTERPRISE_TOKEN_ENV,
];
export const GH_ENV: readonly string[] = [
  ...GH_COM_TOKEN_ENV,
  "GH_HOST",
  ...GH_ENTERPRISE_TOKEN_ENV,
];
