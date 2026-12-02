export type BoardHttpRequest = {
  method: string;
  path: string;
  authorization: string | undefined;
  origin: string;
};

export type BoardHttpResponse = { status: number; body: object };

export type BoardHttpListener = (
  port: number,
  route: (request: BoardHttpRequest) => BoardHttpResponse,
) => Promise<string>;

export function boardHttpError(
  status: number,
  code: string,
  message: string,
): BoardHttpResponse {
  return { status, body: { error: { code, message } } };
}
