import { expect, mock, test } from "bun:test";

const created: {
  id: number;
  publishableKey: string;
  secretKey: string;
  jwtKey?: string;
}[] = [];

await mock.module("@clerk/backend", () => ({
  createClerkClient: (options: {
    publishableKey: string;
    secretKey: string;
    jwtKey?: string;
  }) => {
    const entry = {
      id: created.length + 1,
      publishableKey: options.publishableKey,
      secretKey: options.secretKey,
      ...(options.jwtKey === undefined ? {} : { jwtKey: options.jwtKey }),
    };
    created.push(entry);
    return {
      authenticateRequest: () =>
        Promise.resolve({
          isAuthenticated: true,
          token: undefined,
          toAuth: () => ({ subject: `user_${entry.id}` }),
        }),
    };
  },
}));

const { createClerkMcpPort } =
  await import("../../cloud/src/adapters/clerk-mcp/index.ts");

const key = (n: number): string =>
  `pk_test_${btoa(`clerk${n}.example.com$`).replaceAll("=", "")}`;

async function subjectOf(
  port: ReturnType<typeof createClerkMcpPort>,
): Promise<string | undefined> {
  const result = await port.verify(
    new Request("https://w.example/mcp", {
      method: "POST",
      headers: { Authorization: "Bearer tok" },
    }),
    "https://w.example/mcp",
  );
  return result.kind === "verified" ? result.subject : undefined;
}

test("createClerkMcpPort caches one Clerk client per key pair with a bounded LRU", async () => {
  created.length = 0;
  const p1a = createClerkMcpPort(key(1), "sk_test_1");
  const p1b = createClerkMcpPort(key(1), "sk_test_1");
  expect(await subjectOf(p1a)).toBe("user_1");
  expect(await subjectOf(p1b)).toBe("user_1");
  expect(created.length).toBe(1);

  const p2 = createClerkMcpPort(key(2), "sk_test_2");
  const p3 = createClerkMcpPort(key(3), "sk_test_3");
  const p4 = createClerkMcpPort(key(4), "sk_test_4");
  expect(await subjectOf(p2)).toBe("user_2");
  expect(await subjectOf(p3)).toBe("user_3");
  expect(await subjectOf(p4)).toBe("user_4");
  expect(created.length).toBe(4);

  const p1Touch = createClerkMcpPort(key(1), "sk_test_1");
  expect(await subjectOf(p1Touch)).toBe("user_1");
  expect(created.length).toBe(4);

  const p5 = createClerkMcpPort(key(5), "sk_test_5");
  expect(await subjectOf(p5)).toBe("user_5");
  expect(created.length).toBe(5);

  const p1StillCached = createClerkMcpPort(key(1), "sk_test_1");
  expect(await subjectOf(p1StillCached)).toBe("user_1");
  expect(created.length).toBe(5);

  const p2Rebuilt = createClerkMcpPort(key(2), "sk_test_2");
  expect(await subjectOf(p2Rebuilt)).toBe("user_6");
  expect(created.length).toBe(6);
}, 5_000);
