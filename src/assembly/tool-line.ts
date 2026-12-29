import { Buffer } from "node:buffer";
export class ToolLine {
  private data = Buffer.alloc(0);
  private used = 0;
  get capacity(): number {
    return this.data.length;
  }
  append(part: Uint8Array, limit: number): boolean {
    const required = this.used + part.length;
    if (required > limit) return false;
    if (required > this.capacity) {
      const next = Buffer.allocUnsafe(
        Math.min(limit, Math.max(4096, this.capacity * 2, required)),
      );
      this.data.copy(next, 0, 0, this.used);
      this.data = next;
    }
    this.data.set(part, this.used);
    this.used = required;
    return true;
  }
  take(): Buffer {
    const line = this.data.subarray(0, this.used);
    this.used = 0;
    if (this.capacity > 65536) this.data = Buffer.alloc(0);
    return line;
  }
}
