import { parseJsonWithUniqueNames } from "../contract/json-unique-names.ts";
import {
  encodeTelemetry,
  natural,
  verifyTelemetry,
  invalidTelemetry,
  type Lookup,
  type Telemetry,
} from "../contract/mesh-telemetry.ts";

export class TelemetryTable {
  readonly #rows = new Map<string, { seq: number; value?: Telemetry }>();
  accept(raw: unknown, lookup: Lookup, now: number): void {
    const id = (raw as Partial<Telemetry> | null)?.nodeId;
    const row = id && this.#rows.get(id);
    const value = verifyTelemetry(raw, lookup, now, row ? row.seq : 0);
    if (!row && this.#rows.size >= 256) invalidTelemetry();
    this.#rows.set(value.nodeId, {
      seq: value.seq,
      value: Object.freeze(value),
    });
  }
  get(id: string, now: number): Telemetry | undefined {
    if (!natural(now)) return;
    const row = this.#rows.get(id);
    if (row?.value && now - row.value.sampledAtMs >= row.value.ttlMs)
      delete row.value;
    return row?.value;
  }
}
interface Channel {
  encrypted: boolean;
  exchange(frame: Uint8Array, signal: AbortSignal): Promise<Uint8Array>;
}
interface Options {
  enabled: boolean;
  local: Telemetry;
  peerId: string;
  lookup: Lookup;
  table: TelemetryTable;
  now: () => number;
}
export async function exchangeTelemetry(
  channel: Channel,
  options: Options,
  signal: AbortSignal,
): Promise<void> {
  if (options.enabled !== true) return;
  signal.throwIfAborted();
  if (channel.encrypted !== true || options.peerId === options.local.nodeId)
    invalidTelemetry();
  const frame = encodeTelemetry(options.local);
  if (frame.length > 4096) invalidTelemetry();
  const reply = await channel.exchange(frame, signal);
  signal.throwIfAborted();
  if (!(reply instanceof Uint8Array) || reply.byteLength > 4096)
    invalidTelemetry();
  let raw: unknown;
  try {
    raw = parseJsonWithUniqueNames(
      new TextDecoder("utf-8", { fatal: true }).decode(reply),
    );
  } catch {
    invalidTelemetry();
  }
  if ((raw as Partial<Telemetry> | null)?.nodeId !== options.peerId)
    invalidTelemetry();
  options.table.accept(raw, options.lookup, options.now());
}
