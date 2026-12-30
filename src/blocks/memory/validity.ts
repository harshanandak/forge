const UTC_ISO_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?Z$/;

export function defaultLevel(policy: unknown, inProject: boolean): unknown {
  if (policy !== "nearest") return policy;
  return inProject ? "project" : "device";
}

export const VALID_TO_ERROR =
  "validTo must be a real UTC ISO-8601 timestamp ending in Z (YYYY-MM-DDTHH:MM:SSZ or with up to 3 fractional digits)";

export function validUtcIso(value: string): boolean {
  const match = UTC_ISO_PATTERN.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || day < 1) return false;
  if (hour > 23 || minute > 59 || second > 59) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= days[month - 1]! && Number.isFinite(Date.parse(value));
}

export function isExpired(
  value: { readonly validTo?: string | undefined },
  nowMs: number,
): boolean {
  return (
    typeof value.validTo === "string" && Date.parse(value.validTo) <= nowMs
  );
}
