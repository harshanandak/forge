import { record } from "../../surface/dispatch.ts";
import { storeFailure } from "./channels.ts";
import { boardError } from "./errors.ts";
import type { BoardRoute } from "./routes.ts";
import type { BoardStore } from "./store.ts";

type StoredActor = {
  readonly id: string;
  readonly handle: string;
  readonly name: string;
  readonly channels: readonly string[];
  readonly person?: string;
};

type ActorView = {
  readonly id: string;
  readonly kind: "person" | "agent";
  readonly handle: string;
  readonly name: string;
  readonly avatar: string | null;
  readonly person?: string;
};

const invalid = boardError(400, "invalid_request", "Invalid actors request.");
const prefix = "board-actor:";

function actorsQuery(
  query: URLSearchParams,
): { readonly ids: readonly string[] } | undefined {
  if ([...query.keys()].some((key) => key !== "id")) return undefined;
  const ids = query.getAll("id");
  if (ids.length > 100 || ids.some((id) => id.length < 1 || id.length > 300))
    return undefined;
  return { ids };
}

function storedActor(value: unknown): StoredActor | undefined {
  const entry = record(value);
  if (!entry) return undefined;
  const { id, handle, name, channels, person } = entry;
  if (
    typeof id !== "string" ||
    id.length < 1 ||
    typeof handle !== "string" ||
    handle.length < 1 ||
    typeof name !== "string" ||
    name.length < 1 ||
    !Array.isArray(channels)
  )
    return undefined;
  const seen: string[] = [];
  for (const channel of channels) {
    if (typeof channel !== "string") return undefined;
    seen.push(channel);
  }
  const personField =
    typeof person === "string" && person.length > 0 ? { person } : {};
  return { id, handle, name, channels: seen, ...personField };
}

function actorKind(id: string): "person" | "agent" {
  if (id.startsWith("forge:person:")) return "person";
  return "agent";
}

export function actorRoutes(store: BoardStore): readonly BoardRoute[] {
  return [
    {
      method: "GET",
      path: /^\/actors$/,
      handle({ query, signal }, caller) {
        const options = actorsQuery(query);
        if (!options) return invalid;
        return store(false, caller.actor, signal, (owner) => {
          const actors = new Map<string, ActorView>();
          for (const row of owner?.list(prefix) ?? []) {
            const stored = storedActor(row.value);
            if (!stored) continue;
            if (
              stored.id !== caller.me.actor &&
              !stored.channels.some((channel) => caller.allows("read", channel))
            )
              continue;
            actors.set(stored.id, {
              id: stored.id,
              kind: actorKind(stored.id),
              handle: stored.handle,
              name: stored.name,
              avatar: null,
              ...(stored.person === undefined ? {} : { person: stored.person }),
            });
          }
          if (!actors.has(caller.me.actor)) {
            const { actor, kind, handle, name, avatar } = caller.me;
            actors.set(actor, { id: actor, kind, handle, name, avatar });
          }
          const wanted =
            options.ids.length > 0 ? new Set(options.ids) : undefined;
          const listed = [...actors.values()].filter(
            (actor) => !wanted || wanted.has(actor.id),
          );
          const order = (actor: ActorView) => `${actor.handle} ${actor.id}`;
          listed.sort((a, b) => (order(a) < order(b) ? -1 : 1));
          return { status: 200, body: { actors: listed, cursor: "0" } };
        }).catch(storeFailure);
      },
    },
  ];
}
