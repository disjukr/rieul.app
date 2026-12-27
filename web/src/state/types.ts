export type ConnectionStage = "connecting" | "authenticating" | "initializing";
export type ConnectionState =
  | { phase: "idle"; stage?: ConnectionStage }
  | { phase: "reachable"; rttMs?: number; generation?: number }
  | {
      phase: "offline";
      recovery?: {
        since: number;
        error: string;
        attempt: number;
        retryAt?: number;
        restarting?: boolean;
        stage?: ConnectionStage;
      };
    };

export function recoveryOf(connection: ConnectionState | undefined) {
  return connection?.phase === "offline" ? connection.recovery : undefined;
}

export function connectionStageLabel(stage?: ConnectionStage) {
  switch (stage) {
    case "authenticating":
      return "Authenticating…";
    case "initializing":
      return "Reading daemon information…";
    default:
      return "Connecting…";
  }
}

export type StreamState =
  | { phase: "idle"; message: string }
  | { phase: "connecting"; message: string }
  | { phase: "live"; message: string }
  | { phase: "closed"; message: string }
  | { phase: "error"; message: string };

export type MachineModalMode = "add" | "pair" | "config" | "delete";
