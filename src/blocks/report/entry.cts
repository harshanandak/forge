import type {
  ReportConfigureServices,
  ReportInput,
  ReportServices,
  ReportShowServices,
} from "./types.ts";

declare const fail: (code: string, message: string) => never;

const { recordOccurrence } =
  require("./store.ts") as typeof import("./store.ts");

module.exports = {
  "report.show": ({ services }: { services: ReportShowServices }) =>
    services.state.host.show(),
  "report.create": (call: { input: ReportInput; services: ReportServices }) => {
    if (!call.input.message.isWellFormed())
      fail("INPUT_INVALID", "Could not file a device report.");
    return recordOccurrence(call.input, call.services);
  },
  "report.configure": ({ services }: { services: ReportConfigureServices }) =>
    services.state.host.configure(),
};
