import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { gunzipSync } from "node:zlib";
import { escapeDisplayText } from "../../src/contract/display-text.ts";
import {
  escapePointer,
  isSchemaObject,
  type SchemaObject,
} from "../../src/contract/schema.ts";
import { digestValue } from "../../src/core/config/pointer.ts";
import { tarEntries } from "../release/native-packages.ts";
import {
  below,
  HINT,
  json,
  load,
  MAX_ENDPOINTS,
  parseInventory,
  refuse,
  resolved,
  type Offered,
} from "./adapter.ts";

const MAX_PACKAGE_BYTES = 64 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 256 * 1024 * 1024;
const DIALECT =
  /^https?:\/\/json-schema\.org\/(?:draft-07|draft\/2020-12)\/schema#?$/;
const words = (text: string): ReadonlySet<string> => new Set(text.split(" "));
const DESCRIBES = words(
  "$schema $id $comment title examples default deprecated readOnly writeOnly",
);
const ONLY_NARROWS = words(
  "pattern format multipleOf contains minContains maxContains dependentRequired dependentSchemas dependencies unevaluatedProperties unevaluatedItems contentEncoding contentMediaType contentSchema",
);
const WIDER_INSIDE_IS_NOT_WIDER = words("not if oneOf");

function translate(root: unknown, start: string, dropped: string[]) {
  const before = dropped.length;
  let turnedRef = false;
  const visit = (node: unknown, at: string, turned: boolean): unknown => {
    if (!isSchemaObject(node)) return node;
    const kept = new Map<string, unknown>();
    for (const [key, value] of Object.entries(node)) {
      const here = `${at}/${escapePointer(key)}`;
      if (key === "$schema" && !DIALECT.test(String(value)))
        refuse(`${here} names an unsupported dialect`);
      if (key === "$id" && at !== start) refuse(`${here} is not at the root`);
      if (DESCRIBES.has(key) || key.startsWith("x-")) continue;
      if (
        ONLY_NARROWS.has(key) &&
        !(key === "format" && value === "date-time")
      ) {
        if (turned) refuse(`${here} cannot be dropped inside not, if or oneOf`);
        dropped.push(here);
        continue;
      }
      if (key === "$ref") turnedRef ||= turned;
      const name = key === "definitions" ? "$defs" : key;
      if (kept.has(name)) refuse(`${here} and $defs are both used`);
      const inside = turned || WIDER_INSIDE_IS_NOT_WIDER.has(key);
      const child = (part: unknown, step: string | number) =>
        visit(
          part,
          step === "" ? here : `${here}/${escapePointer(String(step))}`,
          inside,
        );
      kept.set(
        name,
        key === "$ref"
          ? String(value).replace(/^#\/definitions\//, "#/$defs/")
          : below(key, value, child),
      );
    }
    return Object.fromEntries(kept);
  };
  if (!isSchemaObject(root)) return refuse(`${start} is not a schema object`);
  const schema = visit(root, start, false) as SchemaObject;
  if (turnedRef && dropped.length > before)
    refuse(`${dropped[before]} may be used inside not, if or oneOf`);
  resolved(schema);
  return schema;
}

const undescribed = (node: unknown): unknown =>
  isSchemaObject(node)
    ? Object.fromEntries(
        Object.entries(node)
          .filter(
            ([key, value]) =>
              typeof value !== "string" ||
              (key !== "description" && key !== "title"),
          )
          .map(([key, value]) => [key, below(key, value, undescribed)]),
      )
    : node;
const PARTS = words("inputSchema outputSchema annotations");

function endpoint(tool: SchemaObject): Offered {
  const { name, description, annotations } = tool as {
    name: string;
  } & SchemaObject;
  const parts = Object.entries(undescribed(tool) as SchemaObject).map(
    ([key, value]) => [key, PARTS.has(key) ? undescribed(value) : value],
  );
  const hints = Object.entries(
    isSchemaObject(annotations) ? annotations : {},
  ).filter(
    ([key, value]) => typeof value === "boolean" && RegExp(HINT).test(key),
  );
  const known = {
    name,
    ...(typeof description === "string" ? { description } : {}),
    upstreamDigest: digestValue(Object.fromEntries(parts)),
    ...(hints.length > 0
      ? { hints: Object.fromEntries(hints) as Record<string, boolean> }
      : {}),
  };
  try {
    if (escapeDisplayText(name) !== name || name.includes("\n"))
      refuse("its name contains control characters");
    const dropped: string[] = [];
    const input = translate(tool.inputSchema, "/input", dropped);
    if (input.type !== "object") refuse("/input is not of type object");
    const output =
      tool.outputSchema === undefined
        ? "unknown"
        : translate(tool.outputSchema, "/output", dropped);
    return {
      ...known,
      input,
      output,
      ...(dropped.length > 0 ? { dropped } : {}),
    };
  } catch (error) {
    const unusable = (error as Error).message;
    return { ...known, input: { not: {} }, output: "unknown", unusable };
  }
}

export function readTools(bytes: Uint8Array): Offered[] {
  const answer = json(bytes);
  const result =
    isSchemaObject(answer) && "result" in answer ? answer.result : answer;
  if (!isSchemaObject(result) || !Array.isArray(result.tools))
    return refuse("it is not an answer to tools/list");
  if (result.nextCursor !== undefined && result.nextCursor !== null)
    refuse("the list is not complete: nextCursor says that more tools follow");
  if (result.tools.length > MAX_ENDPOINTS)
    refuse(`it lists more than ${MAX_ENDPOINTS} tools`);
  return result.tools.map((tool: unknown, index) =>
    isSchemaObject(tool) && typeof tool.name === "string"
      ? endpoint(tool)
      : refuse(`tool ${index} has no name`),
  );
}

export function readPackage(bytes: Uint8Array) {
  gunzipSync(bytes, { maxOutputLength: MAX_UNPACKED_BYTES });
  const packed = tarEntries(Buffer.from(bytes)).get("package/package.json");
  const manifest = packed ? json(packed.data) : undefined;
  if (!isSchemaObject(manifest))
    return refuse("it has no usable package/package.json");
  const digest = createHash("sha512").update(bytes).digest("base64");
  const { name, version } = manifest;
  return { name, version, integrity: `sha512-${digest}` };
}

if (import.meta.main)
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: { package: { type: "string" }, out: { type: "string" } },
    });
    const [list, ...rest] = positionals;
    if (!list || !values.package || rest.length > 0)
      throw new Error(
        "usage: inventory.ts <tools-list.json> --package <file.tgz> [--out <file>]",
      );
    const inventory = {
      schemaVersion: "forge.adapter-inventory/1",
      kind: "mcp",
      source: load(values.package, readPackage, MAX_PACKAGE_BYTES),
      endpoints: load(list, readTools),
    };
    const text = escapeDisplayText(`${JSON.stringify(inventory, null, 2)}\n`);
    parseInventory(new TextEncoder().encode(text));
    if (values.out) writeFileSync(values.out, text, { flag: "wx" });
    else process.stdout.write(text);
  } catch (error) {
    console.error(escapeDisplayText((error as Error).message, "fragment"));
    process.exitCode = 2;
  }
