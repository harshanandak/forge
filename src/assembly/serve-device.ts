import { randomUUID } from "node:crypto";
import {
  request,
  unavailable,
  valueOf,
  type MigrationEndpoint,
} from "./remote-migrate-protocol.ts";

const DAY_MS = 86_400_000;
const TOKEN = /^fct_([0-9a-f]{16})\.[A-Za-z0-9_-]{43}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export interface ServeDeviceCredential {
  readonly id: string;
  readonly token: string;
  readonly device: string;
  readonly session: string;
  readonly expiresAt: string;
}

const invalidCredential = (): never => {
  throw unavailable("The target serve returned an invalid device credential");
};

export async function mintServeDevice(
  endpoint: MigrationEndpoint,
  device: string,
  fetcher: typeof fetch,
  signal: AbortSignal | undefined,
): Promise<ServeDeviceCredential> {
  const session = randomUUID();
  const value = valueOf(
    await request(
      endpoint,
      fetcher,
      signal,
      "devices",
      "POST",
      JSON.stringify({ device, session, ttlMs: 7 * DAY_MS }),
    ),
  );
  const token = typeof value.token === "string" ? value.token : "";
  const id = TOKEN.exec(token)?.[1] ?? "";
  const expiresAt = value.expiresAt;
  const expiresMs =
    typeof expiresAt === "string" ? Date.parse(expiresAt) : Number.NaN;
  if (
    id === "" ||
    value.id !== id ||
    value.device !== device ||
    value.session !== session ||
    typeof expiresAt !== "string" ||
    !ISO.test(expiresAt) ||
    new Date(expiresMs).toISOString() !== expiresAt
  )
    invalidCredential();
  return {
    id,
    token,
    device,
    session,
    expiresAt: expiresAt as string,
  };
}
