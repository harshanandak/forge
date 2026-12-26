import type { V3Image } from "./v3-store.ts";

type Collection = keyof V3Image["entries"];

export const UTF8_ENCODER = new TextEncoder();

export interface ReadImageStamp {
  readonly root: V3Image["root"];
  readonly head: number;
  readonly eventWatermark: number;
  readonly tailBytes: number;
  readonly sizes: Readonly<Partial<Record<Collection, number>>>;
}

export const canUseReadCache = (image: V3Image): boolean =>
  !image.stale && image.staged.length === 0;

export function readStampOf(
  image: V3Image,
  collections: readonly Collection[],
): ReadImageStamp {
  const sizes: Partial<Record<Collection, number>> = {};
  for (const c of collections) sizes[c] = image.entries[c].size;
  return {
    root: image.root,
    head: image.head,
    eventWatermark: image.eventWatermark,
    tailBytes: image.tailBytes,
    sizes,
  };
}

export function sameReadStamp(
  stamp: ReadImageStamp,
  image: V3Image,
  collections: readonly Collection[],
): boolean {
  if (
    stamp.root !== image.root ||
    stamp.head !== image.head ||
    stamp.eventWatermark !== image.eventWatermark ||
    stamp.tailBytes !== image.tailBytes
  )
    return false;
  return collections.every((c) => stamp.sizes[c] === image.entries[c].size);
}

export interface BoundedImageCache<T> {
  get(image: V3Image): T | undefined;
  set(image: V3Image, value: T, bytes: number): boolean;
  delete(image: V3Image): void;
  bytes(): number;
  count(): number;
}

const droppers: ((image: V3Image) => void)[] = [];
export const dropV3ReadCaches = (image: V3Image): void => {
  for (const drop of droppers) drop(image);
};

export function createBoundedImageCache<T>(
  budgetBytes: number,
  register = false,
): BoundedImageCache<T> {
  type Entry = {
    readonly value: T;
    readonly bytes: number;
    readonly token: symbol;
  };
  type Slot = { readonly ref: WeakRef<V3Image>; readonly bytes: number };
  const byImage = new WeakMap<V3Image, Entry>();
  const lru = new Map<symbol, Slot>();
  let totalBytes = 0;
  const sweep = () => {
    for (const [token, slot] of lru) {
      if (slot.ref.deref() !== undefined) continue;
      lru.delete(token);
      totalBytes -= slot.bytes;
    }
  };
  const remove = (image: V3Image) => {
    const prev = byImage.get(image);
    if (prev === undefined) return;
    byImage.delete(image);
    if (lru.delete(prev.token)) totalBytes -= prev.bytes;
  };
  if (register) droppers.push(remove);
  return {
    get(image) {
      const entry = byImage.get(image);
      if (entry === undefined) return undefined;
      const slot = lru.get(entry.token);
      if (slot !== undefined) {
        lru.delete(entry.token);
        lru.set(entry.token, slot);
      }
      return entry.value;
    },
    set(image, value, bytes) {
      remove(image);
      if (!Number.isFinite(bytes) || bytes < 0 || bytes > budgetBytes)
        return false;
      sweep();
      while (totalBytes + bytes > budgetBytes && lru.size > 0) {
        const oldest = lru.entries().next().value;
        if (oldest === undefined) break;
        lru.delete(oldest[0]);
        totalBytes -= oldest[1].bytes;
        const oldImage = oldest[1].ref.deref();
        if (oldImage !== undefined) byImage.delete(oldImage);
      }
      const token = Symbol();
      byImage.set(image, { value, bytes, token });
      lru.set(token, { ref: new WeakRef(image), bytes });
      totalBytes += bytes;
      return true;
    },
    delete: remove,
    bytes: () => (sweep(), totalBytes),
    count: () => (sweep(), lru.size),
  };
}
