import { mock } from "node:test";

const request = globalThis.fetch;
mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
globalThis.fetch = async (...args) => {
  const response = await request(...args);
  mock.timers.tick(301);
  return response;
};
