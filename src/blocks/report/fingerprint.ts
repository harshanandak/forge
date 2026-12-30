export type ReportKind = "bug" | "wrong" | "suggest" | "missing" | "friction";

export const FINGERPRINT_VERSION = "fp1";

const UUID = /\b[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}\b/gi;
const ISSUE_ID = /\b([a-z][\w-]*)-(\d+)\b(?!\.\d)/gi;
const STANDARD_PREFIX =
  /^(?:utf|ucs|ascii|ansi|iso|rfc|ieee|ecma|pkcs|sha|md|crc|aes|des|rsa|tls|ssl|http|quic|base|es|css|html|xml|svg|pdf|png|mp|x)$/i;
const STANDALONE_NUMBER =
  /(?<![\p{L}\p{N}_]|\p{L}-|\p{N}\.)\p{Nd}+(?:(?:,\p{Nd}+)+|\.\p{Nd}+)?(?![\p{L}\p{N}_]|\.\p{N})/gu;

export function reportFingerprint(
  sha256: (value: string) => string,
  dimensions: readonly [op: string, code: string, kind: ReportKind],
  redacted: string,
): string {
  const normalized = redacted
    .replace(UUID, "[redacted]")
    .replace(ISSUE_ID, (match, prefix: string) =>
      STANDARD_PREFIX.test(prefix) ? match : "[redacted]",
    )
    .replace(STANDALONE_NUMBER, "[redacted]");
  const tuple = [FINGERPRINT_VERSION, ...dimensions, normalized];
  return `${FINGERPRINT_VERSION}:${sha256(JSON.stringify(tuple))}`;
}
