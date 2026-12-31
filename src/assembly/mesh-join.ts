import * as crypto from "node:crypto";
import timers from "node:timers/promises";
import type { Duplex } from "node:stream";
import { meshTranscript } from "../ports/node-mesh.ts";
import { session, type Identity } from "./mesh-session.ts";
import { checkedLimits, openLink } from "./mesh-exchange.ts";
import {
  canonicalJoinPeer,
  joinTranscript,
  makeJoinLine,
  readJoinClaim,
  readJoinLine,
  readJoinReply,
  type JoinPeer,
  type JoinGrant,
  type GrantBody,
  type JoinReply,
  type JoinInvite,
} from "./mesh-join-codec.ts";

export interface JoinDevice {
  own: JoinPeer;
  identity: Identity;
  clock(): number;
  lookup(peer: JoinPeer): JoinPeer | undefined;
  signal: AbortSignal;
}
export interface JoinOptions extends JoinDevice {
  line: string;
  connect(hosts: string[], port: number, signal: AbortSignal): Promise<Duplex>;
  showCode(code: string, inviter?: JoinPeer): void;
}
type Reason = Extract<JoinReply, { status: "refused" }>["reason"];
const refused = (reason: Reason): JoinReply => ({ status: "refused", reason });
const encode = (value: unknown) => Buffer.from(JSON.stringify(value));
const hash = (t: Buffer) => crypto.createHash("sha256").update(t).digest();
const claimBytes = (t: Buffer) =>
  Buffer.concat([Buffer.from("forge-join-claim/1\0"), t]);
const base64 = (bytes: Buffer) => bytes.toString("base64url");
const retryBytes = (b: string, n: Buffer, h: Buffer) =>
  encode(["forge-join-retry/1", b, base64(n), base64(h)]);
const ttl = 300000;
const unansweredMs = 10000;
const limits = checkedLimits({ exchangeMs: 60000 }, 5000);
const limit = 8192;
function code(t: Buffer) {
  return Array.from(
    hash(t).subarray(0, 8),
    (x) => "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"[x & 31],
  ).join("");
}
const invalid = new Error("invalid");
type Link = ReturnType<typeof openLink>;

type JoinResult = {
  peer: JoinPeer;
  grant: JoinGrant;
  requestedRole: JoinPeer["role"];
  repair: boolean;
};
function existingRaw(d: JoinDevice, peer: JoinPeer) {
  if (
    d.own.nodeId === peer.nodeId ||
    canonicalJoinPeer(d.own).publicKeyPem === peer.publicKeyPem
  )
    return "conflict";
  const known = d.lookup(peer);
  if (!known) return undefined;
  return known.nodeId === peer.nodeId &&
    canonicalJoinPeer({
      nodeId: known.nodeId,
      role: known.role,
      publicKeyPem: known.publicKeyPem,
    }).publicKeyPem === peer.publicKeyPem
    ? known
    : "conflict";
}
function existing(d: JoinDevice, peer: JoinPeer) {
  try {
    return existingRaw(d, peer);
  } catch {
    throw invalid;
  }
}
const grantBytes = (g: GrantBody) =>
  encode([
    "forge-join-grant/1",
    g.transcript,
    g.publicKeyPem,
    g.nodeId,
    g.role,
    g.time,
  ]);
export interface LiveInvite {
  line: string;
  answer(this: void, raw: Duplex, source?: string): Promise<void>;
  confirm(typedCode: string): "none waiting" | "done" | "wrong code" | "over";
  result: Promise<JoinResult>;
  close(): void;
}
type InviteOptions = JoinDevice &
  Omit<JoinInvite, "inviter"> & {
    acceptedRole: JoinPeer["role"];
    pending?(peer: JoinPeer): void;
  };
export function openInvite(d: InviteOptions): LiveInvite {
  const line = makeJoinLine({ ...d, inviter: d.own });
  const invite = readJoinLine(line);
  let until = d.clock() + ttl;
  let first: { peer: JoinPeer; t: Buffer } | undefined;
  let final: JoinReply | undefined;
  const result = Promise.withResolvers<JoinResult>();
  void result.promise.catch(() => undefined);
  const stop = new AbortController();
  const waiting = new Set<(reply: JoinReply) => void>();
  const delivering = new Set<Promise<void>>();
  let active = 0;
  let closing = false;
  let drain: ReturnType<typeof setTimeout> | undefined;
  let timer = setTimeout(expire, ttl);
  function finish(reply: JoinReply, known?: JoinPeer) {
    if (final) return;
    final = reply;
    clearTimeout(timer);
    if (reply.status === "done" && first) {
      const outcome: JoinResult = {
        peer: (invite.network ? undefined : known) ?? {
          ...first.peer,
          role: reply.grant.role,
        },
        grant: { ...reply.grant },
        requestedRole: first.peer.role,
        repair: !!known,
      };
      const deliveries = [...delivering];
      for (const send of waiting) send(reply);
      waiting.clear();
      void Promise.allSettled(deliveries).then(() => result.resolve(outcome));
      return;
    }
    result.reject(
      new Error(reply.status === "refused" ? reply.reason : "invalid"),
    );
    for (const send of waiting) send(reply);
    waiting.clear();
  }
  function expire() {
    if (final) return;
    clearTimeout(timer);
    const remaining = until - d.clock();
    if (remaining <= 0) finish(refused("expired"));
    else timer = setTimeout(expire, remaining);
  }
  function abortNow() {
    clearTimeout(drain);
    drain = undefined;
    d.signal.removeEventListener("abort", close);
    stop.abort();
  }
  function close() {
    if (closing) return;
    closing = true;
    finish(refused("invalid"));
    if (!active) return abortNow();
    drain = setTimeout(abortNow, 250);
  }
  d.signal.addEventListener("abort", close, { once: true });
  if (d.signal.aborted) close();
  const confirm: LiveInvite["confirm"] = (typedCode) => {
    expire();
    if (final) return "over";
    if (!first) return "none waiting";
    const given = Buffer.from(typedCode);
    if (
      given.length !== 8 ||
      !crypto.timingSafeEqual(given, Buffer.from(code(first.t)))
    ) {
      finish(refused("wrong-code"));
      return "wrong code";
    }
    let known: ReturnType<typeof existing>;
    try {
      known = existing(d, first.peer);
    } catch {
      finish(refused("invalid"));
      return "over";
    }
    if (
      known === "conflict" ||
      (invite.network &&
        (d.acceptedRole !== first.peer.role ||
          (known && known.role !== first.peer.role)))
    ) {
      finish(refused("trusted"));
      return "over";
    }
    const { nodeId, publicKeyPem } = first.peer;
    const body: GrantBody = {
      transcript: base64(hash(first.t)),
      nodeId,
      role: invite.network ? first.peer.role : (known?.role ?? d.acceptedRole),
      publicKeyPem,
      time: d.clock(),
    };
    const signature = base64(
      crypto.sign(null, grantBytes(body), d.identity.privateKey),
    );
    finish(
      {
        status: "done",
        peer: invite.inviter,
        grant: { ...body, signature },
      },
      known,
    );
    return "done";
  };
  function check(
    raw: Buffer,
    b: string,
    n: Buffer,
    source?: string,
  ): JoinReply {
    if (raw.length === 96) {
      if (!first) return refused("invalid");
      const h = raw.subarray(0, 32);
      if (
        !crypto.timingSafeEqual(h, hash(first.t)) ||
        !crypto.verify(
          null,
          retryBytes(b, n, h),
          first.peer.publicKeyPem,
          raw.subarray(32),
        )
      )
        return refused("invalid");
      if (!invite.network && d.clock() >= until) return refused("expired");
      expire();
    } else {
      const { body, signature, mac } = readJoinClaim(raw);
      if (invite.network && (!source || body.lan?.host !== source))
        return refused("invalid");
      const t = joinTranscript(b, invite.inviter, n, body, invite.network);
      if (
        !invite.matches(t, mac) ||
        !crypto.verify(
          null,
          claimBytes(t),
          body.publicKeyPem,
          Buffer.from(signature, "base64url"),
        )
      )
        return refused("invalid");
      if (first) return refused("used");
      expire();
      if (final) return final;
      const known = existing(d, body);
      if (
        known === "conflict" ||
        (invite.network && known && known.role !== body.role)
      )
        finish(refused("trusted"));
      else {
        first = { peer: body, t };
        d.pending?.(body);
        if (!invite.network) until = d.clock() + ttl;
        expire();
      }
    }
    return final ?? { status: "pending" };
  }
  async function serve(link: Link, b: string, n: Buffer, source?: string) {
    link.arm(false, limits.callerMs);
    const raw = await link.read(limit);
    let reply: JoinReply;
    try {
      reply = check(raw, b, n, source);
    } catch (error) {
      if (error === invalid) finish(refused("invalid"));
      reply = refused("invalid");
    }
    const delivered =
      reply.status === "pending" ? Promise.withResolvers<void>() : undefined;
    const doneSending = () => {
      if (!delivered) return;
      link.over.removeEventListener("abort", doneSending);
      delivering.delete(delivered.promise);
      delivered.resolve();
    };
    if (delivered) {
      delivering.add(delivered.promise);
      link.over.addEventListener("abort", doneSending, { once: true });
    }
    try {
      if (reply.status === "pending") {
        link.arm(false);
        await link.send(encode(reply), limit);
        if (final) reply = final;
        else {
          link.over.throwIfAborted();
          const next = Promise.withResolvers<JoinReply>();
          waiting.add(next.resolve);
          link.over.addEventListener("abort", () => next.reject(invalid), {
            once: true,
          });
          try {
            reply = await next.promise;
          } finally {
            waiting.delete(next.resolve);
          }
        }
      }
      await link.reply(encode(reply), limit);
    } finally {
      doneSending();
    }
    await link.close();
  }
  async function answer(raw: Duplex, source?: string) {
    if (closing || stop.signal.aborted || active >= 16) {
      raw.destroy();
      return;
    }
    active++;
    const cancel = AbortSignal.any([stop.signal, AbortSignal.timeout(60000)]);
    try {
      await session(raw, cancel, 5000, d.identity, (socket, n, b) => {
        const link = openLink(socket, raw, cancel, limits);
        void serve(link, b, n, source).catch(link.fail);
        return link.done;
      }).closed;
    } catch {
      raw.destroy();
    } finally {
      active--;
      if (closing && active === 0) abortNow();
    }
  }
  return { line, answer, confirm, result: result.promise, close };
}
export async function join(d: JoinOptions): Promise<JoinResult> {
  const transport = new Error("invalid");
  const dropped = () => {
    throw transport;
  };
  let invite: ReturnType<typeof readJoinLine>;
  try {
    invite = readJoinLine(d.line);
  } catch {
    throw invalid;
  }
  const peer = invite.inviter;
  let first: Buffer | undefined;
  let until = d.clock() + ttl;
  let unansweredSince: number | undefined;
  let answerTimer: ReturnType<typeof setTimeout> | undefined;
  let resetAnswer: (() => void) | undefined;
  const clearAnswer = () => {
    clearTimeout(answerTimer);
    answerTimer = undefined;
    resetAnswer = undefined;
  };
  const { privateKey } = d.identity;
  async function exchange(raw: Duplex, signal: AbortSignal) {
    let channel: { link: Link; n: Buffer; detachData: () => void } | undefined;
    const base = await session(
      raw,
      signal,
      5000,
      undefined,
      (socket, bytes) => {
        const link = openLink(socket, raw, signal, limits);
        link.arm(false);
        const onData = () => resetAnswer?.();
        socket.on("data", onData);
        const detachData = () => socket.off("data", onData);
        channel = { link, n: bytes.subarray(64), detachData };
        return link.done;
      },
    ).ready.catch(dropped);
    const challenge = crypto.randomBytes(32);
    const proof = await base.prove(challenge, signal).catch(dropped);
    const b = base.binding;
    const publicKey = crypto.createPublicKey(peer.publicKeyPem);
    const key = { role: peer.role, publicKey };
    if (
      !channel ||
      !Buffer.isBuffer(proof) ||
      !crypto.verify(null, meshTranscript(key, b, challenge), publicKey, proof)
    )
      throw invalid;
    if (!first) resetAnswer?.();
    const { link, n, detachData } = channel;
    const saved = existing(d, peer);
    if (
      saved === "conflict" ||
      (invite.network && saved && saved.role !== peer.role)
    )
      return refused("trusted");
    const t = first ?? joinTranscript(b, peer, n, d.own, invite.network);
    const h = hash(t);
    const body = canonicalJoinPeer(d.own);
    const request = first
      ? Buffer.concat([h, crypto.sign(null, retryBytes(b, n, h), privateKey)])
      : encode({
          body,
          signature: base64(crypto.sign(null, claimBytes(t), privateKey)),
          mac: invite.authenticate(t),
        });
    const [, response] = await Promise.all([
      link.send(request, limit),
      link.read(limit),
    ]).catch(dropped);
    const reply = readJoinReply(response);
    if (reply.status !== "pending") return reply;
    detachData();
    unansweredSince = undefined;
    clearAnswer();
    if (!first) {
      first = t;
      if (!invite.network) until = d.clock() + ttl;
      d.showCode(code(t), peer);
    }
    return readJoinReply(await link.read(limit).catch(dropped));
  }
  while (!d.signal.aborted && d.clock() < until) {
    let raw: Duplex | undefined;
    const end = new AbortController();
    let left = unansweredMs;
    if (first) {
      unansweredSince ??= d.clock();
      left = unansweredMs - (d.clock() - unansweredSince);
      if (left <= 0) throw invalid;
    }
    const armAnswer = (ms: number) => {
      clearTimeout(answerTimer);
      answerTimer = setTimeout(() => end.abort(transport), ms);
    };
    armAnswer(left);
    resetAnswer = () => {
      if (!end.signal.aborted) armAnswer(unansweredMs);
    };
    const signal = AbortSignal.any([
      d.signal,
      end.signal,
      AbortSignal.timeout(60000),
    ]);
    let reply: JoinReply;
    try {
      raw = await d.connect(invite.addresses, invite.port, signal);
      if (!first) resetAnswer();
      reply = await exchange(raw, signal);
    } catch (error) {
      if (!first || (raw && error !== transport)) throw invalid;
      const now = d.clock();
      unansweredSince ??= now;
      if (now - unansweredSince >= unansweredMs) throw invalid;
      reply = { status: "pending" };
    } finally {
      clearAnswer();
      end.abort();
      raw?.destroy();
    }
    if (reply.status === "refused") throw new Error(reply.reason);
    if (reply.status === "done") {
      if (!first || !encode(reply.peer).equals(encode(peer))) throw invalid;
      const { grant } = reply;
      const own = canonicalJoinPeer(d.own);
      const known = existing(d, peer);
      if (
        known === "conflict" ||
        (invite.network && (grant.role !== own.role || d.clock() >= until)) ||
        grant.nodeId !== own.nodeId ||
        grant.publicKeyPem !== own.publicKeyPem ||
        !crypto.timingSafeEqual(
          hash(first),
          Buffer.from(grant.transcript, "base64url"),
        ) ||
        !crypto.verify(
          null,
          grantBytes(grant),
          peer.publicKeyPem,
          Buffer.from(grant.signature, "base64url"),
        )
      )
        throw invalid;
      return {
        peer: invite.network ? peer : (known ?? peer),
        grant,
        requestedRole: own.role,
        repair: !!known,
      };
    }
    const now = d.clock();
    if (unansweredSince !== undefined && now - unansweredSince >= unansweredMs)
      throw invalid;
    const ms = Math.min(
      250,
      until - now,
      unansweredSince === undefined
        ? Infinity
        : unansweredMs - (now - unansweredSince),
    );
    if (ms <= 0) break;
    await timers
      .setTimeout(ms, undefined, { signal: d.signal })
      .catch(() => undefined);
  }
  throw new Error(d.signal.aborted ? "invalid" : "expired");
}
