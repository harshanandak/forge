import { expect, test } from "bun:test";
import { BoardRefusal } from "../../../src/assembly/board/routes.ts";
import { bootstrap } from "../../../src/assembly/board/serve.ts";

const token = "board-profile-token";
const authenticate = bootstrap(token);
const withProfile = (profile: string) =>
  authenticate(
    new Headers({
      authorization: `Bearer ${token}`,
      "x-board-profile": profile,
    }),
  );

test("profile avatars keep escaped quotes and refuse a dangling escape", () => {
  expect(
    withProfile('Ana; avatar="https://example.com/a\\";b.png"')?.me.avatar,
  ).toBe('https://example.com/a";b.png');
  expect(() => withProfile('Ana; avatar="https://example.com/a\\"')).toThrow(
    BoardRefusal,
  );
}, 1_000);
