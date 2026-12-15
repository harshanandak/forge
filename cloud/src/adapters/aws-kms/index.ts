import { AwsClient } from "aws4fetch";
import { installAwsKmsSignerFactory } from "../../customer-key-wrap.ts";

export function installAwsKmsSigning() {
  installAwsKmsSignerFactory((credentials) => {
    const client = new AwsClient({
      ...credentials,
      service: "kms",
      retries: 1,
    });
    return ({ url, target, body, signal }) =>
      client.sign(url, {
        method: "POST",
        headers: {
          "content-type": "application/x-amz-json-1.1",
          "x-amz-target": target,
        },
        body,
        signal,
      });
  });
}
