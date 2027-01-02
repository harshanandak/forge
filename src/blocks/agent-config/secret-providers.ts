import { closed } from "../../contract/config-schema.ts";
import type { SchemaObject } from "../../contract/schema.ts";

export interface SecretEnv {
  readonly name: string;
  readonly reference: string;
}
export type SecretLimit =
  | { readonly kind: "only"; readonly flag: string; readonly sep: string }
  | {
      readonly kind: "each";
      readonly flag: string;
      readonly from: string;
      readonly to: string;
    };
interface FieldSpec {
  readonly name: "project" | "config";
  readonly flag: string;
  readonly pattern: string;
  readonly maxLength: number;
}
export interface SecretProviderDescription {
  readonly program: string;
  readonly run: readonly string[];
  readonly experimental: boolean;
  readonly login?: string;
  readonly fields: readonly FieldSpec[];
  readonly limit: SecretLimit;
}
const f = (name: "project" | "config", pattern: string): FieldSpec => ({
  name,
  flag: `--${name}`,
  pattern,
  maxLength: 64,
});
export const SECRET_PROVIDERS: Readonly<
  Record<"doppler" | "deadbolt", SecretProviderDescription>
> = {
  doppler: {
    program: "doppler",
    run: ["run"],
    experimental: false,
    login: "DOPPLER_TOKEN",
    fields: [
      f("project", "^[a-z0-9][a-z0-9-]*$"),
      f("config", "^[a-z0-9][a-z0-9_-]*$"),
    ],
    limit: { kind: "only", flag: "--only-secrets", sep: "," },
  },
  deadbolt: {
    program: "deadbolt",
    run: ["run"],
    experimental: true,
    fields: [],
    limit: {
      kind: "each",
      flag: "--env",
      from: "secret://",
      to: "deadbolt://",
    },
  },
};

export interface SecretBlockConfig {
  readonly provider: "doppler" | "deadbolt";
  readonly project?: string;
  readonly config?: string;
  readonly experimental?: true;
}
const ENTRIES = Object.entries(SECRET_PROVIDERS);
export const PROVIDER_REQUIREMENTS: string = `Set secretBlock to ${ENTRIES.map(
  ([n, d]) => {
    const f = d.fields.map((s) => s.name).join(" and ");
    return `${n} with ${[d.experimental ? "experimental true" : "", f ? `a ${f}` : ""].filter(Boolean).join(" and ")}`;
  },
).join(", or ")}, to start this server.`;

export function secretBlockSchema(): SchemaObject {
  const props: Record<string, SchemaObject> = {
    provider: { enum: ENTRIES.map(([n]) => n) },
    experimental: { const: true },
  };
  for (const [, d] of ENTRIES)
    for (const { name, pattern, maxLength } of d.fields)
      props[name] = { type: "string", pattern, maxLength };
  const exp = ENTRIES.filter(([, d]) => d.experimental).map(([n]) => n);
  return {
    ...closed(props, ["provider"]),
    if: { properties: { provider: { enum: exp } } },
    then: { required: ["experimental"] },
  };
}
export const secretProviderLogin = (cmd: string): string[] => {
  const l = ENTRIES.find(([, d]) => d.program === cmd)?.[1].login;
  return l ? [l] : [];
};
export function buildSecretLaunch(
  d: SecretProviderDescription,
  block: SecretBlockConfig,
  secrets: readonly SecretEnv[],
  executable: string,
  args: readonly string[],
): { readonly command: string; readonly args: string[] } | undefined {
  const ok = (v: unknown) => typeof v === "string" && v.trim().length > 0;
  const l = d.limit as Partial<Record<string, unknown>> | undefined;
  const okLimit =
    l?.kind === "only"
      ? ok(l.flag) && ok(l.sep)
      : l?.kind === "each" && ok(l.flag) && ok(l.from) && ok(l.to);
  if (!okLimit)
    throw new Error(
      `Secret provider ${d.program} must limit which secret names the started program receives.`,
    );
  if (d.experimental && block.experimental !== true) return undefined;
  const built = [...d.run];
  for (const s of d.fields) {
    const v = block[s.name];
    if (
      typeof v !== "string" ||
      v.length > s.maxLength ||
      !new RegExp(s.pattern).test(v)
    )
      return undefined;
    built.push(s.flag, v);
  }
  const lim = d.limit;
  if (lim.kind === "only")
    built.push(lim.flag, secrets.map((s) => s.name).join(lim.sep));
  else {
    for (const s of secrets) {
      if (!s.reference.startsWith(lim.from))
        throw new Error(`Secret ${s.name} must start with ${lim.from}.`);
      const rest = s.reference.slice(lim.from.length);
      built.push(lim.flag, `${s.name}=${lim.to}${rest}`);
    }
  }
  return { command: d.program, args: [...built, "--", executable, ...args] };
}
