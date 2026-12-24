import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { integrationOptions, discoverIntegrationAgda, diagnosticHost } from "../support/liveAgda.js";
import { discoverModulePlan } from "../../src/discovery/projectResolver.js";
import type { AgdaCommand } from "../../src/protocol/adapter.js";
import { selectAgdaAdapter } from "../../src/protocol/adapters/select.js";

test("a live selected Agda process loads a module into a complete native transcript", async (context) => {
  const fixtureRoot = path.resolve("test/fixtures/agda-2.8.0");
  const modulePath = path.join(fixtureRoot, "Tiny.agda");
  const options = integrationOptions({ workspaceRoots: [fixtureRoot] });
  const installation = await discoverIntegrationAgda(context, options);
  if (installation === undefined) return;

  const plan = await discoverModulePlan(modulePath, options, installation);
  let commandName = "startup";
  const host = diagnosticHost(context)({
    executable: plan.installation.executable,
    launchArguments: plan.launchArguments,
    cwd: plan.projectRoot,
    adapter: selectAgdaAdapter(installation.version),
    policy: plan.commandPolicy,
  });
  try {
    await host.start();
    commandName = "load";
    const result = await host.sendCommand(
      { kind: "load", modulePath: plan.modulePath, arguments: plan.load.arguments },
      { currentFile: plan.modulePath },
      { timeoutMs: 120_000 },
    );

    assert.equal(result.raw.adapter, installation.adapter);
    assert.equal(result.raw.complete, true);
    assert.equal(result.raw.stderr.complete, true);
    assert.deepEqual(result.stdoutFragments, []);
    assert.equal(
      result.raw.events.some(
        (event) =>
          typeof event === "object" &&
          event !== null &&
          "kind" in event &&
          event.kind === "InteractionPoints",
      ),
      true,
    );

    const roundTrip = async (command: AgdaCommand): Promise<void> => {
      commandName = command.kind;
      const commandResult = await host.sendCommand(command, { currentFile: plan.modulePath });
      assert.equal(commandResult.raw.events.length > 0, true, command.kind);
      assert.deepEqual(commandResult.stdoutFragments, [], command.kind);
    };
    await roundTrip({ kind: "metas" });
    await roundTrip({ kind: "goalTypeContext", interactionPoint: 0 });
    await roundTrip({ kind: "constraints" });
    await roundTrip({ kind: "infer", interactionPoint: 0, expression: "x" });
    await roundTrip({ kind: "inferTopLevel", expression: "id" });
    await roundTrip({ kind: "compute", interactionPoint: 0, expression: "x" });
    await roundTrip({ kind: "computeTopLevel", expression: "id" });
    await roundTrip({ kind: "makeCase", interactionPoint: 0, variables: "x" });
    await roundTrip({ kind: "load", modulePath: plan.modulePath, arguments: plan.load.arguments });
    await roundTrip({ kind: "refineOrIntro", interactionPoint: 0, expression: "x" });
    await roundTrip({ kind: "load", modulePath: plan.modulePath, arguments: plan.load.arguments });
    await roundTrip({ kind: "autoOne", interactionPoint: 0 });
  } catch (error: unknown) {
    context.diagnostic(`Agda ${installation.version} failed during ${commandName}`);
    throw error;
  } finally {
    await host.terminate();
  }
});
