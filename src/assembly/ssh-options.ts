export function sshOptions(...extra: string[]): string[] {
  const flags = [
    "StrictHostKeyChecking=yes",
    "ForwardAgent=no",
    "ControlMaster=no",
    "ControlPath=none",
    "PermitLocalCommand=no",
    "RequestTTY=no",
    "Tunnel=no",
    "IdentitiesOnly=yes",
    "UpdateHostKeys=no",
  ];
  return [
    "-F",
    "none",
    ...[...flags, ...extra].flatMap((flag) => ["-o", flag]),
  ];
}
