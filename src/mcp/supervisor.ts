import { UpgradeStore, type UpgradeRequest, type UpgradeTarget } from "./upgrade.js";
import { VERSION } from "../version.js";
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
  dependencies: { readonly entrypoint?: string; readonly upgradeStore?: UpgradeStore } = {}): Promise<void> {
  const environment = { ...(options.environment ?? process.env) };
  if (options.serverOptions) {
    const configured = environment.AGDA_MCP_OPTIONS?.trim();
    environment.AGDA_MCP_OPTIONS = JSON.stringify({
      ...(configured ? JSON.parse(configured) as object : {}), ...options.serverOptions,
    });
  }
  const entrypoint = dependencies.entrypoint ?? fileURLToPath(new URL("../index.js", import.meta.url));
  const store = dependencies.upgradeStore ?? (environment.AGDA_MCP_UPGRADE_DIR
    ? new UpgradeStore(environment.AGDA_MCP_UPGRADE_DIR, { entrypoint, version: VERSION }) : undefined);
  let current = store ? (await store.state()).active : { entrypoint, version: VERSION };
  let prepared: UpgradeTarget | undefined;
  let upgradeBusy = false;
  const pending = new Set<string | number>();
  const serverRequests = new Set<string | number>();
  let initialize: Frame | undefined;
  let initializeRequest: Frame | undefined;
  let initialized: Frame | undefined;
  let active: Worker;
  let replacement: Worker | undefined;
  let handover: { old: Worker; next: Worker; requestId: string | number; restore?: () => Promise<void> } | undefined;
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

  async function prepareRestart(worker: Worker, message: RestartRequest | UpgradeRequest, target?: UpgradeTarget, beforeReply?: () => Promise<void>) {
    const reply = (value: Omit<RestartReply, "type" | "token">) => {
      if (worker.child.connected) worker.child.send({ type: message.type === "agda-mcp/upgrade" ? "agda-mcp/upgrade-reply" : "agda-mcp/restart-reply", token: message.token, ...value,
        ...(message.type === "agda-mcp/upgrade" && value.error ? { error: { ...value.error, code: value.error.code === "SERVER_BUSY" ? "SERVER_BUSY" : "UPGRADE_UNAVAILABLE" } } : {}) });
    };
    const requestId = pending.values().next().value;
    if (worker !== active || restarting || pending.size !== 1 || requestId === undefined || serverRequests.size) {
      reply({ error: { code: "SERVER_BUSY", message: "Server is busy; wait for other requests to finish before restarting" } });
      return;
    }
    restarting = true;
    const previousCurrent = current;
    let persistedBefore: Awaited<ReturnType<UpgradeStore["state"]>> | undefined;
    try {
      replacement = start(target?.entrypoint);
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
      if (target && version !== target.version) throw new Error("Replacement version differs from prepared version");
      if (closed) throw new Error("Client disconnected during restart");
      const previousState = store && target ? await store.state() : undefined;
      if (store && target) { await store.save({ active: target, previous: current }); persistedBefore = previousState; }
      handover = { old: worker, next: replacement, requestId,
        ...(previousState && store ? { restore: () => store.save(previousState) } : {}) };
      if (target) current = target;
      const result: RestartResult = {
        scope: "server", restarted: true, serverVersion: version, workerPid: replacement.child.pid,
        invalidated: ["workspaces", "goals", "jobs"],
      };
      await beforeReply?.();
      reply({ result });
    } catch (error: unknown) {
      if (persistedBefore && store) await store.save(persistedBefore);
      current = previousCurrent;
      handover = undefined;
      if (replacement) await stop(replacement);
      replacement = undefined;
      restarting = false;
      await beforeReply?.();
      reply({ error: { code: "RESTART_UNAVAILABLE", message: error instanceof Error ? error.message : String(error) } });
    }
  }

  function start(workerEntrypoint = current.entrypoint): Worker {
    const child = fork(workerEntrypoint, ["--stdio-worker"], {
      cwd: options.cwd ?? process.cwd(), env: environment, silent: true, execArgv: [],
    });
    let exited!: () => void;
    const worker: Worker = { child, replies: new Map(), retiring: false,
      exited: new Promise(resolve => { exited = resolve; }) };
    child.stderr!.on("data", (chunk: Buffer) => process.stderr.write(chunk));
    child.stdin!.on("error", error => { if (!worker.retiring && !closed && worker === active) fail(error); });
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
        const restore = handover.restore;
        handover = undefined;
        // Do not hand over if the old worker failed to encode its tool result.
        if (frame.error || (frame.result as Frame | undefined)?.isError) {
          void stop(next).then(async () => { await restore?.(); if (store) current = (await store.state()).active; replacement = undefined; restarting = false; output(line, worker); });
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
      const upgrade = value as UpgradeRequest | null;
      if (upgrade?.type === "agda-mcp/upgrade" && typeof upgrade.token === "string") {
        void handleUpgrade(worker, upgrade).catch(error => fail(error instanceof Error ? error : new Error(String(error))));
        return;
      }
      const message = value as Partial<RestartRequest> | null;
      if (message?.type === "agda-mcp/restart" && typeof message.token === "string") {
        void prepareRestart(worker, message as RestartRequest).catch(error => fail(error instanceof Error ? error : new Error(String(error))));
      }
    });
    child.on("error", error => {
      for (const waiter of worker.replies.values()) waiter.reject(error);
      if (worker === active && !worker.retiring) fail(error);
    });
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

  async function handleUpgrade(worker: Worker, message: UpgradeRequest) {
    const reply = (result?: Record<string, unknown>, error?: { code: string; message: string }) => {
      if (worker.child.connected) worker.child.send({ type: "agda-mcp/upgrade-reply", token: message.token,
        ...(error ? { error } : { result }) });
    };
    if (worker !== active || restarting || upgradeBusy || pending.size !== 1 || serverRequests.size) {
      reply(undefined, { code: "SERVER_BUSY", message: "Wait for other requests before upgrading" }); return;
    }
    if (!store) { reply(undefined, { code: "UPGRADE_UNAVAILABLE", message: "Set an absolute AGDA_MCP_UPGRADE_DIR on the stable launcher" }); return; }
    upgradeBusy = true;
    let unlock: (() => Promise<void>) | undefined;
    const release = async () => { const cleanup = unlock; unlock = undefined; await cleanup?.(); upgradeBusy = false; };
    let result: Record<string, unknown> | undefined;
    let failure: { code: string; message: string } | undefined;
    let switched = false;
    try {
      unlock = await store.lock();
      if (message.action === "check") result = { ...await store.check(), runningVersion: current.version, workerPid: worker.child.pid, launcherVersion: VERSION };
      else if (message.action === "prepare") {
        prepared = undefined;
        const candidate = await store.prepare(message.version ?? "");
        const probe = start(candidate.entrypoint);
        try {
          const response = initialize
            ? await request(probe, "initialize", initialize.params)
            : await request(probe, "server/discover", { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } });
          const result = response.result as Frame;
          const info = (result.serverInfo ?? (result._meta as Frame | undefined)?.["io.modelcontextprotocol/serverInfo"]) as Frame | undefined;
          if (info?.name !== "agda-mcp" || info.version !== candidate.version) throw new Error("Prepared worker identity mismatch");
          if (initialize && initialized) probe.child.stdin!.write(JSON.stringify(initialized) + "\n");
          const catalog = await request(probe, "tools/list", initialize ? {} : { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } });
          const names = ((catalog.result as Frame).tools as Frame[]).map(tool => tool.name);
          if (!["agda_restart", "agda_upgrade_check", "agda_upgrade_prepare", "agda_upgrade_apply", "agda_upgrade_rollback"].every(name => names.includes(name))) throw new Error("Release lacks supervised upgrade/rollback tools; use a host-managed installation instead");
          prepared = candidate;
        } finally { await stop(probe); }
        result = { preparedVersion: candidate.version, prepared: true, activated: false };
      } else if (message.action === "apply" || message.action === "rollback") {
        if ((await store.state()).active.entrypoint !== current.entrypoint) throw new Error("Another launcher changed the active installation; reconnect this host before switching");
        const target = message.action === "rollback" ? (await store.state()).previous : prepared;
        if (!target || (message.action === "apply" && target.version !== message.version)) throw new Error("No matching prepared/previous installation; prepare the exact version first");
        switched = true;
        await prepareRestart(worker, message, target, release);
      } else throw new Error("Unknown upgrade operation");
    } catch (error) { failure = { code: error instanceof Error && "code" in error && error.code === "SERVER_BUSY" ? "SERVER_BUSY" : "UPGRADE_UNAVAILABLE", message: error instanceof Error ? error.message : String(error) }; }
    finally { await release(); }
    if (!switched || failure) reply(result, failure);
  }

  const input = createInterface({ input: process.stdin });
  active = start();
  input.on("line", line => {
    const frame = parse(line);
    const requestId = frame && id(frame);
    if ((restarting || upgradeBusy) && frame?.method && requestId !== undefined) {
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
