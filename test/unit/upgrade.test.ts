import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { UpgradeStore, upgradeWorker } from "../../src/mcp/upgrade.js";

const initial = { entrypoint: "/initial/index.js", version: "0.5.2" };
test("upgrade store accepts exact releases, checks identity/integrity, and persists rollback state", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "upgrade-store-"));
  const calls: string[][] = [];
  let integrity = "sha512-YWJj";
  const store = new UpgradeStore(directory, initial, async args => {
    calls.push(args);
    if (args[0] === "view") return JSON.stringify(args[1] === "agda-mcp" ? "0.5.3" : { version: "0.5.3", "dist.integrity": "sha512-YWJj" });
    const prefix = args[args.indexOf("--prefix") + 1]!;
    await mkdir(path.join(prefix, "node_modules/agda-mcp"), { recursive: true });
    await writeFile(path.join(prefix, "node_modules/agda-mcp/package.json"), JSON.stringify({ name: "agda-mcp", version: "0.5.3" }));
    await writeFile(path.join(prefix, "package-lock.json"), JSON.stringify({ packages: { "node_modules/agda-mcp": { integrity } } }));
    return "";
  });
  try {
    for (const version of ["latest", "^0.5.3", "0.5.3;echo bad", "../foo", "01.5.3", "0.5.3-beta"]) await assert.rejects(store.prepare(version));
    assert.equal(calls.length, 0);
    const unlock = await store.lock();
    await assert.rejects(store.lock(), /Another upgrade/);
    await unlock();
    const unlockAgain = await store.lock();
    await unlockAgain();
    assert.equal((await store.check()).availableVersion, "0.5.3");
    const target = await store.prepare("0.5.3");
    assert.ok(calls.some(args => args.includes("--ignore-scripts")));
    assert.deepEqual((await store.state()).active, initial);
    await store.save({ active: target, previous: initial });
    assert.deepEqual((await store.state()).previous, initial);
    integrity = "sha512-different";
    await assert.rejects(store.prepare("0.5.3"), /integrity differs/);
    assert.deepEqual((await store.state()).active, target);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
test("upgrade requires an absolute store and supervised IPC", async () => {
  assert.throws(() => new UpgradeStore("relative", initial), /absolute/);
  await assert.rejects(upgradeWorker("check"), /supervised/);
});

test("real npm subprocess boundary isolates config, cache and environment", { skip: process.platform === "win32" }, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "upgrade-npm-boundary-"));
  const executable = path.join(directory, "npm");
  const oldPath = process.env.PATH;
  const oldRegistry = process.env.npm_config_registry;
  await writeFile(executable, `#!${process.execPath}
import fs from 'node:fs';import path from 'node:path';import assert from 'node:assert/strict';
const args=process.argv.slice(2);
const user=args.find(x=>x.startsWith('--userconfig=')).split('=')[1];
const global=args.find(x=>x.startsWith('--globalconfig=')).split('=')[1];
assert.notEqual(user,global);assert.equal(fs.readFileSync(user,'utf8'),'');assert.equal(fs.readFileSync(global,'utf8'),'');
assert.ok(args.includes('--registry=https://registry.npmjs.org'));assert.equal(process.env.npm_config_registry,undefined);
assert.ok(args[args.indexOf('--cache')+1].endsWith('npm-cache'));
if(args[0]==='view')console.log(JSON.stringify(args[1]==='agda-mcp'?'0.5.3':{version:'0.5.3','dist.integrity':'sha512-YWJj'}));
else {
 assert.ok(args.includes('--ignore-scripts'));
 const prefix=args[args.indexOf('--prefix')+1];
 assert.equal(fs.realpathSync(process.cwd()),fs.realpathSync(prefix));
 assert.equal(JSON.parse(fs.readFileSync('package.json','utf8')).private,true);
 fs.mkdirSync(path.join(prefix,'node_modules/agda-mcp'),{recursive:true});
 fs.writeFileSync(path.join(prefix,'node_modules/agda-mcp/package.json'),JSON.stringify({name:'agda-mcp',version:'0.5.3'}));
 fs.writeFileSync(path.join(prefix,'package-lock.json'),JSON.stringify({packages:{'node_modules/agda-mcp':{integrity:'sha512-YWJj'}}}));
}
`, { mode: 0o755 });
  process.env.PATH = `${directory}${path.delimiter}${oldPath ?? ""}`;
  process.env.npm_config_registry = "https://unwanted.invalid";
  try {
    const store = new UpgradeStore(path.join(directory, "store"), initial);
    assert.equal((await store.check()).availableVersion, "0.5.3");
    assert.equal((await store.prepare("0.5.3")).version, "0.5.3");
  } finally {
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
    if (oldRegistry === undefined) delete process.env.npm_config_registry; else process.env.npm_config_registry = oldRegistry;
    await rm(directory, { recursive: true, force: true });
  }
});
