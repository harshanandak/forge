import { command } from "./io.mjs";
import { absolutePath } from "./manifest.mjs";
import { scanEntries } from "./preflight.mjs";

const shellFiles = new Set([".bashrc", ".bash_logout", ".profile", ".zshrc"]);

export function sandboxUser(user) {
  const passwd = command("getent", ["passwd", user]);
  const fields = passwd.stdout?.trimEnd().split(":") ?? [];
  if (
    passwd.status !== 0 ||
    fields.length !== 7 ||
    fields[0] !== user ||
    !absolutePath(fields[5]) ||
    !/^\d+$/.test(fields[2]) ||
    !/^\d+$/.test(fields[3])
  )
    return null;
  return { home: fields[5], uid: Number(fields[2]), gid: Number(fields[3]) };
}

export function scanHomes(invokingHome, manifestHome, findings) {
  const homes = [...new Set([invokingHome, manifestHome])];
  for (const [index, home] of homes.entries())
    scanEntries(
      home,
      index === 0 ? "[home]" : "[manifest home]",
      shellFiles,
      findings,
    );
}
