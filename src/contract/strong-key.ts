const canonical = (value: unknown, bytes: number): value is string => {
  if (typeof value !== "string") return false;
  const decoded = Buffer.from(value, "base64url");
  return decoded.length === bytes && decoded.toString("base64url") === value;
};
const FIELD_PRIME = 2n ** 255n - 19n;
const ORDER_EIGHT_Y =
  0x7a03ac9277fdc74ec6cc392cfa53202a0f67100d760b3cba4fd84d3d706a17c7n;
const SMALL_ORDER_Y = new Set([
  0n,
  1n,
  FIELD_PRIME - 1n,
  ORDER_EIGHT_Y,
  FIELD_PRIME - ORDER_EIGHT_Y,
]);
export const strongKey = (value: unknown): value is string => {
  if (!canonical(value, 32)) return false;
  const bytes = Buffer.from(value, "base64url").reverse();
  const y = BigInt.asUintN(255, BigInt(`0x${bytes.toString("hex")}`));
  return y < FIELD_PRIME && !SMALL_ORDER_Y.has(y);
};
