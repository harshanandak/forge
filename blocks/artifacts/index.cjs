const ROWS = "artifact:";
const MAX_BYTES = 16 * 1024 * 1024;
const UNCHECKED = "Not plain text, so it was not checked for secrets.";
const PERSONAL = "It contains an email address or phone number.";
const RETRYABLE = ["REVISION_CONFLICT", "UNAVAILABLE"];
const MEDIA_TYPES = {
  html: "text/html",
  jpg: "image/jpeg",
  json: "application/json",
  pdf: "application/pdf",
  png: "image/png",
  txt: "text/plain",
  zip: "application/zip",
};

const codeOf = (error) => error?.error?.code;
const refusal = (code, message) => () => globalThis.fail(code, message);
const notFound = refusal("NOT_FOUND", "No such artifact in this project");
const tooLarge = refusal("LIMIT_EXCEEDED", "An artifact can be at most 16 MiB");
const instead = (code, refuse) => (error) =>
  codeOf(error) === code ? refuse() : Promise.reject(error);
const local = (path) => path.replace(/^(?:\.\/)+/, "");
const unchanged = ({ key, revision }) => ({ key, expectRevision: revision });
const mediaType = (name = "") =>
  MEDIA_TYPES[name.split(".").at(-1).toLowerCase()] ??
  "application/octet-stream";
const escapeName = (name) =>
  name.replace(
    /[\p{C}\p{Zl}\p{Zp}\\<>]/gu,
    (found) => `\\u{${found.codePointAt(0).toString(16)}}`,
  );

const shown = ({ value }) => ({
  id: value.id,
  name: escapeName(String(value.name ?? "")),
  mediaType: String(value.mediaType ?? mediaType()),
  size: value.size,
  digest: value.digest,
  classification: String(value.classification ?? "internal"),
  createdAt: String(value.createdAt ?? ""),
  engine: String(value.engine ?? "device"),
});
const isVerified = ({ value } = {}) =>
  value?.state === "verified" &&
  Number.isSafeInteger(value.size) &&
  [value.id, value.key, value.digest].every((part) => typeof part === "string");
const verified = (state, id) =>
  [state.get(ROWS + id)].find(isVerified) ?? notFound();

const leaveForLater = (run) =>
  Promise.try(run).catch((error) => {
    if (!RETRYABLE.includes(codeOf(error))) throw error;
  });

async function discard({ state, store }, row, forget = true) {
  const { value } = row;
  if (value.state !== "gc-pending") {
    const index = state.get(`digest:${value.digest}`);
    [row] = state.putManyRemoving(
      [{ ...unchanged(row), value: { ...value, state: "gc-pending" } }],
      index?.value.id === value.id ? [unchanged(index)] : [],
    );
  }
  await store.delete(value.key);
  if (forget)
    await leaveForLater(() => state.putManyRemoving([], [unchanged(row)]));
}

async function sweep(services, path) {
  for (const row of services.state.list(ROWS)) {
    const { state, name, expiresAt } = row.value;
    const stopped = !(expiresAt > Date.now());
    const left = state === "pending" && (stopped || name === path);
    if (left || state === "gc-pending")
      await leaveForLater(() => discard(services, row, stopped));
  }
}

async function settle(services, pending, { digest, size }) {
  const { state, store } = services;
  const indexKey = `digest:${digest}`;
  const index = state.get(indexKey);
  const twin = index && state.get(ROWS + index.value.id);
  if (isVerified(twin) && (await store.stat(twin.value.key))) {
    await discard(services, pending);
    return { artifact: shown(twin), created: false };
  }
  const { expiresAt: _expiresAt, ...rest } = pending.value;
  const value = { ...rest, digest, size, state: "verified" };
  const revisionOfIndex = index?.revision ?? 0;
  const [row] = state.putMany([
    { ...unchanged(pending), value },
    { key: indexKey, value: { id: rest.id }, expectRevision: revisionOfIndex },
  ]);
  return { artifact: shown(row), created: true };
}

async function put({ input, services, deadline }) {
  const { state, store, crypto } = services;
  const name = local(input.path);
  const key = crypto.randomUUID();
  await store.stat(key);
  await sweep(services, name);
  const id = `art-${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const row = {
    id,
    key,
    name,
    mediaType: mediaType(name),
    state: "pending",
    classification: input.classification ?? "internal",
    createdAt: new Date().toISOString(),
    expiresAt: deadline,
  };
  const pending = state.put(ROWS + id, row, { expectRevision: 0 });
  try {
    const stored = await store
      .putFile(key, name, { maxBytes: MAX_BYTES })
      .catch(instead("LIMIT_EXCEEDED", tooLarge));
    const finish = () => settle(services, pending, stored);
    const result = (await leaveForLater(finish)) ?? (await finish());
    const { scanned, personalData } = stored;
    const notice = scanned ? personalData && PERSONAL : UNCHECKED;
    return { ...result, scanned, personalData, ...(notice && { notice }) };
  } catch (error) {
    const left = state.get(pending.key);
    if (left) await discard(services, left).catch(() => undefined);
    throw error;
  }
}

module.exports = {
  "artifact.put": put,
  "artifact.list": ({ input, services }) => {
    const rows = services.state.list(ROWS).filter(isVerified).map(shown);
    rows.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    return { artifacts: rows.slice(0, input.limit ?? 100), total: rows.length };
  },
  "artifact.get": async ({ input, services: { state, store } }) => {
    const row = verified(state, input.id);
    const path = local(input.output);
    const limits = { expectedDigest: row.value.digest, maxBytes: MAX_BYTES };
    const copied = store.getFile(row.value.key, path, limits);
    await copied.catch(instead("NOT_FOUND", notFound));
    return { artifact: shown(row), path };
  },
  "artifact.delete": async ({ input, services }) => {
    await sweep(services);
    await discard(services, verified(services.state, input.id));
    return { id: input.id, deleted: true };
  },
};
