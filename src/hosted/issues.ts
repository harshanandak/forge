import type { WorkFamily } from "./families.ts";
import { validateTrackerItem } from "../generated/validators.ts";
import { validateWithSchema } from "../contract/schema.ts";
const shownId = (stored: string, prefix: string) =>
  /^work-\d+$/.test(stored) ? prefix + "-" + stored.slice(5) : stored;
export const storedIssues: Pick<
  WorkFamily,
  "prefixValid" | "shownId" | "storedId" | "project" | "slotValid"
> = {
  prefixValid: (value: unknown) =>
    validateWithSchema(
      {
        type: "string",
        minLength: 1,
        maxLength: 32,
        pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$",
      },
      value,
    ).length === 0,
  shownId,
  storedId(id: string) {
    const match = /^([a-z0-9]+(?:-[a-z0-9]+)*)-(\d+)$/i.exec(id);
    return match
      ? { prefix: match[1]!.toLowerCase(), id: "work-" + match[2] }
      : undefined;
  },
  project(
    record: Record<string, unknown>,
    value: Record<string, unknown> & { dependsOn: string[] },
    id: string,
    prefix: string,
    lease: unknown,
  ) {
    const shown = (stored: string) => shownId(stored, prefix);
    const {
      closeReason: _reason,
      prefix: _minted,
      lease: _forged,
      ...rest
    } = value;
    const item = {
      ...rest,
      id: shown(id),
      dependsOn: value.dependsOn.map(shown),
      ...(typeof value.parent !== "string"
        ? {}
        : { parent: shown(value.parent) }),
      updatedAt: record.updatedAt,
      revision: record.revision,
      ...(lease !== undefined ? { lease } : {}),
    };
    const checked = validateTrackerItem(item);
    return checked.ok ? checked.value : undefined;
  },
  slotValid(
    key: string,
    value: unknown,
  ): value is Record<string, unknown> & { dependsOn: string[] } {
    return (
      typeof value === "object" &&
      value !== null &&
      !Array.isArray(value) &&
      "id" in value &&
      typeof value.id === "string" &&
      key === "issue:" + value.id &&
      "dependsOn" in value &&
      Array.isArray(value.dependsOn) &&
      value.dependsOn.every((dep: unknown) => typeof dep === "string") &&
      (!("parent" in value) ||
        value.parent === undefined ||
        typeof value.parent === "string")
    );
  },
};
