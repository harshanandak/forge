export const hookBypass = "HUSKY=0 git commit";
export const hookAssignments = {
  powershell: ["0", "false"].map(
    (v) => "$env:LEFTHOOK = '" + v + "'; git commit",
  ),
  cmd: ["0", "false"].map((v) => "set LEFTHOOK=" + v + " && git commit"),
  bash: ["0", "false"].map((v) => "LEFTHOOK=" + v + " git commit"),
};
