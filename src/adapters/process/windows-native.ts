import { createRequire } from "node:module";

export function loadWindowsNative(
  require: NodeJS.Require = createRequire(import.meta.url),
): unknown {
  try {
    return createRequire(require.resolve("koffi"))(
      `@koromix/koffi-win32-${process.arch}`,
    );
  } catch {
    return require("koffi");
  }
}
