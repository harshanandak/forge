export function isDoctorCommand(argv: readonly string[]): boolean {
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i]!;
    if (word === "--input") i++;
    else if (!word.startsWith("-"))
      return word === "doctor" || word === "doctor.check";
  }
  return false;
}
