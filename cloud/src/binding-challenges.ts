import {
  canonicalBinding,
  type BindingV1,
} from "../../src/contract/scope-binding.ts";
import type { NonceStore } from "./v3-binding.ts";

const identity = (binding: BindingV1) =>
  new TextDecoder().decode(canonicalBinding(binding));

export class BindingChallenges implements NonceStore {
  readonly #pending = new Map<string, { identity: string; expires: number }>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  issue(binding: BindingV1): string {
    const nonce = crypto.randomUUID();
    const oldest = this.#pending.keys().next();
    if (this.#pending.size >= 1024 && !oldest.done)
      this.#pending.delete(oldest.value);
    this.#pending.set(nonce, {
      identity: identity(binding),
      expires: this.#now() + 30000,
    });
    return nonce;
  }

  consumeOnce(nonce: string, binding: BindingV1): Promise<boolean> {
    const pending = this.#pending.get(nonce);
    if (
      !pending ||
      !(this.#now() < pending.expires) ||
      pending.identity !== identity(binding)
    )
      return Promise.resolve(false);
    return Promise.resolve(this.#pending.delete(nonce));
  }
}
