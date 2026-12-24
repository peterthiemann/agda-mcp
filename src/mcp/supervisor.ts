import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import type { StdioServerOptions } from "./stdioServer.js";
import type { RestartReply, RestartRequest, RestartResult } from "./restart.js";

type Frame = Record<string, unknown>;
interface Worker {
  readonly child: ChildProcess;
  readonly replies: Map<string | number, { resolve(frame: Frame): void; reject(error: Error): void }>;
  readonly exited: Promise<void>;
  retiring: boolean;
}

function parse(line: string): Frame | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Frame : undefined;
  } catch { return undefined; }
}

function id(frame: Frame): string | number | undefined {
  return typeof frame.id === "string" || typeof frame.id === "number" ? frame.id : undefined;
}

/** Keep the client-facing pipes alive while a quiescent worker is replaced.
 * Only protocol negotiation is replayed. Tool calls and mutations never are. */
export async function runSupervisedStdio(options: StdioServerOptions = {},
  dependencies: { readonly entrypoint?: string } = {}): Promise<void> {
  const environment = { ...(options.environment ?? process.env) };
  if (options.serverOptions) {
    const configured = environment.AGDA_MCP_OPTIONS?.trim();
    environment.AGDA_MCP_OPTIONS = JSON.stringify({
      ...(configured ? JSON.parse(configured) as object : {}), ...options.serverOptions,
    });
  }
  const entrypoint = dependencies.entrypoint ?? fileURLToPath(new URL("../index.js", import.meta.url));
  const pending = new Set<string | number>();
  const serverRequests = new Set<string | number>();
  let initialize: Frame | undefined;
  let initializeRequest: Frame | undefined;
  let initialized: Frame | undefined;
  let active: Worker;
  let replacement: Worker | undefined;
  let handover: { old: Worker; next: Worker; requestId: string | number } | undefined;
  let restarting = false;
  let closed = false;
  let finish!: () => void;
  let fail!: (error: Error) => void;
  const done = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });

  function output(line: string, worker: Worker) {
    if (!process.stdout.write(line + "\n")) {
      worker.child.stdout!.pause();
      process.stdout.once("drain", () => worker.child.stdout?.resume());
    }
  }

  async function stop(worker: Worker): Promise<void> {
    worker.retiring = true;
    worker.child.stdin?.end();
    const timer = setTimeout(() => worker.child.kill("SIGKILL"), 3000);
    try { await worker.exited; } finally { clearTimeout(timer); }
  }

  function request(worker: Worker, method: string, params: unknown): Promise<Frame> {
    const requestId = `supervisor-${randomUUID()}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        worker.replies.delete(requestId);
        reject(new Error(`Replacement worker timed out during ${method}`));
      }, 10_000);
      worker.replies.set(requestId, {
        resolve(frame) {
          clearTimeout(timer);
          if (frame.error) reject(new Error(`Replacement worker rejected ${method}: ${JSON.stringify(frame.error)}`));
          else resolve(frame);
        },
        reject(error) { clearTimeout(timer); reject(error); },
      });
      worker.child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }) + "\n");
    });
  }

  async function prepareRestart(worker: Worker, message: RestartRequest) {
    const reply = (value: Omit<RestartReply, "type" | "token">) => {
      if (worker.child.connected) worker.child.send({ type: "agda-mcp/restart-reply", token: message.token, ...value } satisfies RestartReply);
    };
    const requestId = pending.values().next().value;
    if (worker !== active || restarting || pending.size !== 1 || requestId === undefined || serverRequests.size) {
      reply({ error: { code: "SERVER_BUSY", message: "Server is busy; wait for other requests to finish before restarting" } });
      return;
    }
    restarting = true;
    try {
      replacement = start();
      let version: unknown;
      if (initialize) {
        const response = await request(replacement, "initialize", initialize.params);
        version = ((response.result as Frame | undefined)?.serverInfo as Frame | undefined)?.version;
        if (initialized) replacement.child.stdin!.write(JSON.stringify(initialized) + "\n");
      } else {
        // Modern negotiation is request-scoped. This read-only discovery also
        // validates that the replacement can speak the client's protocol era.
        const response = await request(replacement, "server/discover", {
          _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} },
        });
        const meta = (response.result as Frame | undefined)?._meta as Frame | undefined;
        version = (meta?.["io.modelcontextprotocol/serverInfo"] as Frame | undefined)?.version;
      }
      if (typeof version !== "string" || replacement.child.pid === undefined || replacement.child.exitCode !== null || !replacement.child.connected) {
        throw new Error("Replacement worker did not become ready with a server version");
      }
      if (closed) throw new Error("Client disconnected during restart");
      handover = { old: worker, next: replacement, requestId };
      const result: RestartResult = {
        scope: "server", restarted: true, serverVersion: version, workerPid: replacement.child.pid,
        invalidated: ["workspaces", "goals", "jobs"],
      };
      reply({ result });
    } catch (error: unknown) {
      if (replacement) await stop(replacement);
      replacement = undefined;
      restarting = false;
      reply({ error: { code: "RESTART_UNAVAILABLE", message: error instanceof Error ? error.message : String(error) } });
    }
  }

  function start(): Worker {
    const child = fork(entrypoint, ["--stdio-worker"], {
      cwd: options.cwd ?? process.cwd(), env: environment, silent: true, execArgv: [],
    });
    let exited!: () => void;
    const worker: Worker = { child, replies: new Map(), retiring: false,
      exited: new Promise(resolve => { exited = resolve; }) };
    child.stderr!.on("data", (chunk: Buffer) => process.stderr.write(chunk));
    child.stdin!.on("error", error => { if (!worker.retiring && !closed) fail(error); });
    const lines = createInterface({ input: child.stdout! });
    lines.on("line", (line) => {
      const frame = parse(line);
      const responseId = frame && id(frame);
      if (frame && responseId !== undefined && !frame.method) {
        const waiter = worker.replies.get(responseId);
        if (waiter) { worker.replies.delete(responseId); waiter.resolve(frame); return; }
      }
      if (worker !== active) return;
      if (frame && responseId !== undefined) {
        if (frame.method) serverRequests.add(responseId);
        else {
          pending.delete(responseId);
          if (initializeRequest && responseId === id(initializeRequest) && !frame.error) initialize = initializeRequest;
        }
      }
      if (handover?.old === worker && responseId === handover.requestId && frame && !frame.method) {
        const next = handover.next;
        handover = undefined;
        // Do not hand over if the old worker failed to encode its tool result.
        if (frame.error || (frame.result as Frame | undefined)?.isError) {
          void stop(next).then(() => { replacement = undefined; restarting = false; output(line, worker); });
          return;
        }
        active = next;
        replacement = undefined;
        void stop(worker).then(() => { restarting = false; output(line, next); });
        return;
      }
      output(line, worker);
    });
    child.on("message", (value: unknown) => {
      const message = value as Partial<RestartRequest> | null;
      if (message?.type === "agda-mcp/restart" && typeof message.token === "string") {
        void prepareRestart(worker, message as RestartRequest).catch(error => fail(error instanceof Error ? error : new Error(String(error))));
      }
    });
    child.on("error", fail);
    child.on("exit", (code, signal) => {
      exited();
      for (const waiter of worker.replies.values()) waiter.reject(new Error(`Worker exited (${code ?? signal})`));
      worker.replies.clear();
      if (worker.retiring) return;
      if (worker === active) {
        if (closed && code === 0) finish();
        else fail(new Error(`MCP worker exited (${code ?? signal}); reconnect through the host`));
      }
    });
    return worker;
  }

  const input = createInterface({ input: process.stdin });
  active = start();
  input.on("line", line => {
    const frame = parse(line);
    const requestId = frame && id(frame);
    if (restarting && frame?.method && requestId !== undefined) {
      output(JSON.stringify({ jsonrpc: "2.0", id: requestId, error: { code: -32000,
        message: "Server restart in progress; wait for the restart result", data: { code: "SERVER_BUSY", recoverable: true } } }), active);
      return;
    }
    if (frame && requestId !== undefined) {
      if (frame.method) {
        pending.add(requestId);
        if (frame.method === "initialize") initializeRequest = frame;
      } else serverRequests.delete(requestId);
    }
    if (frame?.method === "notifications/initialized") initialized = frame;
    if (!active.child.stdin!.write(line + "\n")) {
      process.stdin.pause();
      active.child.stdin!.once("drain", () => { if (!closed) process.stdin.resume(); });
    }
  });
  input.on("close", () => {
    closed = true;
    void Promise.all([stop(active), ...(replacement && replacement !== active ? [stop(replacement)] : [])])
      .then(finish, fail);
  });
  try { await done; } finally {
    closed = true;
    input.close();
    process.stdin.pause();
    await Promise.all([stop(active), ...(replacement && replacement !== active ? [stop(replacement)] : [])]);
  }
}
