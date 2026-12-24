export type WorkerLogFile = { readonly name: string; readonly source: string };
export declare function redactText(
  text: string,
  extraValues?: readonly string[],
  roots?: readonly (readonly [string, string])[],
): string;
export declare function listWorkerLogs(runnerTemp: string): WorkerLogFile[];
export declare function redactWorkerLogs(
  runnerTemp: string,
  outDir: string,
  extraValues?: readonly string[],
  roots?: readonly (readonly [string, string])[],
): string[];
