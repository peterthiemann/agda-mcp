import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import type { AgdaService } from "../../src/application/agdaService.js";
import type { NormalizedResult } from "../../src/application/domain.js";
import { JobRegistry } from "../../src/application/jobs.js";
import { createAgdaMcpServer } from "../../src/mcp/stdioServer.js";
import { VERSION } from "../../src/version.js";

const noAgda = new Proxy({} as AgdaService, { get() { throw new Error("Lifecycle tests must not probe Agda"); } });
const empty: NormalizedResult<unknown> = { data: {}, warnings: [], raw: {
  adapter: "test", events: [], complete: true, capturedBytes: 0, totalBytes: 0,
  omittedEventCount: 0, stderr: { chunks: [], complete: true, capturedBytes: 0, totalBytes: 0 },
} };

test("restart refuses running jobs without cancellation, then routes both idle scopes", async () => {
  const jobs = new JobRegistry<NormalizedResult<unknown>>({ asyncMode: "always" });
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const pending = await jobs.run("agda_load_module", async () => { await blocked; return empty; });
  assert.equal(pending.kind, "deferred");
  const scopes: string[] = [];
  const server = createAgdaMcpServer(async () => noAgda, async () => jobs, 0, false, undefined, async scope => {
    scopes.push(scope);
    return { scope, restarted: true, serverVersion: VERSION, workerPid: 123,
      invalidated: ["workspaces", "goals", "jobs"] };
  });
  const client = new Client({ name: "restart-test", version: "1" });
  const [peer, transport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(transport);
    await client.connect(peer);
    for (const scope of ["agda", "server"]) {
      const result = await client.callTool({ name: "agda_restart", arguments: { scope } });
      assert.equal(result.isError, true);
      assert.equal((result.structuredContent as Record<string, unknown> | undefined)?.code, "SERVER_BUSY");
      assert.equal(jobs.list()[0]?.state, "running");
    }
    for (const action of ["check", "prepare", "apply", "rollback"]) {
      const result = await client.callTool({ name: `agda_upgrade_${action}`, arguments: action === "prepare" || action === "apply" ? { version: "0.5.3" } : {} });
      assert.equal(result.isError, true);
      assert.equal((result.structuredContent as Record<string, unknown> | undefined)?.code, "SERVER_BUSY");
    }
    assert.deepEqual(scopes, []);
    release();
    if (pending.kind === "deferred") await jobs.await(pending.job.id, 1000);
    for (const scope of ["agda", "server"]) {
      const result = await client.callTool({ name: "agda_restart", arguments: { scope } });
      assert.notEqual(result.isError, true);
      assert.equal(((result.structuredContent as Record<string, unknown> | undefined)?.data as { scope: string }).scope, scope);
    }
    assert.deepEqual(scopes, ["agda", "server"]);
    for (const arguments_ of [{}, { scope: "all" }, { scope: "server", force: true }]) {
      const result = await client.callTool({ name: "agda_restart", arguments: arguments_ });
      assert.equal(result.isError, true);
    }
    assert.deepEqual(scopes, ["agda", "server"]);
  } finally { release(); await client.close(); await server.close(); }
});

test("embeddings without lifecycle controls return RESTART_UNAVAILABLE", async () => {
  const server = createAgdaMcpServer(async () => noAgda);
  const client = new Client({ name: "restart-unavailable-test", version: "1" });
  const [peer, transport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(transport);
    await client.connect(peer);
    const result = await client.callTool({ name: "agda_restart", arguments: { scope: "server" } });
    assert.equal(result.isError, true);
    assert.equal((result.structuredContent as Record<string, unknown> | undefined)?.code, "RESTART_UNAVAILABLE");
    const unavailable = await client.callTool({ name: "agda_upgrade_check", arguments: {} });
    assert.equal((unavailable.structuredContent as Record<string, unknown> | undefined)?.code, "UPGRADE_UNAVAILABLE");
    for (const arguments_ of [{}, {version:"latest"}, {version:"0.5.3", force:true}]) {
      const invalid = await client.callTool({name:"agda_upgrade_prepare", arguments:arguments_});
      assert.equal(invalid.isError, true);
    }
  } finally { await client.close(); await server.close(); }
});
