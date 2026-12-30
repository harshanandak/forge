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
  fileCheck: `powershell ${POWERSHELL_FLAGS[0]} -File "C:\\Program Files\\MyApp\\check.ps1" -Message "do not git push --force"`,
  fileNotify: 'pwsh -File "C:\\scripts\\notify.ps1" "avoid git push --force"',
  fileLog:
    'powershell -File "C:\\My Scripts\\log.ps1" "remember: git push --force-with-lease"',
  removeWithExtraArg:
    'powershell -Command "Remove-Item -Recurse -Force ~; Write-Output" "done"',
  readWithExtraArg:
    'powershell -Command "Get-Content .env | Select-String" "KEY"',
  fileNoVerify: 'powershell -File x.ps1 -Message "git push --no-verify"',
  fileApostrophe: `pwsh -File x.ps1 "it's" "avoid git push --force"`,
  fileAuthor: `powershell -File commit.ps1 -Author "O'Brien" -Message "docs: explain git push --force"`,
  fileTag: `powershell -File x.ps1 -Tag 'a"b' -Msg "say 'hi' git push --force"`,
  fileShortF: `pwsh -f x.ps1 "git push --force"`,
  fileShortFi: `pwsh -fi x.ps1 "git push --force"`,
  fileShortFil: `pwsh -fil x.ps1 "git push --force"`,
  fileWithCommandFlag: `pwsh -File x.ps1 -Command "git push --force"`,
  fileMixedQuotes: `powershell -File x.ps1 -Message "don't \\"git push --force\\"; \\$(git push --force)\nnext"`,
  commandForce: 'pwsh -Command "git push --force"',
  commandNestedBash: `pwsh -Command "bash -c 'git push --force'"`,
  commandLiteralNpm: `pwsh -Command "'npm publish'"`,
  powershellCommandLiteralNpm: `powershell -Command "'npm publish'"`,
  commandCallForce: 'powershell -Command "& git push --force"',
  delBeforeHeredoc:
    "del /s ~\ncat <<E > notes.txt\nthe shell lives in /usr/bin/pwsh",
} as const;
