import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import {
  type App,
  type Reply,
  type Who,
  command,
  openApp,
  send,
} from "./v3-harness.ts";

type Act =
  | { op: "add" }
  | { op: "propose"; id: string; who: Who }
  | { op: "withdraw"; id: string; who: Who }
  | { op: "bad"; id: string }
  | { op: "show"; id: string }
  | { op: "search" }
  | { op: "retry"; of: "memory.add" | "memory.propose-forget" }
  | { op: "restart" };

interface Note {
  id: string;
  kind: string;
  text: string;
  scope?: string;
  tags: string[];
  links: string[];
  proposedForget?: true;
  createdAt: string;
  updatedAt: string;
}

interface Snap {
  notes: Note[];
}

type Out = Reply & { first?: Reply; before?: string; after?: string };

interface ForgetResult {
  status: string;
  id: string;
  note?: Note;
}

const canon = (v: unknown) => JSON.stringify(v);
const bareId = (id: string) => `note-${Number(id.split("note-")[1])}`;

async function listNotes(app: App): Promise<Note[]> {
  const r = await command(app, "a", "cloud.memory-list", {}, {}, false);
  if (r.status !== 200)
    throw new Error(`cloud.memory-list failed ${canon(r.body)}`);
  return (r.body.result as { notes: Note[] }).notes;
}

async function run(app: App, a: Act): Promise<Out> {
  switch (a.op) {
    case "add":
      return command(app, "a", "memory.add", {
        text: `alpha ${app.seq}`,
        scope: "forge",
        tags: ["memory"],
      });
    case "propose":
      return command(app, a.who, "memory.propose-forget", { id: a.id });
    case "withdraw":
      return command(app, a.who, "memory.propose-forget", {
        id: a.id,
        withdraw: true,
      });
    case "bad":
      return command(app, "a", "memory.propose-forget", {
        id: a.id,
        expectRevision: 1,
      });
    case "show":
      return command(app, "a", "memory.show", { id: a.id });
    case "search":
      return command(app, "a", "memory.search", { query: "alpha" });
    case "retry": {
      const sent = app.last[a.of];
      const first = app.lastReply[a.of];
      if (!sent || !first) return { status: 204, body: { ok: true } };
      return { ...(await send(app, sent)), first };
    }
    case "restart": {
      const before = canon(await listNotes(app));
      app.restart();
      const after = canon(await listNotes(app));
      return { status: 200, body: { ok: true }, before, after };
    }
  }
}

const notesHost = host<App, Act, Out, Snap>({
  clock: "virtual",
  open: openApp,
  act: run,
  async round(app, actions) {
    const now = actions.filter((a) => a.op !== "restart");
    const later = actions.filter((a) => a.op === "restart");
    const first = await Promise.all(now.map((a) => run(app, a)));
    const rest: Out[] = [];
    for (const a of later) rest.push(await run(app, a));
    const replies: Out[] = [];
    let i = 0;
    let j = 0;
    for (const a of actions)
      replies.push(a.op === "restart" ? rest[j++]! : first[i++]!);
    return replies;
  },
  async observe(app) {
    return { notes: await listNotes(app) };
  },
});

interface State {
  created: Record<string, { text: string; createdAt: string }>;
  mark: Record<string, boolean>;
  markAtStart: Record<number, Record<string, boolean>>;
  ops: Record<number, string[]>;
  forgetReplies: Record<number, { id: string; status: string }[]>;
}

export default test<Act, State, { notes: typeof notesHost }>({
  id: "v3-propose-forget",
  maxSteps: 12,
  concurrency: 2,
  hosts: { notes: notesHost },
  state: () => ({
    created: {},
    mark: {},
    markAtStart: {},
    ops: {},
    forgetReplies: {},
  }),
  choices(w): Choice<Act>[] {
    const notes = w.snapshots.notes?.notes ?? [];
    const out: Choice<Act>[] = [
      choice<Act>({ op: "add" }, 3),
      choice<Act>({ op: "search" }),
      choice<Act>({ op: "restart" }),
      choice<Act>({ op: "retry", of: "memory.add" }),
      choice<Act>({ op: "retry", of: "memory.propose-forget" }),
    ];
    for (let n = 1; n <= notes.length + 1; n++) {
      const id = `note-${n}`;
      for (const who of ["a", "b"] as const) {
        out.push(choice<Act>({ op: "propose", id, who }, 2));
        out.push(choice<Act>({ op: "propose", id: `device/${id}`, who }));
        out.push(choice<Act>({ op: "withdraw", id, who }, 2));
      }
      out.push(choice<Act>({ op: "bad", id }));
      out.push(choice<Act>({ op: "show", id }));
    }
    return out;
  },
  act(w, a) {
    if (w.state.ops[w.step] === undefined)
      w.state.markAtStart[w.step] = { ...w.state.mark };
    (w.state.ops[w.step] ??= []).push(a.op);
    w.hosts.notes.send(a);
  },
  reply(w, sent, raw) {
    const a = sent.action;
    const r = raw as Out;
    assert(r.status < 500, "no-5xx", `${a.op} -> ${r.status} ${canon(r.body)}`);
    if (a.op === "restart")
      expect(r.after, "restart-durable").toEqual(r.before);
    if (a.op === "add" && r.status === 200) {
      const added = r.body.result as {
        id: string;
        text: string;
        createdAt: string;
      };
      assert(/^note-[1-9]\d*$/.test(added.id), "add-id-bare", added.id);
      w.state.created[added.id] = {
        text: added.text,
        createdAt: added.createdAt,
      };
    }
    if (
      a.op === "retry" &&
      r.first &&
      r.first.status === 200 &&
      r.status === 200
    )
      expect(canon(r.body.result), "retry-same-success").toEqual(
        canon(r.first.body.result),
      );
    if ((a.op === "propose" || a.op === "withdraw") && r.status === 200) {
      const res = r.body.result as unknown as ForgetResult;
      assert(
        res.id === bareId(a.id),
        "forget-result-id-bare",
        `${a.id} -> ${res.id}`,
      );
      if (res.note && res.status !== "not_found") {
        (w.state.forgetReplies[w.step] ??= []).push({
          id: res.id,
          status: res.status,
        });
        w.state.mark[res.id] =
          res.status === "proposed" || res.status === "already_proposed";
      }
      if (res.status === "not_found") {
        assert(res.note === undefined, "not-found-has-no-note", canon(res));
      } else if (a.op === "propose") {
        assert(
          res.status === "proposed" || res.status === "already_proposed",
          "propose-status-valid",
          res.status,
        );
        assert(
          res.note?.proposedForget === true,
          "propose-marks-note",
          canon(res.note),
        );
        assert(res.note?.id === res.id, "propose-note-id-matches", canon(res));
        const known = w.state.created[res.id];
        if (known && res.note) {
          assert(
            res.note.text === known.text,
            "propose-preserves-text",
            `${res.note.text} != ${known.text}`,
          );
          assert(
            res.note.createdAt === known.createdAt,
            "propose-preserves-created-at",
            canon(res.note),
          );
        }
      } else {
        assert(
          res.status === "withdrawn" || res.status === "not_proposed",
          "withdraw-status-valid",
          res.status,
        );
        assert(
          res.note?.proposedForget === undefined,
          "withdraw-unmarks-note",
          canon(res.note),
        );
        const known = w.state.created[res.id];
        if (known && res.note) {
          assert(
            res.note.text === known.text,
            "withdraw-preserves-text",
            `${res.note.text} != ${known.text}`,
          );
          assert(
            res.note.createdAt === known.createdAt,
            "withdraw-preserves-created-at",
            canon(res.note),
          );
        }
      }
    }
    if (a.op === "bad") {
      assert(
        r.status === 400,
        "stale-revision-input-refused",
        `${r.status} ${canon(r.body)}`,
      );
      assert(
        r.body.error?.code === "INPUT_INVALID",
        "stale-revision-refusal-code",
        canon(r.body),
      );
    }
    if (a.op === "show" && r.status === 200) {
      const shown = r.body.result as unknown as Note;
      const known = w.state.created[shown.id];
      if (known) {
        assert(
          shown.text === known.text,
          "show-preserves-text",
          `${shown.text} != ${known.text}`,
        );
        assert(
          shown.proposedForget === undefined || shown.proposedForget === true,
          "show-mark-absent-or-true",
          canon(shown),
        );
      }
    }
    if (a.op === "search" && r.status === 200) {
      const hits = (r.body.result as { hits: Note[] }).hits;
      const ids = hits.map((h) => h.id);
      assert(
        new Set(ids).size === ids.length,
        "search-no-duplicates",
        ids.join(","),
      );
      for (const hit of hits) {
        assert(
          hit.text.startsWith("alpha "),
          "search-hit-is-created-note",
          canon(hit),
        );
        assert(
          hit.proposedForget === undefined || hit.proposedForget === true,
          "search-mark-absent-or-true",
          canon(hit),
        );
      }
    }
  },
  check(w) {
    const notes = w.snapshots.notes.notes;
    const ids = notes.map((n) => n.id);
    assert(
      new Set(ids).size === ids.length,
      "list-no-duplicates",
      ids.join(","),
    );
    expect(ids.length, "list-shows-created-count").toEqual(
      Object.keys(w.state.created).length,
    );
    for (const note of notes) {
      const known = w.state.created[note.id];
      assert(known !== undefined, "list-only-created-notes", note.id);
      assert(
        note.text === known.text,
        "list-preserves-text",
        `${note.id} ${note.text} != ${known.text}`,
      );
      assert(
        note.createdAt === known.createdAt,
        "list-preserves-created-at",
        note.id,
      );
      assert(
        note.proposedForget === undefined || note.proposedForget === true,
        "list-mark-absent-or-true",
        note.id,
      );
      assert(note.kind === "note", "list-preserves-kind", note.id);
      assert(note.scope === "forge", "list-preserves-scope", note.id);
      expect(canon(note.tags), "list-preserves-tags").toEqual('["memory"]');
      expect(canon(note.links), "list-preserves-links").toEqual("[]");
    }
    const start = w.state.markAtStart[w.step] ?? {};
    const group = w.state.forgetReplies[w.step] ?? [];
    if (group.length > 0) {
      for (const id of [...new Set(group.map((g) => g.id))]) {
        const entries = group.filter((g) => g.id === id);
        const effective = entries.filter(
          (g) => g.status === "proposed" || g.status === "withdrawn",
        );
        const sameDirection =
          entries.every(
            (g) => g.status === "proposed" || g.status === "already_proposed",
          ) ||
          entries.every(
            (g) => g.status === "withdrawn" || g.status === "not_proposed",
          );
        assert(
          !sameDirection || effective.length <= 1,
          "same-direction-forget-one-transition",
          `${id} ${canon(entries)}`,
        );
        const last = effective.at(-1);
        const expected =
          last === undefined
            ? (start[id] ?? false)
            : last.status === "proposed";
        const note = notes.find((n) => n.id === id);
        if (note)
          assert(
            (note.proposedForget === true) === expected,
            "forget-final-mark-matches-replies",
            `${id} entries ${canon(entries)} start ${start[id] ?? false}`,
          );
      }
    } else if ((w.state.ops[w.step] ?? []).length === 1) {
      for (const note of notes)
        assert(
          (note.proposedForget === true) === (start[note.id] ?? false),
          "non-forget-step-preserves-mark",
          note.id,
        );
    }
  },
});
