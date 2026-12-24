# Install and update the Agda MCP plugin

## Prerequisites

Use a local Agent Plugins-compatible host with stdio MCP and Agent Skills support.
Install Node.js 22+ (including `npx`) and Agda separately; Agda 2.8.0 and 2.9.0
are verified against the complete integration suite and reported as `supported`
in agda-mcp 0.5.2. Agda libraries remain managed by your Agda setup.
The plugin downloads `agda-mcp@0.5.3` from npm on first use; it does not bundle
Node, Agda, the standard library, or the server's npm dependency tree. Internet
access and npm registry access are needed to populate the npm cache.

For development versions not yet published to npm, use the local tarball
checks below before distributing a plugin with a new version pin.

The portable plugin's `mcp.json` launches the server with:

```sh
npx --yes agda-mcp@0.5.3 --dynamic-workspaces
```

The npm version is pinned, rather than following `latest`; npm resolves its
transitive dependencies. This is not a fully locked offline distribution. For
a reliable machine-local Codex launcher that bypasses npm executable lookup,
use the dedicated installation below instead of the portable `npx` command.
The server defaults to previews; the skill prefers explicit `apply:true` for
incremental proof development and `apply:false` for requested previews.

## `install && pin`: reliable Codex launcher

Install the exact release into a dedicated directory outside your source
checkouts. These commands use a POSIX shell and do not replace a global
`agda-mcp` installation:

```sh
agda_mcp_install="$HOME/.codex/mcp/agda-mcp-0.5.3"
npm install --prefix "$agda_mcp_install" --ignore-scripts --no-audit --no-fund \
  --save-exact agda-mcp@0.5.3

command -v node
node "$agda_mcp_install/node_modules/agda-mcp/dist/index.js" --version
# Expected: 0.5.3
```

The dedicated directory contains `package.json`, `package-lock.json`, and
`node_modules`. Retain its lockfile; `npm ci --prefix "$agda_mcp_install"`
reinstalls its locked dependency tree. Internet access is needed for an initial
install or reinstall unless the required packages are already cached.

In `~/.codex/config.toml`, edit the existing Agda entry (or add it if absent).
Use the absolute Node.js executable path printed above and the absolute path
to the installed entry point; replace the placeholders rather than pasting them
literally. Do not put `$HOME` or `~` in these TOML strings: they are not shell
commands and should not rely on shell expansion.

```toml
[mcp_servers.agda]
command = "/absolute/path/to/node"
args = [
  "/absolute/path/to/.codex/mcp/agda-mcp-0.5.3/node_modules/agda-mcp/dist/index.js",
  "--dynamic-workspaces",
]
```

Keep existing environment settings and other server entries. If you already
use `--apply-edits`, retain that argument to preserve your mutation policy;
otherwise the default remains preview-only. A client using JSON configuration
can use the same `command` and `args` in its Agda server entry. Avoid enabling
both this entry and a plugin-provided Agda connection at once.

This starts the installed JavaScript file directly with Node, so neither the
project's package metadata nor an older `agda-mcp` on PATH selects the server
executable. Keep these absolute paths as local configuration; the distributable
plugin retains its portable npm launcher.

### `diagnose`: an old executable despite an npm version pin

`npx` / `npm exec` uses the current project and available executables when
resolving a command; see [npm's command-resolution documentation](https://docs.npmjs.com/cli/v11/commands/npm-exec/).
In a source checkout whose `package.json` already matched the requested version,
we observed `npx --yes agda-mcp@0.5.1` run an older global
`/usr/local/bin/agda-mcp` instead. A pinned command line alone therefore does not
prove which executable actually ran. The dedicated direct-Node launcher above
avoids that lookup entirely; no global uninstall or npm cache deletion is needed.

Verify the installation using the absolute entry point's `--version`, then
verify the host's live connection separately. The MCP initialization/discovery
server version (where exposed by the host) should be `0.5.3`;
`agda_server_info` reports the Agda version and adapter, not the server package
version. With Agda 2.9.0 it should report `version: "2.9.0"`,
`adapter: "agda-2.9.0"`, and `compatibility: "supported"` on 0.5.3. Earlier
0.5.1 reports `unverified` for that Agda version. If it still reports
`agda-2.8.0`, the live connection has not picked up the intended server.

Configuration changes apply to newly launched MCP processes, not an already
connected process. Use a connection refresh/reload action if your host provides
one; the available controls depend on the app version, and a Restart button is
not always present. Closing a window or reopening the app may leave its
background MCP host running. After refreshing the connection or opening a fresh
local chat, repeat the live check rather than assuming it reloaded.
Version 0.5.2 adds
[`agda_restart`](README.md#restarting-sessions-or-the-server) with explicit
`scope: "agda"` (reset sessions/reprobe Agda) and `scope: "server"` (replace
the supervised MCP worker without dropping the connection). The default
direct-Node or npm CLI launcher starts the supervisor automatically. Both scopes require idle work and invalidate
all handles, so reload modules afterward. Full restart reloads code at the
existing entry-point path; a new installation path or Codex launcher change
still requires the host to refresh its connection.

## `unpack && install`

Verify the release checksum, then extract the archive into a stable location:

```sh
shasum -a 256 -c agda-mcp-plugin-0.5.3.zip.sha256
unzip agda-mcp-plugin-0.5.3.zip -d ./plugins
```

The resulting `./plugins/agda-mcp-plugin` contains root `plugin.json`,
`mcp.json`, `skills/`, this document, and the license. Install that folder using
your host's local-plugin mechanism. Portable hosts discover skills from
`skills/` and stdio servers from `mcp.json`; no checkout paths are embedded.

For Codex local marketplace installation, place the extracted folder at
`<project>/plugins/agda-mcp-plugin`. Add the following entry to the project's
`.agents/plugins/marketplace.json` (merge it with an existing catalog rather
than replacing other entries):

```json
{
  "name": "agda-local",
  "plugins": [
    {
      "name": "agda-mcp",
      "source": { "source": "local", "path": "./plugins/agda-mcp-plugin" },
      "policy": { "installation": "AVAILABLE", "authentication": "ON_INSTALL" },
      "category": "Productivity"
    }
  ]
}
```

Paths resolve from the project root. Restart the desktop app, choose the
`agda-local` marketplace in the Plugins Directory, and install/enable `agda-mcp`.
Use a fresh local chat for the acceptance checks below. A duplicate existing
Agda MCP connection should be disabled to avoid selecting a different server.
The package preparation commands do not modify personal host configuration.

This npm-launch package is intended for manual/local distribution. Public
OpenAI desktop-only submission has separate partner eligibility and packaging
requirements, including bundling the server and its dependencies; this archive
has not been submitted or certified for that channel.

## `configure`

`--dynamic-workspaces` lets each load select an absolute workspace root and
module file. It permits targeting any path accessible to the server process;
use it with a trusted local client. For a fixed allowlist, remove that flag in
the installed `mcp.json` and set the server entry's `env.AGDA_MCP_OPTIONS` to a
JSON string such as:

```json
{"workspaceRoots":["/absolute/path/to/project"]}
```

If Agda is not on the host process's PATH, include `agdaExecutable` in that same
JSON object. For example, the entire entry's environment field could be:

```json
{
  "AGDA_MCP_OPTIONS": "{\"workspaceRoots\":[\"/absolute/path/to/project\"],\"agdaExecutable\":\"/absolute/path/to/agda\"}"
}
```

Do not ship these machine-specific paths in a release. Keep a copy of local
overrides outside the installed cache; reapply them after an update and restart
the MCP connection. Project `.agda-lib` files supply normal project settings.

## `smoke`: acceptance checks

Ask the host to use `$agda-proof` on a disposable Agda module. Verify that
`agda_server_info` reports the expected Agda version, adapter, and policies; load with
absolute module/root paths and inspect a hole's context. Request a preview and
confirm disk stays unchanged. Then request a refinement: it should use
`apply:true`, return fresh goals, and report checked/applied separately.
Also try an untagged Agda request to check automatic skill selection in your
host. A Lean proof or TypeScript server-development request should not activate
this skill. Tool transport smoke testing alone does not measure host routing.

## `update && restart`

A plugin update is explicit; an installed pin does not follow new npm versions.
Obtain a new archive and checksum, verify and unpack into a new versioned
folder, then update the marketplace's source path (or replace the old local
source folder after backing up local overrides). Refresh/reinstall the plugin
through the host, restart the desktop app/MCP connection, and run the acceptance
checks in a fresh chat. To roll back, select the previous verified archive and
restart; reload modules rather than reusing old handles.

For a dedicated Codex installation, install the next exact release into a new
versioned directory using `install && pin` above, check its absolute entry point
with `--version`, then change the configured entry-point path. Retain the old
directory for rollback. Refresh the actual MCP connection and verify its live
adapter before resuming proof edits; selecting the old entry-point path rolls
back the launcher without changing global packages.

For maintainers, prepare the next version in `package.json`, `package-lock.json`,
`src/version.ts`, `plugin.json`, and `mcp.json` together. Keep these installation
examples in sync. Publish that npm version before distributing the pinned plugin
for normal installation. Run the commands below from the matching repository
checkout; the extracted plugin and installed npm package do not include the
Makefile or development scripts. Packaging helpers require Make and Python 3.9+
in addition to the Node/npm and Agda prerequisites. Review the skill contract against the
new server, run skill-creator validation and the behavioral prompts in
`docs/agent-skill-validation.md`, then:

```sh
make check-plugin
make pack-plugin
make smoke-plugin
```

`pack-plugin` stages an allowlisted payload under `.plugin-build/`, emits a ZIP
with stable file ordering/timestamps, and writes a SHA-256 sidecar. `smoke-plugin`
starts the pinned command from an extracted archive in a temporary directory,
verifies tools and skill resources, and exercises a preview and an applied
refinement on temporary proofs with both legacy and modern clients. It requires Node/npm, Agda, and registry access/cache. It never installs
the plugin globally. Distribute the ZIP and checksum together. Server npm
releases remain governed by the existing repository release workflow.

## Server-side skill discovery

The server npm package contains the same `skills/agda-proof` directory as the
plugin. `skills/list` and `skills/get` return metadata and complete file digests;
`resources/read` serves those bundled bytes using `skill://agda-proof/...` URIs.
This works without an Agda installation or an active module. Restart the server
after a skill update to obtain a new consistent catalog snapshot.

The same executable supports MCP 2026-07-28 and legacy initialization-based
clients. Modern clients attach per-request protocol and capability metadata;
legacy clients keep their `initialize` handshake. There is no extra startup
flag. A modern client may discover the server without initializing. Responses
use the appropriate wire format for the connection's selected era; both eras
expose the same skill and Agda operations.

When client workspace roots are needed, modern clients fulfil an
`input_required` roots request and retry the original operation. Legacy roots
requests are unchanged. The plugin's `--dynamic-workspaces` command lets load
requests choose workspace roots explicitly. Protocol version/capability metadata
is checked independently on modern requests. Progress remains request-scoped;
modern deferred-job completion notices use stderr instead of unsolicited MCP
notifications.

The plugin's local skill directory remains available to hosts that do not
consume server-side skill discovery. Resource reads alone do not activate a
skill; activation and any required approval are handled by the host. Keep
plugin and server skill origins distinct.

## `pack && smoke`: testing an unreleased server

From the matching repository checkout, build the server before creating its npm
tarball (the explicit ignore-scripts below avoids rerunning the release prepack
pipeline):

```sh
npm ci
npm run typecheck
npm run test:all
npm run build
npm run test:package
make pack-plugin
npm pack --ignore-scripts --pack-destination .plugin-build
python3 scripts/smoke-plugin.py .plugin-build/agda-mcp-plugin-0.5.3.zip --server-package .plugin-build/agda-mcp-0.5.3.tgz
python3 scripts/smoke-plugin.py .plugin-build/agda-mcp-plugin-0.5.3.zip --server-package .plugin-build/agda-mcp-0.5.3.tgz --modern
```

The explicit `--server-package` override tests the local tarball with npm exec;
it does not change the archived pinned command. Without that option the smoke
test runs the registry pin, which requires 0.5.3 to have been published. The
legacy and modern checks verify discovered file digests, supporting resource reads, and a temporary
proof's preview/apply workflow. Publishing remains an explicit release action.

## Format and host references

- [Portable plugin structure and local marketplaces](https://developers.openai.com/plugins/build/plugins)
- [OpenAI desktop-only submission requirements](https://developers.openai.com/plugins/deploy/desktop-only)
- [MCP Skills extension](https://skills.extensions.modelcontextprotocol.io/specification/stable/skills)

## Opt-in stable upgrade launcher

The upgrade protocol is available since 0.5.3. Install that release into a
stable bootstrap directory; published 0.5.2 cannot bootstrap this feature:

```sh
agda_mcp_launcher="$HOME/.codex/mcp/agda-mcp-launcher"
npm install --prefix "$agda_mcp_launcher" --ignore-scripts --no-audit --no-fund \
  --save-exact agda-mcp@0.5.3
node "$agda_mcp_launcher/node_modules/agda-mcp/dist/index.js" --version
# Expected: 0.5.3
```
Point Codex directly at that installation and opt in with an absolute private
store path (replace all placeholders):

```toml
[mcp_servers.agda]
command = "/absolute/path/to/node"
args = ["/absolute/path/to/agda-mcp-launcher/node_modules/agda-mcp/dist/index.js", "--dynamic-workspaces"]
env = { AGDA_MCP_UPGRADE_DIR = "/absolute/path/to/agda-mcp-releases" }
```

Retain existing flags and environment settings. Keep the bootstrap installation
and its Node executable in place. Refresh the host connection once after this
migration; thereafter the bootstrap supervisor reads its atomic `active.json`
selection at startup. The launcher path stays fixed as workers upgrade. The
`--version` flag reports the bootstrap package; check the MCP negotiation
metadata or upgrade receipt for the active worker version.

Use the [check → prepare → apply workflow](README.md#upgrading-through-mcp).
Node and npm must be available to the supervisor; the npm subprocess uses the
official HTTPS registry, ignores user/project npm configuration, and disables
install scripts. It does not update global npm packages or Agda. The store
must be writable only by your user. Share a store only among launchers with the
same bootstrap installation. Operations take an exclusive `operation.lock`;
a stale lock after a crash requires checking `operation.lock/owner.json` and
confirming that its owning launcher has exited before removing it. An already-running chat stays on its current worker
when another chat upgrades.

Retain the bootstrap, active and previous installations for rollback. Other
prepared directories are not automatically deleted; remove unused ones only
when no live launcher uses them. If a selected worker can no longer start,
stop affected launchers, back up then remove `active.json`, and reconnect to
fall back to the bootstrap installation. A supervisor crash still requires
host reconnection. These tools do not change Codex configuration or upgrade
the supervisor binary itself.
