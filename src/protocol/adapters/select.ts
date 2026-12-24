import type { AgdaProtocolAdapter } from "../adapter.js";
import { agda280Adapter, createAgdaAdapter } from "./agda-2.8.0.js";

// Both released versions pass the complete integration suite. Other versions
// retain the baseline codec but remain unverified.
const agda290Adapter = createAgdaAdapter("2.9.0", "Cmd_constraints AsIs", true);

export function supportedAgdaRelease(version: string): "2.8.0" | "2.9.0" | undefined {
  // Official release binaries may append their source commit to --numeric-version.
  const release = /^(2\.[89]\.0)(?:-[0-9a-f]{7,40})?$/.exec(version)?.[1];
  return release === "2.8.0" || release === "2.9.0" ? release : undefined;
}

export function selectAgdaAdapter(version: string): AgdaProtocolAdapter {
  return supportedAgdaRelease(version) === "2.9.0" ? agda290Adapter : agda280Adapter;
}
