import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rename, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { ApplicationError } from "../application/errors.js";

export const releasePattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
export type UpgradeAction = "check" | "prepare" | "apply" | "rollback";
export interface UpgradeRequest { type: "agda-mcp/upgrade"; token: string; action: UpgradeAction; version?: string }
export interface UpgradeTarget { entrypoint: string; version: string }
interface State { active: UpgradeTarget; previous?: UpgradeTarget }

/** A private upgrade store. npm verifies tarball SRI against the
 * official registry metadata; scripts and user/project npm configuration are disabled. */
export class UpgradeStore {
  constructor(readonly directory: string, readonly initial: UpgradeTarget,
    private readonly npm: (args: string[]) => Promise<string> = args => runNpm([...args, "--cache", path.join(directory, "npm-cache")])) {
    if (!path.isAbsolute(directory)) throw new Error("AGDA_MCP_UPGRADE_DIR must be absolute");
  }
  async lock(): Promise<() => Promise<void>> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const lockPath = path.join(this.directory, "operation.lock");
    try { await mkdir(lockPath); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new ApplicationError("SERVER_BUSY", "Another upgrade owns operation.lock; if its launcher crashed, confirm it exited before removing the lock");
      throw error;
    }
    try { await writeFile(path.join(lockPath, "owner.json"), JSON.stringify({ pid: process.pid }), { mode: 0o600 }); }
    catch (error) { await rm(lockPath, { recursive: true, force: true }); throw error; }
    return () => rm(lockPath, { recursive: true, force: true });
  }
  async state(): Promise<State> {
    try { return JSON.parse(await readFile(path.join(this.directory, "active.json"), "utf8")) as State; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { active: this.initial }; throw error; }
  }
  async check(): Promise<Record<string, unknown>> {
    const version = JSON.parse(await this.npm(["view", "agda-mcp", "version", "--json"])) as string;
    if (!releasePattern.test(version)) throw new Error("Registry did not return a stable release version");
    return { ...(await this.state()), availableVersion: version };
  }
  async prepare(version: string): Promise<UpgradeTarget> {
    if (!releasePattern.test(version)) throw new Error("Use an exact stable release version (for example 0.5.3)");
    const metadata = JSON.parse(await this.npm(["view", `agda-mcp@${version}`, "version", "dist.integrity", "--json"])) as { version: string; "dist.integrity": string };
    if (metadata.version !== version || !/^sha512-[A-Za-z0-9+/]+=*$/.test(metadata["dist.integrity"])) throw new Error("Missing release identity or SHA-512 integrity");
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const target = path.join(await realpath(this.directory), `prepared-${randomUUID()}`);
    try {
      await mkdir(target, { mode: 0o700 });
      await writeFile(path.join(target, "package.json"), JSON.stringify({ name: "agda-mcp-upgrade-target", version: "0.0.0", private: true }), { mode: 0o600 });
      await this.npm(["install", "--prefix", target, "--save-exact", "--ignore-scripts", "--no-audit", "--no-fund", `agda-mcp@${version}`]);
      const lock = JSON.parse(await readFile(path.join(target, "package-lock.json"), "utf8")) as { packages: Record<string, { integrity?: string }> };
      if (lock.packages["node_modules/agda-mcp"]?.integrity !== metadata["dist.integrity"]) throw new Error("Installed release integrity differs from registry metadata");
      const entrypoint = path.join(target, "node_modules/agda-mcp/dist/index.js");
      const pkg = JSON.parse(await readFile(path.join(target, "node_modules/agda-mcp/package.json"), "utf8")) as { name: string; version: string };
      if (pkg.name !== "agda-mcp" || pkg.version !== version) throw new Error("Installed package identity mismatch");
      return { version, entrypoint };
    } catch (error) { await rm(target, { recursive: true, force: true }); throw error; }
  }
  async save(state: State): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const temporary = path.join(this.directory, `active-${randomUUID()}.json`);
    await writeFile(temporary, JSON.stringify(state), { mode: 0o600 });
    await rename(temporary, path.join(this.directory, "active.json"));
  }
}

async function runNpm(args: string[]): Promise<string> {
  // npm rejects loading the same empty file as both user and global config.
  const configuration = await mkdtemp(path.join(tmpdir(), "agda-mcp-npm-"));
  const user = path.join(configuration, "user.npmrc");
  const global = path.join(configuration, "global.npmrc");
  try {
    await writeFile(user, "", { mode: 0o600 });
    await writeFile(global, "", { mode: 0o600 });
    return await new Promise((resolve, reject) => {
      const windowsNpm = path.join(path.dirname(process.execPath), "node_modules/npm/bin/npm-cli.js");
      execFile(process.platform === "win32" ? process.execPath : "npm", [
        ...(process.platform === "win32" ? [windowsNpm] : []), ...args,
        "--registry=https://registry.npmjs.org", `--userconfig=${user}`, `--globalconfig=${global}`], {
        cwd: args[0] === "install" ? args[args.indexOf("--prefix") + 1]! : configuration, timeout: 120_000, maxBuffer: 4 * 1024 * 1024,
        env: { PATH: process.env.PATH, HOME: process.env.HOME, SystemRoot: process.env.SystemRoot },
      }, (error, stdout) => error ? reject(new Error(`npm operation failed: ${error.message}`)) : resolve(stdout));
    });
  } finally { await rm(configuration, { recursive: true, force: true }); }
}

export function upgradeWorker(action: UpgradeAction, version?: string): Promise<Record<string, unknown>> {
  if (!process.send) return Promise.reject(new ApplicationError("UPGRADE_UNAVAILABLE", "Upgrades require the supervised launcher and AGDA_MCP_UPGRADE_DIR"));
  const token = randomUUID();
  return new Promise((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); process.off("message", receive); };
    const receive = (value: unknown) => {
      const reply = value as { type?: string; token?: string; result?: Record<string, unknown>; error?: { code: "SERVER_BUSY" | "UPGRADE_UNAVAILABLE"; message: string } };
      if (reply?.type !== "agda-mcp/upgrade-reply" || reply.token !== token) return;
      cleanup();
      if (reply.result) resolve(reply.result);
      else reject(new ApplicationError(reply.error?.code ?? "UPGRADE_UNAVAILABLE", reply.error?.message ?? "Upgrade failed"));
    };
    const timer = setTimeout(() => { cleanup(); reject(new ApplicationError("UPGRADE_UNAVAILABLE", "Upgrade timed out; check server status before retrying")); }, 300_000);
    process.on("message", receive);
    process.send!({ type: "agda-mcp/upgrade", token, action, ...(version ? { version } : {}) } satisfies UpgradeRequest, error => { if (error) { cleanup(); reject(error); } });
  });
}
