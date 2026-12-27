import type { OwnedHandle } from "./lifetime.ts";
import type { ProcessPort } from "./process.ts";

export interface ExternalProgramHost {
  readonly process: ProcessPort;
  readonly node: string | undefined;
  readonly systemEnvironment: Readonly<Record<string, string>>;
  variable(name: string): string | undefined;
  copy(
    name: string,
    text: string,
  ): OwnedHandle<{
    readonly directory: string;
    readonly path: string;
    readonly text: string;
  }>;
}
