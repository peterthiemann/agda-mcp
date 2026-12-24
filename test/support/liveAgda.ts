import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import type { TestContext } from "node:test";

import { parseServerOptions, type ResolvedServerOptions, type ServerOptions } from "../../src/application/config.js";
import { ApplicationError } from "../../src/application/errors.js";
import { discoverAgdaInstallation } from "../../src/discovery/agdaInstallation.js";
import { AgdaProcessHost } from "../../src/protocol/processHost.js";
import type { ProcessHostFactory } from "../../src/sessions/workspaceSession.js";

export function diagnosticHost(context: TestContext): ProcessHostFactory {
  return options => new AgdaProcessHost(options, {
    spawnProcess(executable, arguments_, spawnOptions) {
      const child = spawn(executable, [...arguments_], spawnOptions);
      let output = "";
      for (const stream of [child.stdout, child.stderr]) {
        stream.on("data", (chunk: Buffer) => { output = (output + chunk.toString("utf8")).slice(-8000); });
      }
      child.on("exit", code => {
        if (code !== null && code !== 0) context.diagnostic(`Agda exit ${code}: ${output}`);
      });
      return child;
    },
  });
}

export function integrationOptions(overrides: ServerOptions = {}): ResolvedServerOptions {
  const executable = process.env.AGDA_TEST_EXECUTABLE;
  if (executable !== undefined) assert.ok(path.isAbsolute(executable), "Select an absolute Agda test executable");
  return parseServerOptions({
    ...overrides,
    ...(executable === undefined ? {} : { agdaExecutable: executable }),
  });
}

// Optional developer runs may skip absent/other versions. A configured matrix
// entry must actually exercise its requested version, never silently skip it.
export async function discoverIntegrationAgda(context: TestContext, options: ResolvedServerOptions) {
  const required = process.env.AGDA_TEST_EXECUTABLE !== undefined || process.env.AGDA_TEST_VERSION !== undefined;
  let installation;
  try {
    installation = await discoverAgdaInstallation(options);
  } catch (error: unknown) {
    if (required || !(error instanceof ApplicationError) || error.code !== "AGDA_NOT_FOUND") throw error;
    context.skip("Agda is unavailable");
    return undefined;
  }
  const release = /^(2\.[89]\.0)(?:-[0-9a-f]{7,40})?$/.exec(installation.version)?.[1];
  if (release === undefined) {
    assert.equal(required, false, `Unsupported test version: ${installation.version}`);
    context.skip(`Agda ${installation.version} is installed; integration requires 2.8.0 or 2.9.0`);
    return undefined;
  }
  if (process.env.AGDA_TEST_VERSION !== undefined) {
    assert.equal(release, process.env.AGDA_TEST_VERSION, "Selected executable must match the CI matrix entry");
  }
  return installation;
}
