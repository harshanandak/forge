import { AsyncLocalStorage } from "node:async_hooks";

type Confirm = () => Promise<void>;
export const delivery: AsyncLocalStorage<Confirm[]> = new AsyncLocalStorage<
  Confirm[]
>();

export async function confirmWrite(
  clear: (outcome?: "delivered") => Promise<void>,
): Promise<void> {
  const waiting = delivery.getStore();
  if (waiting) waiting.push(() => clear("delivered"));
  else await clear();
}
