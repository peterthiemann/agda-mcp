import { randomUUID } from "node:crypto";
import { ApplicationError } from "../application/errors.js";

export type RestartScope = "agda" | "server";
export interface RestartResult {
  readonly scope: RestartScope;
  readonly restarted: true;
  readonly serverVersion: string;
  readonly workerPid: number;
  readonly invalidated: readonly ["workspaces", "goals", "jobs"];
}

export interface RestartRequest {
  readonly type: "agda-mcp/restart";
  readonly token: string;
}

export interface RestartReply {
  readonly type: "agda-mcp/restart-reply";
  readonly token: string;
  readonly result?: RestartResult;
  readonly error?: { readonly code: "SERVER_BUSY" | "RESTART_UNAVAILABLE"; readonly message: string };
}

export function restartWorker(): Promise<RestartResult> {
  if (!process.send) return Promise.reject(new Error("Full restart requires the supervised CLI launcher"));
  const token = randomUUID();
  return new Promise((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); process.off("message", receive); };
    const receive = (message: unknown) => {
      const reply = message as Partial<RestartReply> | null;
      if (reply?.type !== "agda-mcp/restart-reply" || reply.token !== token) return;
      cleanup();
      if (reply.result) resolve(reply.result);
      else reject(new ApplicationError(reply.error?.code ?? "RESTART_UNAVAILABLE", reply.error?.message ?? "Worker restart failed"));
    };
    const timer = setTimeout(() => { cleanup(); reject(new Error("Worker restart timed out")); }, 15_000);
    process.on("message", receive);
    process.send!({ type: "agda-mcp/restart", token } satisfies RestartRequest, (error) => {
      if (error) { cleanup(); reject(error); }
    });
  });
}
