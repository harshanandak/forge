import type {
  ReportConfigureServices,
  ReportInput,
  ReportPromoteServices,
  ReportServices,
  ReportSharingHost,
  ReportShowServices,
  ReportTopServices,
} from "./types.ts";

declare const fail: (code: string, message: string) => never;

const { recordOccurrence } =
  require("./store.ts") as typeof import("./store.ts");

module.exports = {
  "report.show": ({ services }: { services: ReportShowServices }) =>
    services.state.host.show(),
  "report.top": ({ services }: { services: ReportTopServices }) =>
    services.state.host.top(),
  "report.promote": ({ services }: { services: ReportPromoteServices }) =>
    services.state.host.promote(),
  "report.create": (call: { input: ReportInput; services: ReportServices }) => {
    if (!call.input.message.isWellFormed())
      fail("INPUT_INVALID", "Could not file a device report.");
    const result = recordOccurrence(
      { ...call.input, op: "report.create" },
      call.services,
    );
    const kind = call.input.kind ?? "bug";
    if (kind !== "friction")
      call.services.state.host.observe?.(result.fingerprint, kind);
    return result;
  },
  "report.configure": ({ services }: { services: ReportConfigureServices }) =>
    services.state.host.configure(),
  "report.share": sharing,
  "report.sharing": sharing,
  "report.preview": sharing,
};

function sharing({
  services,
}: {
  services: { state: { host: ReportSharingHost } };
}) {
  return services.state.host.sharing();
}
