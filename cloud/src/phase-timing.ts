let depth = 0;
export const parsed = { pages: 0 };

const report = (name: string, start: number, pages: number) =>
  console.error(
    `PHASE ${"  ".repeat(depth)}${name} ${Math.round(performance.now() - start)}ms reparsedPages=${parsed.pages - pages}`,
  );

export function timed<T>(name: string, body: () => T): T {
  const start = performance.now();
  const pages = parsed.pages;
  depth++;
  try {
    return body();
  } finally {
    depth--;
    report(name, start, pages);
  }
}

export async function timedAsync<T>(
  name: string,
  body: () => Promise<T>,
): Promise<T> {
  const start = performance.now();
  const pages = parsed.pages;
  depth++;
  try {
    return await body();
  } finally {
    depth--;
    report(name, start, pages);
  }
}
