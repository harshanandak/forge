import { afterEach, beforeEach, setSystemTime, test } from "bun:test";
import {
  assertCapacityBoundary,
  now,
  timeout,
} from "./v3-capacity-boundary.fixture.ts";
beforeEach(() => setSystemTime(now));
afterEach(() => setSystemTime());
for (const fromCold of [false, true])
  test.each([-1])(
    "B3 directory " + (fromCold ? "cold" : "warm") + " capacity at cap plus %i",
    async (boundary) => assertCapacityBoundary("directory", fromCold, boundary),
    timeout * 2,
  );
