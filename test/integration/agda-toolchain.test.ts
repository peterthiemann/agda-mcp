import assert from "node:assert/strict";
import test from "node:test";

import { integrationOptions, discoverIntegrationAgda } from "../support/liveAgda.js";

test("detects the selected Agda integration version when available", async (context) => {
  const installation = await discoverIntegrationAgda(context, integrationOptions());
  if (installation === undefined) return;

  assert.match(installation.version, /^2\.[89]\.0(?:-[0-9a-f]{7,40})?$/);
  assert.equal(installation.adapter, `agda-${installation.version.split("-")[0]}`);
  assert.equal(installation.compatibility, "supported");
  assert.equal(installation.warnings.length, 0);
  assert.match(installation.executable, /agda/u);
  assert.equal(installation.applicationDirectory.startsWith("/"), true);
  assert.equal(installation.dataDirectory.startsWith("/"), true);
});
