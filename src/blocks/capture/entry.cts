const { extract } = require("./extract.ts") as typeof import("./extract.ts");

module.exports = {
  "capture.extract": ({
    input,
  }: {
    input: { text: string; source?: string };
  }) => extract(input.text, input.source),
};
