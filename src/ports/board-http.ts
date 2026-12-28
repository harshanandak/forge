export type BoardHttpRequest = {
  method: string;
  target: string;
  path: string;
  origin: string;
  headers: Headers;
  body: Uint8Array;
  signal: AbortSignal;
};

export type BoardHttpResponse = { status: number; body: object };

export type BoardHttpRoute = (
  request: BoardHttpRequest,
) => BoardHttpResponse | Promise<BoardHttpResponse>;

export type BoardHttpOptions = {
  readonly bind?: string;
  readonly hosts?: readonly string[];
  readonly startupSignal?: AbortSignal;
  readonly beforeBody?: (
    method: string,
    path: string,
    headers: Headers,
  ) => BoardHttpResponse | undefined;
};

export type BoardHttpListener = (
  port: number,
  route: BoardHttpRoute,
  options?: BoardHttpOptions,
) => Promise<string>;

export type BoardHttpServer = {
  readonly origin: string;
  close(): Promise<void>;
};

export type ManagedBoardHttpListener = (
  port: number,
  route: BoardHttpRoute,
  options?: BoardHttpOptions,
) => Promise<BoardHttpServer>;
