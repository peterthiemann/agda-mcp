import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

import { Client as LegacyClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport as LegacyTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { Client as ModernClient } from "@modelcontextprotocol/client";
import { StdioClientTransport as ModernTransport } from "@modelcontextprotocol/client/stdio";
import { integrationOptions, discoverIntegrationAgda } from "../support/liveAgda.js";

type Body = Record<string, unknown>;
interface Connection {
  raw(name: string, arguments_: Body): Promise<{ isError?: boolean | undefined; structuredContent?: Body | undefined }>;
  call(name: string, arguments_: Body): Promise<Body>;
  close(): Promise<void>;
  rootsRequests(): number;
}

function toolResult(result: unknown): Awaited<ReturnType<Connection["raw"]>> {
  const value = result as Body;
  assert.ok(value.isError === undefined || typeof value.isError === "boolean");
  return { isError: value.isError as boolean | undefined, structuredContent: value.structuredContent as Body | undefined };
}

async function connect(era: "legacy" | "modern", args: string[], env: Record<string, string>, root = process.cwd()): Promise<Connection> {
  const options = { command: process.execPath, args, env, cwd: process.cwd(), stderr: "pipe" as const };
  let raw: Connection["raw"];
  let close: Connection["close"];
  let rootsRequests = 0;
  const roots = async () => { rootsRequests++; return { roots: [{ uri: pathToFileURL(root).href }] }; };
  if (era === "legacy") {
    const client = new LegacyClient({ name: "restart-test", version: "1" }, { capabilities: { roots: {} } });
    client.setRequestHandler(ListRootsRequestSchema, roots);
    await client.connect(new LegacyTransport(options));
    raw = async (name, arguments_) => toolResult(await client.callTool({ name, arguments: arguments_ }));
    close = () => client.close();
  } else {
    const client = new ModernClient({ name: "restart-test", version: "1" }, {
      versionNegotiation: { mode: { pin: "2026-07-28" } },
      capabilities: { roots: {} },
    });
    client.setRequestHandler("roots/list", roots);
    await client.connect(new ModernTransport(options));
    raw = async (name, arguments_) => toolResult(await client.callTool({ name, arguments: arguments_ }));
    close = () => client.close();
  }
  return { raw, close, rootsRequests: () => rootsRequests, async call(name, arguments_) {
    const result = await raw(name, arguments_);
    assert.notEqual(result.isError, true, `${name}: ${JSON.stringify(result)}`);
    assert.ok(result.structuredContent?.data, JSON.stringify(result));
    return result.structuredContent.data as Body;
  } };
}

for (const era of ["legacy", "modern"] as const) {
  test(`${era} connection survives Agda reset and full worker restart`, { timeout: 30_000 }, async context => {
    const installation = await discoverIntegrationAgda(context, integrationOptions());
    if (!installation) return;
    const directory = await mkdtemp(path.join(tmpdir(), "agda-restart-"));
    const filename = path.join(directory, "Restart.agda");
    const original = "module Restart where\nidentity : {A : Set} → A → A\nidentity x = ?\n";
    await writeFile(filename, original);
    const wire = await connect(era, [path.resolve(".test-dist/src/index.js")], {
      ...getDefaultEnvironment(), AGDA_MCP_OPTIONS: JSON.stringify({ agdaExecutable: installation.executable, asyncMode: "never" }),
    }, directory);
    try {
      let loaded = await wire.call("agda_load_module", { modulePath: filename, workspaceRoot: directory });
      const oldGoal = (loaded.goals as { handle: string }[])[0]!.handle;
      const queued = await wire.raw("agda_server_info", { async: true });
      assert.equal(queued.structuredContent?.status, "pending");
      const oldJob = (queued.structuredContent?.job as { id: string }).id;
      const status = await wire.raw("agda_job_status", { job: oldJob });
      assert.equal(status.structuredContent?.state, "succeeded");
      const reset = await wire.call("agda_restart", { scope: "agda" });
      assert.equal(reset.scope, "agda");
      assert.equal(reset.restarted, true);
      assert.deepEqual(reset.invalidated, ["workspaces", "goals", "jobs"]);
      let info = await wire.call("agda_server_info", {});
      assert.deepEqual(info.workspaces, []);
      const clearedJob = await wire.raw("agda_job_status", { job: oldJob });
      assert.equal(clearedJob.structuredContent?.code, "UNKNOWN_JOB");
      const stale = await wire.raw("agda_retrieve_context", { goal: oldGoal });
      assert.equal(stale.isError, true);
      assert.equal(stale.structuredContent?.code, "STALE_GOAL_HANDLE");
      const unknown = await wire.raw("agda_retrieve_constraints", { workspace: loaded.workspace });
      assert.equal(unknown.structuredContent?.code, "UNKNOWN_WORKSPACE");
      assert.equal(await readFile(filename, "utf8"), original);
      loaded = await wire.call("agda_load_module", { modulePath: filename, workspaceRoot: directory });
      const previousRootsRequests = wire.rootsRequests();
      assert.ok(previousRootsRequests > 0);
      const restarted = await wire.call("agda_restart", { scope: "server" });
      assert.equal(restarted.restarted, true);
      assert.notEqual(restarted.workerPid, reset.workerPid);
      assert.equal(typeof restarted.serverVersion, "string");
      info = await wire.call("agda_server_info", {});
      assert.ok(wire.rootsRequests() > previousRootsRequests, "root negotiation survives worker replacement");
      assert.deepEqual(info.workspaces, []);
      assert.equal((info.agda as Body).adapter, installation.adapter);
      const invalid = await wire.raw("agda_retrieve_constraints", { workspace: loaded.workspace });
      assert.equal(invalid.structuredContent?.code, "UNKNOWN_WORKSPACE");
      assert.equal(await readFile(filename, "utf8"), original);
      loaded = await wire.call("agda_load_module", { modulePath: filename, workspaceRoot: directory });
      const constraints = await wire.call("agda_retrieve_constraints", { workspace: loaded.workspace });
      assert.deepEqual(constraints.constraints, []);
      const solved = await wire.call("agda_refine", {
        goal: (loaded.goals as { handle: string }[])[0]!.handle, expression: "x", apply: true,
      });
      assert.equal(solved.applied, true);
      assert.equal(solved.checked, true);
      assert.deepEqual(solved.goals, []);
    } finally { await wire.close(); await rm(directory, { recursive: true, force: true }); }
  });
}

test("failed replacement rolls back to the existing worker without disconnecting", { timeout: 30_000 }, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "agda-restart-rollback-"));
  const marker = path.join(directory, "fail-next-worker");
  const worker = path.join(directory, "worker.mjs");
  const launcher = path.join(directory, "launcher.mjs");
  const index = pathToFileURL(path.resolve(".test-dist/src/index.js")).href;
  const supervisor = pathToFileURL(path.resolve(".test-dist/src/mcp/supervisor.js")).href;
  await writeFile(worker, `import { existsSync } from 'node:fs';
if (existsSync(${JSON.stringify(marker)})) process.exit(1);
await import(${JSON.stringify(index)});\n`);
  await writeFile(launcher, `import {runSupervisedStdio} from ${JSON.stringify(supervisor)};
await runSupervisedStdio({}, {entrypoint:${JSON.stringify(worker)}});\n`);
  const wire = await connect("legacy", [launcher], {
    ...getDefaultEnvironment(), AGDA_MCP_OPTIONS: JSON.stringify({ agdaExecutable: "agda-intentionally-unavailable" }),
  });
  try {
    await writeFile(marker, "fail");
    const failed = await wire.raw("agda_restart", { scope: "server" });
    assert.equal(failed.isError, true);
    assert.equal(failed.structuredContent?.code, "RESTART_UNAVAILABLE");
    await rm(marker);
    const succeeded = await wire.call("agda_restart", { scope: "server" });
    assert.equal(succeeded.restarted, true);
    // Both restart attempts work without probing Agda; discovery remains usable.
    const result = await wire.raw("agda_server_info", {});
    assert.equal(result.structuredContent?.code, "AGDA_NOT_FOUND");
    // Replace the entry point on disk. A successful restart must load its new
    // code and metadata rather than merely reset the original service object.
    await writeFile(worker, `import {createInterface} from 'node:readline';
const lines=createInterface({input:process.stdin});
lines.on('line',line=>{
  const frame=JSON.parse(line);
  if(frame.method==='initialize') process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:frame.id,result:{
    protocolVersion:frame.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'agda-mcp',version:'0.5.99-test'}
  }})+'\\n');
  if(frame.method==='tools/call') process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:frame.id,result:{
    content:[{type:'text',text:'updated'}],structuredContent:{data:{loadedCode:'updated'}}
  }})+'\\n');
});\n`);
    const updated = await wire.call("agda_restart", { scope: "server" });
    assert.equal(updated.serverVersion, "0.5.99-test");
    assert.deepEqual(await wire.call("agda_server_info", {}), { loadedCode: "updated" });
  } finally { await wire.close(); await rm(directory, { recursive: true, force: true }); }
});
