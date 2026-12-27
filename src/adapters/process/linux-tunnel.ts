import { constants } from "node:os";
import koffi from "koffi";

const PR_SET_PDEATHSIG = 1;
const prctl = koffi
  .load(null)
  .func(
    "int prctl(int, unsigned long, unsigned long, unsigned long, unsigned long)",
  );
const [, , owner, file, ...args] = process.argv;
if (
  !file ||
  !process.execve ||
  prctl(PR_SET_PDEATHSIG, constants.signals.SIGKILL, 0, 0, 0) !== 0 ||
  process.ppid !== Number(owner)
)
  process.exit(1);
process.execve(file, [file, ...args], process.env);
