import {
  deviceArtifactOffers,
  type DeviceRecords,
} from "./artifact-store-service.ts";
import { answerArtifactRequests } from "./artifact-transfer/answer.ts";
import { isArtifactRequest } from "./artifact-transfer/format.ts";
import type { MeshAnswer } from "./mesh-exchange.ts";

let answering = false;

export interface ArtifactRequests {
  readonly handle: MeshAnswer["handle"];
  close(): void;
}

export function openArtifactRequests(
  deviceRoot: string,
  state: DeviceRecords,
): ArtifactRequests {
  if (answering)
    throw new Error("This process already answers artifact requests");
  answering = true;
  const { lookup } = deviceArtifactOffers(deviceRoot, state);
  const answer = answerArtifactRequests(lookup);
  let closed = false;
  return {
    async handle(request, peer, signal) {
      if (closed || !isArtifactRequest(request))
        throw new Error("Unknown request from another device");
      return await answer(request, peer, signal);
    },
    close() {
      if (closed) return;
      closed = true;
      answering = false;
    },
  };
}
