import { createClerkMcpPortFromEnv } from "./src/adapters/clerk-mcp/index.ts";
import { installAwsKmsSigning } from "./src/adapters/aws-kms/index.ts";
import { createDefaultWorker } from "./src/adapters/workers-oauth/compose.ts";

export {
  CodeRedemption,
  Directory,
  GrantState,
  Project,
  RegistrationLimiter,
} from "./src/adapters/workers-oauth/compose.ts";

installAwsKmsSigning();

export default createDefaultWorker(createClerkMcpPortFromEnv);
export { Mirror } from "./src/mirror/index.ts";
