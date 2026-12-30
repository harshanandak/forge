import { expect, test } from "bun:test";
import {
  isServeProjectName,
  SERVE_PROJECT_NAME,
} from "../../src/serve/project-name.ts";
import {
  DIRECTORY_ROUTES,
  MAX_COMMAND_BODY,
  MAX_LEASE_BODY,
  MAX_RESTORE_BODY,
  parseRoute,
} from "../../src/serve/router.ts";

test("healthz is a bodyless GET route and other methods are unknown", () => {
  expect(parseRoute("GET", "/healthz")).toEqual({ kind: "healthz" });
  expect(parseRoute("POST", "/healthz").kind).toBe("unknown");
}, 30_000);

test("command, lease, restore and state routes carry their body bounds", () => {
  const command = parseRoute("POST", "/p/proj/command");
  if (command.kind !== "project") throw new Error("command route is missing");
  expect(command.maxBody).toBe(MAX_COMMAND_BODY);
  expect(command.admin).toBeFalse();
  expect(command.state).toBeFalse();
  const claim = parseRoute("POST", "/p/proj/claim");
  if (claim.kind !== "project") throw new Error("claim route is missing");
  expect(claim.maxBody).toBe(MAX_LEASE_BODY);
  expect(claim.route).toBe("claim");
  expect(claim.admin).toBeFalse();
  expect(claim.state).toBeFalse();
  const restore = parseRoute("POST", "/p/proj/restore");
  if (restore.kind !== "project") throw new Error("restore route is missing");
  expect(restore.maxBody).toBe(MAX_RESTORE_BODY);
  expect(restore.bodyCode).toBe("RESTORE_TOO_LARGE");
  expect(restore.admin).toBeTrue();
  expect(restore.route).toBe("restore");
  const state = parseRoute("POST", "/p/proj/state/commit");
  if (state.kind !== "project") throw new Error("state route is missing");
  expect(state.state).toBeTrue();
  expect(state.maxBody).toBe(MAX_COMMAND_BODY);
  expect(state.route).toBe("state/commit");
  const streamAppend = parseRoute("POST", "/p/proj/streams/append", true);
  if (streamAppend.kind !== "project")
    throw new Error("stream append route is missing");
  expect(streamAppend.maxBody).toBe(MAX_COMMAND_BODY);
  const streamRead = parseRoute("POST", "/p/proj/streams/read", true);
  if (streamRead.kind !== "project")
    throw new Error("stream read route is missing");
  expect(streamRead.maxBody).toBe(MAX_LEASE_BODY);
}, 30_000);

test("admin routes and nested admin subroutes are admin-only shapes", () => {
  for (const path of [
    "/p/proj/status",
    "/p/proj/devices",
    "/p/proj/restore/promote",
    "/p/proj/restore/resume",
  ]) {
    const route = parseRoute("POST", path);
    if (route.kind !== "project") throw new Error(`route is missing: ${path}`);
    expect(route.admin).toBeTrue();
  }
}, 30_000);

test("directory routes parse as directory routes rather than admin routes", () => {
  for (const name of DIRECTORY_ROUTES) {
    const route = parseRoute("POST", `/p/proj/${name}`);
    if (route.kind !== "project") throw new Error(`route is missing: ${name}`);
    expect(route.directory).toBeTrue();
    expect(route.admin).toBeFalse();
  }
}, 30_000);

test("invite redemption admits POST with the small directory body bound", () => {
  expect(parseRoute("GET", "/p/proj/invites/redeem").kind).toBe("unknown");
  const route = parseRoute("POST", "/p/proj/invites/redeem");
  if (route.kind !== "project") throw new Error("redeem route is missing");
  expect(route.route).toBe("invites/redeem");
  expect(route.directory).toBeTrue();
  expect(route.admin).toBeFalse();
  expect(route.maxBody).toBe(MAX_LEASE_BODY);
}, 30_000);

test("login, oauth and browser routes stay unknown on the node host", () => {
  for (const path of [
    "/p/proj/login",
    "/p/proj/login/start",
    "/p/proj/logout",
    "/p/proj/oauth",
    "/p/proj/promote",
  ])
    expect(parseRoute("POST", path).kind).toBe("unknown");
}, 30_000);

test("test-v3 probe shapes parse separately from project routes", () => {
  expect(parseRoute("POST", "/p/proj/test-v3")).toEqual({
    kind: "test-v3",
    project: "proj",
    route: "",
  });
  expect(parseRoute("POST", "/p/proj/test-v3/command")).toEqual({
    kind: "test-v3",
    project: "proj",
    route: "command",
  });
}, 30_000);

test("unknown deep routes and malformed state routes are refused", () => {
  expect(parseRoute("GET", "/p/proj/command/extra").kind).toBe("unknown");
  expect(parseRoute("POST", "/p/proj/state/bogus")).toEqual({
    kind: "unknown",
    state: true,
  });
  expect(parseRoute("GET", "/elsewhere").kind).toBe("unknown");
}, 30_000);

test("serve project ids refuse traversal, separators, leading punctuation and uppercase so Proj and proj cannot share a file", () => {
  expect(SERVE_PROJECT_NAME).toBe("[a-z0-9][a-z0-9._-]{0,63}");
  for (const bad of [
    "..",
    "a..b",
    "a/b",
    "",
    "-lead",
    ".lead",
    "a b",
    "a%2fb",
    "A9",
    "Proj",
    "PROJ",
    "aB",
  ])
    expect(isServeProjectName(bad)).toBeFalse();
  for (const good of ["proj", "a-1_2.x", "a9"])
    expect(isServeProjectName(good)).toBeTrue();
  expect(parseRoute("POST", "/p/a..b/command").kind).toBe("unknown");
  expect(parseRoute("POST", "/p/Proj/command").kind).toBe("unknown");
  expect(parseRoute("POST", "/p/PROJ/test-v3").kind).toBe("unknown");
}, 30_000);
