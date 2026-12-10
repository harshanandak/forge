export const SERVE_PROJECT_NAME: string = "[a-z0-9][a-z0-9._-]{0,63}";

const SERVE_PROJECT_NAME_WHOLE: RegExp = new RegExp(`^${SERVE_PROJECT_NAME}$`);

const RESERVED_SERVE_PROJECT_NAMES: ReadonlySet<string> = new Set([
  "serve-meta",
  "serve.lock",
]);

export const isServeProjectName = (value: unknown): value is string =>
  typeof value === "string" &&
  SERVE_PROJECT_NAME_WHOLE.exec(value)?.[0] === value &&
  !value.includes("..") &&
  !RESERVED_SERVE_PROJECT_NAMES.has(value);
