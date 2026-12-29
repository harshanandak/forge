/**
 * The one place tests spell PowerShell's startup flags (see test/structure/powershell-spawn).
 * -NoProfile skips profile scripts and -NonInteractive refuses prompts, so a spawn pays only for
 * PowerShell's own cold start, which CI warms once per Windows job.
 */
export const POWERSHELL_FLAGS = ["-NoProfile", "-NonInteractive"] as const;

export function powerShellArgs(command: string): string[] {
  return [...POWERSHELL_FLAGS, "-Command", command];
}

export const powerShellGuardCases = {
  read: `powershell ${POWERSHELL_FLAGS[0]} -ExecutionPolicy Bypass -Command "Get-Content .env"`,
  pipeline:
    'powershell -Command "Get-Content .env | Where-Object { $_ -match \\"KEY\\" }"',
  remove:
    'powershell -ExecutionPolicy Bypass -Command "Remove-Item -Recurse -Force C:\\Users\\me"',
  quotedRemove:
    'powershell -Command "Remove-Item -Recurse -Force \\"C:\\Users\\me\\""',
  file: "powershell -ExecutionPolicy Bypass -File .\\build.ps1",
  execPrefix: 'powershell -Exec Bypass -Command "Get-Content .env"',
  execPrefixMixedCase: 'powershell -eXEC Bypass -Command "Get-Content .env"',
  fileExecPrefix: "powershell -Exec Bypass -File .\\build.ps1",
} as const;
