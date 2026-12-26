type Check = () => Promise<boolean>;
interface Socket {
  readonly readyState: number;
  close(code: number, reason: string): void;
}
const upgrades = new WeakMap<Request, Check>();
const sessions = new WeakMap<
  Socket,
  { check: Check; tail: Promise<void>; pending: number }
>();
export function rememberUpgrade(request: Request, current: Check) {
  upgrades.set(request, current);
}
export function attachBinding(request: Request, socket: Socket) {
  const check = upgrades.get(request);
  if (check)
    sessions.set(socket, { check, tail: Promise.resolve(), pending: 0 });
}
export function needsBinding(
  env: Readonly<Record<string, unknown>>,
  projects: readonly string[],
) {
  const names = env.FORGE_BINDING_PROJECTS;
  if (typeof names !== "string") return false;
  const enabled = names.split(",").map((name) => name.trim());
  return (
    !projects.length || projects.some((project) => enabled.includes(project))
  );
}
export function checkedFrame(
  socket: Socket,
  deliver: () => void,
): Promise<void> {
  const session = sessions.get(socket);
  const refuse = () => {
    sessions.delete(socket);
    if (socket.readyState === 1)
      socket.close(4003, "Sign in again with forge auth login.");
  };
  if (!session || session.pending >= 64) {
    refuse();
    return Promise.resolve();
  }
  session.pending++;
  session.tail = session.tail
    .then(async () => {
      if (socket.readyState !== 1 || !(await session.check())) return refuse();
      if (sessions.get(socket) === session && socket.readyState === 1)
        deliver();
    })
    .catch(refuse)
    .finally(() => {
      session.pending--;
    });
  return session.tail;
}

export function framesSettled(socket: Socket) {
  return sessions.get(socket)?.tail ?? Promise.resolve();
}
