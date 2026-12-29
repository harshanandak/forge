const limits = { maxBytes: 16_777_216 };
module.exports = {
  "share.put": ({ input, services: { store } }) =>
    store.putFile(input.key, input.path, limits),
  "share.get": ({ input, services: { store } }) =>
    store.getFile(input.key, input.path, {
      ...limits,
      expectedDigest: input.digest,
    }),
  "share.offer": ({ input, services: { store } }) =>
    store.offer(input.key, input.digest, [input.device]),
  "share.withdraw": async ({ input, services: { store } }) => ({
    withdrawn: await store.withdraw(input.digest),
  }),
  "share.fetch": ({ input, services: { store } }) =>
    store.fetch(input.digest, "desk", limits),
};
