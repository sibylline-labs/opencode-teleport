import type { RunId, SessionId } from "../core/index";

export type TeleportProgressStage =
  | "quiescing"
  | "packing"
  | "uploading"
  | "provisioning"
  | "exporting"
  | "restoring"
  | "resuming"
  | "completed";

export interface TeleportProgressEvent {
  readonly operation: "push" | "pull" | "offload";
  readonly sessionId: SessionId;
  readonly stage: TeleportProgressStage;
  readonly message: string;
  readonly runId?: RunId;
}

export type TeleportProgressCallback = (event: TeleportProgressEvent) => void;
