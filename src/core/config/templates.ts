// template.* operations. Importing copies a template's config keys into the project as plain,
// editable config, and records each key it wrote with the digest of the value it wrote. There is
// no merge: a key the project already sets to a different value refuses the whole import, naming
// the keys. Removing a template removes exactly the keys it wrote that still hold that value; the
// rest stay and are reported. To diff, revert or blame a config file, use version control.
// A template file's skills are not copied: the record keeps the file's path, and skills sync
// renders `skills/<name>/SKILL.md` next to it on each run.
import { discoveryHints } from "../../generated/core-discovery.ts";
import { jsonEqual } from "../../contract/schema.ts";
import { renderExample } from "../../contract/example.ts";
import { DEFAULT_PARSE_LIMITS } from "../../contract/untrusted.ts";
import { ForgeFailure } from "../../contract/failure.ts";
import type {
  TemplateDocument,
  TemplateProvenance,
} from "../../generated/types.ts";
import {
  validateRelativePath,
  validateTemplateDocument,
  validateTemplateRef,
} from "../../generated/validators.ts";
import {
  type ConfigEnvironment,
  planBytes,
  type WriteResult,
  writable,
} from "./config.ts";
import {
  checkDocument,
  fillSources,
  type BlockLookup,
  type Change,
} from "./document.ts";
import { MAX_TEMPLATE_FILE_BYTES, readProjectFile } from "./files.ts";
import { atomicSource, METADATA_KEYS } from "./layers.ts";
import {
  clone,
  digestBytes,
  digestValue,
  formatPointer,
  getIn,
  hasIn,
  isObject,
  type JsonObject,
  leaves,
  parsePointer,
  removeIn,
  setIn,
} from "./pointer.ts";
import type { Enforcer } from "./laws.ts";
import { absoluteUses, expandShortForm } from "./short.ts";
import { CONFIG_FILE, commit, readProject, revisionConflict } from "./store.ts";

/** Templates the installation can see: shipped ones, the user's own and community packages. */
export interface TemplateSource {
  list(): readonly TemplateDocument[];
  get(id: string): TemplateDocument | undefined;
}

export interface TemplateEnvironment extends ConfigEnvironment {
  readonly templates: TemplateSource;
  readonly commandsFor?: (declaredOp: string) => readonly string[];
  /** What the enabled, loadable blocks say they enforce, read afresh when laws are checked. */
  readonly enforcers?: () => readonly Enforcer[];
}

export interface TemplateSummary {
  readonly id: string;
  readonly version: string;
  readonly summary: string;
  /** The exact version imported into this project, or null. */
  readonly imported: string | null;
}

type TemplateWriteResult = Omit<WriteResult, "changes"> & Partial<WriteResult>;
export interface ImportResult extends TemplateWriteResult {
  readonly next: readonly string[];
  readonly template: string;
  readonly added: readonly string[];
  /** Keys the project already set to the same value; left as they were and not recorded. */
  readonly shared: readonly string[];
}

export interface KeptKey {
  readonly pointer: string;
  readonly reason: string;
}

export interface RemoveResult extends TemplateWriteResult {
  readonly next: readonly string[];
  readonly template: string;
  readonly removed: readonly string[];
  /** Keys the template wrote that stay: edited since import, or still needed by their instance. */
  readonly kept: readonly KeptKey[];
}

export interface UpgradeResult extends TemplateWriteResult {
  readonly next: readonly string[];
  readonly template: string;
  readonly previousTemplate: string;
  readonly dryRun: boolean;
  readonly added: readonly string[];
  readonly updated: readonly string[];
  readonly removed: readonly string[];
  readonly shared: readonly string[];
  readonly kept: readonly KeptKey[];
}

export interface TemplateApi {
  list(): { readonly templates: readonly TemplateSummary[] };
  show(input: { readonly template: string }): {
    readonly template: TemplateDocument | null;
    readonly imported: TemplateProvenance | null;
    readonly owned: readonly {
      readonly pointer: string;
      readonly edited: boolean;
    }[];
  };
  /** Without expectRevision the edit expects no config file yet: a first import. */
  importTemplate(input: {
    readonly template: string;
    readonly verbose?: boolean;
    readonly expectRevision?: string;
  }): ImportResult;
  remove(input: {
    readonly template: string;
    readonly verbose?: boolean;
    readonly expectRevision?: string;
  }): RemoveResult;
  upgrade(input: {
    readonly template: string;
    readonly verbose?: boolean;
    readonly dryRun?: boolean;
    readonly expectRevision?: string;
  }): UpgradeResult;
}

const TEMPLATE_FILE = /\.(?:json|ya?ml)$/;
const isTemplateFile = (reference: string) =>
  TEMPLATE_FILE.test(reference) && !validateTemplateRef(reference).ok;

function refuse(message: string, repair?: string): ForgeFailure {
  return new ForgeFailure({
    code: "INPUT_INVALID",
    message,
    retry: "never",
    ...(repair === undefined ? {} : { repair }),
  });
}

function idOf(ref: string): string {
  const at = ref.lastIndexOf("@");
  return at === -1 ? ref : ref.slice(0, at);
}

function refOf(template: TemplateDocument): string {
  return `${template.id}@${template.version}`;
}

function provenance(document: JsonObject | undefined): TemplateProvenance[] {
  return Array.isArray(document?.templates)
    ? (document.templates as TemplateProvenance[])
    : [];
}

function owners(document: JsonObject): JsonObject {
  if (!Object.hasOwn(document, "owners")) document.owners = {};
  if (!isObject(document.owners)) {
    throw new ForgeFailure({
      code: "INPUT_INVALID",
      message: "the planned config has invalid /owners; expected an object",
      pointer: "/owners",
      retry: "never",
    });
  }
  return document.owners;
}

/** Owner records of template `id`: pointer → digest of the value it wrote. */
function ownedBy(
  document: JsonObject | undefined,
  id: string,
): [string, string][] {
  const all = isObject(document?.owners) ? document.owners : {};
  return Object.entries(all).flatMap(([pointer, owner]) =>
    isObject(owner) &&
    typeof owner.from === "string" &&
    typeof owner.baseline === "string" &&
    idOf(owner.from) === id
      ? [[pointer, owner.baseline] as [string, string]]
      : [],
  );
}

/** Template payloads contain only config values; Forge alone writes provenance. */
function templateLeaves(template: TemplateDocument): Map<string, unknown> {
  return new Map(
    leaves(template.config, atomicSource)
      .filter((l) => !METADATA_KEYS.includes(l.segments[0] ?? ""))
      .map((l) => [formatPointer(l.segments), l.value]),
  );
}

/** True when the project sets a value at the key or at an ancestor that is not an object. */
function occupied(document: JsonObject, segments: readonly string[]): boolean {
  for (let depth = 1; depth < segments.length; depth += 1) {
    const ancestor = segments.slice(0, depth);
    if (hasIn(document, ancestor) && !isObject(getIn(document, ancestor)))
      return true;
  }
  return hasIn(document, segments);
}

export function expandTemplate(value: unknown, lookup: BlockLookup): unknown {
  if (isObject(value) && isObject(value.config))
    fillSources(expandShortForm(value.config), lookup);
  return value;
}

export function createTemplates(env: TemplateEnvironment): TemplateApi {
  const validated = (document: JsonObject): JsonObject => {
    const metadata: JsonObject = {
      schemaVersion: "forge.config/1",
      blocks: {},
    };
    for (const key of ["templates", "owners"])
      if (Object.hasOwn(document, key)) metadata[key] = document[key];
    checkDocument(metadata);
    return document;
  };

  const load = (reference: string): TemplateDocument => {
    if (isTemplateFile(reference)) {
      const path = reference.replace(/^\.\//, "");
      if (!validateRelativePath(path).ok) {
        throw refuse(`${reference} is not a project-relative path`);
      }
      const bytes = readProjectFile(env.files, path, MAX_TEMPLATE_FILE_BYTES);
      if (bytes === undefined) throw refuse(`no template file at ${path}`);
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw refuse(`${path} is not valid UTF-8`);
      }
      const decoded = env.codec.decode(
        text,
        env.limits ?? DEFAULT_PARSE_LIMITS,
      );
      if (!decoded.ok)
        throw new ForgeFailure({
          ...decoded.error,
          message: `${path}: ${decoded.error.message}`,
        });
      const expanded = expandTemplate(decoded.value, env);
      const config = isObject(expanded) ? expanded.config : undefined;
      const use = isObject(config) ? absoluteUses(config)[0] : undefined;
      if (use !== undefined)
        throw refuse(
          `${path} is not a forge.template/1 document: /config${use.pointer} ${use.message}`,
        );
      const checked = validateTemplateDocument(expanded);
      if (!checked.ok) {
        const [first] = checked.problems;
        throw refuse(
          `${path} is not a forge.template/1 document: ${first?.pointer || "/"} ${first?.message ?? ""}`,
        );
      }
      return checked.value;
    }
    const id = idOf(reference);
    const version = reference.includes("@")
      ? reference.slice(id.length + 1)
      : undefined;
    const found = env.templates.get(id);
    if (found === undefined) {
      throw refuse(
        `no installed template is named ${id}`,
        `installed: ${env.templates.list().map(refOf).join(", ") || "none"}; a template file path (.json or .yaml) also works`,
      );
    }
    if (version !== undefined && found.version !== version) {
      throw refuse(`${id} is installed at ${found.version}, not ${version}`);
    }
    return found;
  };

  const importedRef = (
    document: JsonObject | undefined,
    id: string,
  ): string | undefined =>
    provenance(document).find((p) => idOf(p.template) === id)?.template;

  /**
   * The import a reference addresses. A bare id means whatever is imported; an exact ref
   * (id@version) must match the imported ref, so a stale ref cannot act on a newer import.
   */
  const requireImported = (
    document: JsonObject | undefined,
    reference: string,
  ): string => {
    const id = idOf(reference);
    const ref = importedRef(document, id);
    if (ref === undefined) {
      throw refuse(
        `${id} is not imported into ${CONFIG_FILE}`,
        "see imported templates with template list",
      );
    }
    if (reference !== id && reference !== ref) {
      throw refuse(
        `${id} is imported at ${ref}, not ${reference}`,
        `address it as ${ref}, or by ${id} alone`,
      );
    }
    return ref;
  };

  const editWith = <T>(
    op: string,
    expectRevision: string | undefined,
    change: (document: JsonObject) => T,
    verbose = false,
    reference = "",
    dryRun = false,
  ): TemplateWriteResult & { readonly detail: T } => {
    let detail: T | undefined;
    let changes: Change[] = [];
    const run = (current: ReturnType<typeof readProject>) => {
      const document = validated(writable(current));
      detail = change(document);
      if (
        isObject(document.owners) &&
        Object.keys(document.owners).length === 0
      )
        delete document.owners;
      const repair = (pointer: string): string => {
        const source = /^\/blocks\/[^/]+\/source$/.test(pointer);
        const example = renderExample(
          "config.apply",
          {
            title: "Set a missing value",
            summary: "Supply the required configuration value.",
            examples: [
              {
                input: {
                  patch: [
                    {
                      op: "set",
                      path: pointer,
                      value:
                        templateExample(pointer) ??
                        (source
                          ? { builtin: "<publisher>/<name>" }
                          : "<required value>"),
                    },
                  ],
                  expectRevision: current.revision,
                },
              },
            ],
          },
          {},
        );
        const sourceForms = source
          ? '\nOther source forms: {"path": "<dir>"} or {"package": "<name>"}.'
          : "";
        const retry = /^[a-z0-9_./@+-]+$/iu.test(reference)
          ? reference.startsWith("-")
            ? `./${reference}`
            : reference
          : "<template>";
        return `Example (replace the value with your project's setting):\n    ${example}\nThen retry template import with the new revision returned by config apply:\n    forge template import ${retry} --expect-revision <revision>${sourceForms}`;
      };
      const planned = planBytes(
        env,
        current,
        document,
        op === "template.import" ? repair : undefined,
      );
      changes = planned.changes;
      return { bytes: planned.bytes };
    };
    const committed = dryRun
      ? (() => {
          const current = readProject(env);
          if (expectRevision === undefined && current.bytes !== undefined)
            throw new ForgeFailure({
              code: "REVISION_CONFLICT",
              message: `${CONFIG_FILE} already exists, so this edit needs expectRevision`,
              retry: "reconcile_first",
              observed: current.revision,
              reconcileWith: "config.show",
              repair:
                "read the revision with config show and pass it as expectRevision",
            });
          if (
            expectRevision !== undefined &&
            current.revision !== expectRevision
          )
            throw revisionConflict(expectRevision, current.revision);
          const { bytes } = run(current);
          const to = digestBytes(bytes ?? new Uint8Array());
          return {
            from: current.revision,
            to,
            changed: to !== current.revision,
            fileRemoved: bytes === null && current.bytes !== undefined,
          };
        })()
      : commit(env, op, expectRevision, run);
    return {
      file: CONFIG_FILE,
      previousRevision: committed.from,
      revision: committed.to,
      ...(verbose ? { changes: committed.changed ? changes : [] } : {}),
      fileRemoved: committed.fileRemoved,
      detail: detail as T,
    };
  };

  return {
    list() {
      const document = validated(readProject(env).document ?? {});
      const installed = env.templates.list().map((t) => ({
        id: t.id,
        version: t.version,
        summary: t.summary,
        imported: importedRef(document, t.id) ?? null,
      }));
      const missing = provenance(document)
        .filter((p) => !installed.some((t) => t.id === idOf(p.template)))
        .map((p) => ({
          id: idOf(p.template),
          version: p.template.slice(idOf(p.template).length + 1),
          summary: "imported into this project; not installed here",
          imported: p.template,
        }));
      return { templates: [...installed, ...missing] };
    },

    show(input) {
      const document = validated(writable(readProject(env)));
      const template =
        TEMPLATE_FILE.test(input.template) || input.template.includes("@")
          ? load(input.template)
          : (env.templates.get(idOf(input.template)) ?? null);
      const id = template?.id ?? idOf(input.template);
      return {
        template,
        imported:
          provenance(document).find((p) => idOf(p.template) === id) ?? null,
        owned: ownedBy(document, id).map(([pointer, baseline]) => {
          const segments = parsePointer(pointer) ?? [];
          return {
            pointer,
            edited:
              !hasIn(document, segments) ||
              digestValue(getIn(document, segments)) !== baseline,
          };
        }),
      };
    },

    importTemplate(input) {
      const template = load(input.template);
      const ref = refOf(template);

      const { detail, ...written } = editWith(
        "template.import",
        input.expectRevision,
        (document) => {
          const already = importedRef(document, template.id);
          if (already !== undefined) {
            throw new ForgeFailure({
              code: "INPUT_CONFLICT",
              message: `${already} is already imported`,
              retry: "never",
              repair: `remove it with template remove ${template.id}, then import again`,
            });
          }
          const added: string[] = [];
          const shared: string[] = [];
          const conflicts: string[] = [];
          for (const [pointer, value] of templateLeaves(template)) {
            const segments = parsePointer(pointer) ?? [];
            if (!occupied(document, segments)) added.push(pointer);
            else if (jsonEqual(getIn(document, segments), value))
              shared.push(pointer);
            else conflicts.push(pointer);
          }
          if (conflicts.length > 0) {
            throw new ForgeFailure({
              code: "INPUT_CONFLICT",
              message: `${ref} sets keys ${CONFIG_FILE} already sets to a different value: ${conflicts.sort().join(", ")}`,
              retry: "never",
              repair:
                "remove or change those keys with config apply, then import again",
            });
          }
          const values = templateLeaves(template);
          const records = owners(document);
          for (const pointer of added) {
            const value = values.get(pointer);
            setIn(document, parsePointer(pointer) ?? [], clone(value));
            records[pointer] = { from: ref, baseline: digestValue(value) };
          }
          document.templates = [
            ...provenance(document),
            {
              template: ref,
              digest: digestValue(template),
              ...(isTemplateFile(input.template)
                ? { source: input.template.replace(/^\.\//, "") }
                : {}),
              importedAt: new Date(env.clock.now()).toISOString(),
            },
          ];
          return { added: added.sort(), shared: shared.sort() };
        },
        input.verbose,
        input.template,
      );
      const next = ["forge skills sync"];
      for (const hint of discoveryHints) {
        if (!hint.template) continue;
        const source = template.config.blocks?.[hint.template.instance]?.source;
        if (source && "builtin" in source && source.builtin === hint.id)
          next.push(...(env.commandsFor?.(hint.template.next) ?? []));
      }
      return { ...written, template: ref, ...detail, next };
    },

    remove(input) {
      const requestedId = idOf(input.template);
      let ref = requestedId;
      const { detail, ...written } = editWith(
        "template.remove",
        input.expectRevision,
        (document) => {
          // An imported id needs no catalog read; only an import alias resolves through it.
          const id = provenance(document).some(
            (p) => idOf(p.template) === requestedId,
          )
            ? requestedId
            : (env.templates.get(requestedId)?.id ?? requestedId);
          ref = requireImported(
            document,
            id + input.template.slice(requestedId.length),
          );
          const removed: string[] = [];
          const kept: KeptKey[] = [];
          const sources: string[] = [];
          const records = owners(document);
          for (const [pointer, baseline] of ownedBy(document, id)) {
            delete records[pointer];
            const segments = parsePointer(pointer) ?? [];
            if (!hasIn(document, segments)) continue;
            if (digestValue(getIn(document, segments)) !== baseline)
              kept.push({ pointer, reason: "edited since import" });
            else if (atomicSource(segments)) sources.push(pointer);
            else {
              removeIn(document, segments);
              removed.push(pointer);
            }
          }
          // an instance cannot lose its source while other keys of it stay
          for (const pointer of sources) {
            const segments = parsePointer(pointer) ?? [];
            const instance = getIn(document, segments.slice(0, 2));
            if (isObject(instance) && Object.keys(instance).length > 1)
              kept.push({
                pointer,
                reason: "other keys of this instance stay, so its source stays",
              });
            else {
              removeIn(document, segments);
              removed.push(pointer);
            }
          }
          const rest = provenance(document).filter(
            (p) => idOf(p.template) !== id,
          );
          if (rest.length === 0) delete document.templates;
          else document.templates = rest;
          return {
            next: ["forge skills sync"],
            removed: removed.sort(),
            kept: kept.sort((a, b) => a.pointer.localeCompare(b.pointer)),
          };
        },
        input.verbose,
      );
      return { ...written, template: ref, ...detail };
    },

    upgrade(input) {
      const template = load(input.template);
      const ref = refOf(template);
      const source = isTemplateFile(input.template)
        ? input.template.replace(/^\.\//, "")
        : undefined;
      const dryRun = input.dryRun === true;
      const { detail, ...written } = editWith(
        "template.upgrade",
        input.expectRevision,
        (document) => {
          const current = provenance(document).find(
            (p) => idOf(p.template) === template.id,
          );
          if (current === undefined)
            throw refuse(
              `${template.id} is not imported into ${CONFIG_FILE}`,
              "see imported templates with template list",
            );
          const owned = new Map(ownedBy(document, template.id));
          const next = templateLeaves(template);
          const records = owners(document);
          const added: string[] = [];
          const updated: string[] = [];
          const removed: string[] = [];
          const shared: string[] = [];
          const conflicts: string[] = [];
          const kept: KeptKey[] = [];
          const sources: string[] = [];
          const drop = (pointer: string, seg: readonly string[]) => {
            delete records[pointer];
            removeIn(document, seg);
            removed.push(pointer);
          };
          const keep = (pointer: string, reason = "edited since import") =>
            kept.push({ pointer, reason });
          for (const [pointer, baseline] of owned) {
            const seg = parsePointer(pointer) ?? [];
            const present = hasIn(document, seg);
            const unedited =
              present && digestValue(getIn(document, seg)) === baseline;
            if (!next.has(pointer) && !present) delete records[pointer];
            else if (!unedited) keep(pointer);
            else if (!next.has(pointer))
              if (atomicSource(seg)) sources.push(pointer);
              else drop(pointer, seg);
            else {
              const value = next.get(pointer);
              if (!jsonEqual(getIn(document, seg), value)) {
                setIn(document, seg, clone(value));
                updated.push(pointer);
              }
              records[pointer] = { from: ref, baseline: digestValue(value) };
            }
          }
          for (const [pointer, value] of next) {
            if (owned.has(pointer)) continue;
            const seg = parsePointer(pointer) ?? [];
            if (!occupied(document, seg)) added.push(pointer);
            else if (jsonEqual(getIn(document, seg), value))
              shared.push(pointer);
            else conflicts.push(pointer);
          }
          if (conflicts.length > 0)
            throw new ForgeFailure({
              code: "INPUT_CONFLICT",
              message: `${ref} sets keys ${CONFIG_FILE} already sets to a different value: ${conflicts.sort().join(", ")}`,
              retry: "never",
              repair:
                "remove or change those keys with config apply, then upgrade again",
            });
          for (const pointer of added) {
            const value = next.get(pointer);
            setIn(document, parsePointer(pointer) ?? [], clone(value));
            records[pointer] = { from: ref, baseline: digestValue(value) };
          }
          for (const pointer of sources) {
            const seg = parsePointer(pointer) ?? [];
            const instance = getIn(document, seg.slice(0, 2));
            if (isObject(instance) && Object.keys(instance).length > 1)
              keep(
                pointer,
                "other keys of this instance stay, so its source stays",
              );
            else drop(pointer, seg);
          }
          const digest = digestValue(template);
          if (
            current.template !== ref ||
            current.digest !== digest ||
            current.source !== source ||
            added.length + updated.length + removed.length > 0
          ) {
            const entry: TemplateProvenance = {
              template: ref,
              digest,
              ...(source === undefined ? {} : { source }),
              importedAt: new Date(env.clock.now()).toISOString(),
            };
            document.templates = provenance(document).map((p) =>
              idOf(p.template) === template.id ? entry : p,
            );
          }
          return {
            next: ["forge skills sync"],
            previousTemplate: current.template,
            added: added.sort(),
            updated: updated.sort(),
            removed: removed.sort(),
            shared: shared.sort(),
            kept: kept.sort((a, b) => a.pointer.localeCompare(b.pointer)),
          };
        },
        input.verbose,
        "",
        dryRun,
      );
      return { ...written, dryRun, template: ref, ...detail };
    },
  };
}

function templateExample(pointer: string) {
  for (const { template } of discoveryHints) {
    if (!template) continue;
    for (const [key, value] of Object.entries(template.examples))
      if (pointer === `/blocks/${template.instance}/config/${key}`)
        return value;
  }
  return undefined;
}
