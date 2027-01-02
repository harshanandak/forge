const ROWS = "artifact:";
const MAX_BYTES = 16 * 1024 * 1024;
const UNCHECKED = "Not plain text, so it was not checked for secrets.";
const PERSONAL = "It contains an email address or phone number.";
const HELD = "This device already holds this content, so nothing was fetched.";
const BAD_PART =
  /^$|[<>:"|?*\\\p{Cc}]|[. ]$|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)|^\.(?:git|forge)$/iu;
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
const badName = refusal(
  "INPUT_INVALID",
  "Use the device and the name as the other device printed them; the name is a path inside the project",
);
const instead = (code, refuse) => (error) =>
  codeOf(error) === code ? refuse() : Promise.reject(error);
const local = (path) => path.replace(/^(?:\.\/)+/, "");
const printable = (name) =>
  encodeURIComponent(name.toWellFormed())
    .replaceAll("%2F", "/")
    .replace(/^-|[!'()*~]/g, (found) => `%${found.charCodeAt(0).toString(16)}`)
    .replaceAll("%", "+");
const typed = (text) => {
  try {
    return decodeURIComponent(text.replaceAll("%", "%25").replaceAll("+", "%"));
  } catch {
    return badName();
  }
};
const projectPath = (text) => {
  const path = local(typed(text));
  const bad =
    path.length > 4096 || path.split("/").some((p) => BAD_PART.test(p));
  return bad ? badName() : path;
};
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

async function discard({ state, store }, row, forget = true, twin) {
  const { value } = row;
  if (value.state !== "gc-pending") {
    const index = state.get(`digest:${value.digest}`);
    [row] = state.putManyRemoving(
      [{ ...unchanged(row), value: { ...value, state: "gc-pending" } }],
      index?.value.id === value.id ? [unchanged(index)] : [],
      { readSet: twin ? [unchanged(twin)] : [] },
    );
  }
  await store.delete(value.key);
  if (forget)
    await leaveForLater(() => state.putManyRemoving([], [unchanged(row)]));
}

async function sweep(services) {
  for (const row of services.state.list(ROWS)) {
    const { state, expiresAt } = row.value;
    const stopped = !(expiresAt > Date.now());
    if ((stopped && state === "pending") || state === "gc-pending")
      await leaveForLater(() => discard(services, row, stopped));
  }
}

async function held({ state, store }, digest) {
  const index = state.get(`digest:${digest}`);
  const twin = index && state.get(ROWS + index.value.id);
  const kept = isVerified(twin) && (await store.stat(twin.value.key));
  return { index, twin: kept ? twin : undefined };
}

async function settle(services, pending, { digest, size }) {
  const { state } = services;
  const { index, twin } = await held(services, digest);
  if (twin) {
    await discard(services, pending, true, twin);
    return { artifact: shown(twin), created: false };
  }
  const { expiresAt: _expiresAt, ...rest } = pending.value;
  const value = { ...rest, digest, size, state: "verified" };
  const revisionOfIndex = index?.revision ?? 0;
  const [row] = state.putMany([
    { ...unchanged(pending), value },
    {
      key: `digest:${digest}`,
      value: { id: rest.id },
      expectRevision: revisionOfIndex,
    },
  ]);
  return { artifact: shown(row), created: true };
}

async function keep({ input, services, deadline }, name, key, bring) {
  const { state, crypto } = services;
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
  const clear = () => {
    const left = state.get(ROWS + id);
    return left ? discard(services, left) : services.store.delete(key);
  };
  try {
    const pending = state.put(ROWS + id, row, { expectRevision: 0 });
    const stored = await bring();
    const finish = () => settle(services, pending, stored);
    const result = (await leaveForLater(finish)) ?? (await finish());
    const { scanned, personalData } = stored;
    const notice = scanned ? personalData && PERSONAL : UNCHECKED;
    return { ...result, scanned, personalData, ...(notice && { notice }) };
  } catch (error) {
    await Promise.try(clear).catch(() => undefined);
    throw error;
  }
}

async function put(call) {
  const { store, crypto } = call.services;
  const name = local(call.input.path);
  const key = crypto.randomUUID();
  await store.stat(key);
  await sweep(call.services);
  return await keep(call, name, key, () =>
    store
      .putFile(key, name, { maxBytes: MAX_BYTES })
      .catch(instead("LIMIT_EXCEEDED", tooLarge)),
  );
}

async function fetch(call) {
  const { input, services } = call;
  const name = projectPath(input.name);
  const device = typed(input.device);
  await sweep(services);
  const { twin } = await held(services, input.digest);
  if (twin) return { artifact: shown(twin), created: false, notice: HELD };
  const limits = { maxBytes: MAX_BYTES };
  const stored = await services.store.fetch(input.digest, device, limits);
  return await keep(call, name, stored.key, () => stored);
}

async function offer({ input, services: { state, store } }) {
  const { value } = verified(state, input.id);
  const { devices } = await store.offer(value.key, value.digest, input.to);
  const { classification: label } = value;
  const words = ["npx forge artifact fetch", value.digest];
  words.push(printable(input.from), printable(String(value.name || value.id)));
  if (label === "public" || label === "team")
    words.push("--classification", label);
  return { id: value.id, devices, command: words.join(" ") };
}

async function offers({ services: { state, store } }) {
  const rows = state.list(ROWS);
  const offered = (await store.offers()).map(({ key, ...offer }) => {
    const { id, name } = rows.find((row) => row.value.key === key)?.value ?? {};
    return {
      id: String(id ?? ""),
      name: escapeName(String(name ?? "")),
      ...offer,
    };
  });
  return { offers: offered };
}

module.exports = {
  "artifact.offer": offer,
  "artifact.offers": offers,
  "artifact.fetch": fetch,
  "artifact.withdraw": async ({ input, services: { state, store } }) => {
    const digest = state.get(ROWS + input.id)?.value.digest ?? notFound();
    const withdrawn = await store.withdraw(digest, input.device);
    return { id: input.id, withdrawn };
  },
  "artifact.put": put,
  "artifact.list": ({ input, services }) => {
    const rows = services.state.list(ROWS).filter(isVerified).map(shown);
    rows.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    return { artifacts: rows.slice(0, input.limit ?? 100), total: rows.length };
  },
  "artifact.view": async ({ input, services: { state, store } }) => {
    const { value } = verified(state, input.id);
    if (value.id !== input.id) return notFound();
    if (value.mediaType !== "text/html")
      return refusal("INPUT_INVALID", "Only HTML artifacts can be viewed")();
    if (value.size > 262144)
      return refusal(
        "LIMIT_EXCEEDED",
        `HTML is ${value.size} bytes. The limit is 262144 bytes. Use forge artifact get ${input.id} <output>.`,
      )();
    return store.viewHtml(
      input.id,
      value.key,
      value.digest,
      value.personalData === true,
    );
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
