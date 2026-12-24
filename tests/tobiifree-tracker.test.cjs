const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { readFileSync, watch } = require("node:fs");
const { mkdtemp, mkdir, readFile, readdir, rename, rm, writeFile } = require("node:fs/promises");
const { stripTypeScriptTypes } = require("node:module");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

// Exercise source without rebuilding the generated dist files.
const source = stripTypeScriptTypes(readFileSync(join(__dirname, "../src/main/TobiiFreeTrackerProcess.ts"), "utf8"))
  .replace(/import \{([^}]+)\} from "([^"]+)";/g, "const {$1} = require('$2');")
  .replace("export class TobiiFreeTrackerProcess", "class TobiiFreeTrackerProcess");

function setup(userData, options = {}, dependencies = {}) {
  const warnings = [];
  const watchers = [];
  const watchOptions = [];
  const display = {
    bounds: { x: 0, y: 0, width: 1000, height: 800 },
    workArea: { x: 0, y: 0, width: 1000, height: 800 },
    scaleFactor: 1
  };
  class Socket extends EventEmitter {
    setEncoding() {}
    connect() {}
    destroy() {}
  }
  const exports = {};
  vm.runInNewContext(`${source}\nexports.Tracker = TobiiFreeTrackerProcess;`, {
    exports, process, Buffer, Error, setTimeout, clearTimeout,
    console: { warn: (...args) => warnings.push(args) },
    require: (name) => {
      if (name === "electron") return {
        app: { getPath: () => userData },
        screen: { getPrimaryDisplay: () => display, getDisplayMatching: () => display }
      };
      if (name === "net") return { Socket };
      if (name === "fs") return { watch: (...args) => {
        watchOptions.push(args[1]);
        const watcher = watch(...args);
        watchers.push(watcher);
        return watcher;
      } };
      if (dependencies[name]) return dependencies[name];
      if (name === "./resolvePackageExtraResource") return { resolvePackageExtraResource: () => "" };
      return require(name);
    }
  });
  return { tracker: new exports.Tracker(options), warnings, watchers, watchOptions, display };
}

test("ECONNREFUSED never unlinks the shared service socket", (t) => {
  const removed = [];
  const { tracker } = setup("/unused", {}, {
    "fs/promises": {
      ...require("node:fs/promises"),
      rm: async (...args) => { removed.push(args); }
    }
  });
  t.after(() => tracker.destroy());
  tracker.startService = () => {};
  tracker.socket.emit("error", Object.assign(new Error("refused"), { code: "ECONNREFUSED" }));
  assert.deepEqual(removed, []);
});

for (const shared of [false, true]) {
  test(`calibration load/save uses ${shared ? "explicit shared directory" : "userData by default"}`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "tobiifree-test-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const userData = join(root, "agent");
    const directory = shared ? join(root, "shared", "calibration") : userData;
    await mkdir(userData);
    await writeFile(join(userData, "preferences.json"), '{"agent":true}');
    const { tracker, warnings } = setup(userData, shared ? { calibrationDirectory: directory } : {});
    t.after(() => tracker.destroy());
    const blob = Buffer.from("hardware calibration");
    const commands = [];
    tracker.sendCommand = async (command, payload) => {
      commands.push({ command, payload });
      if (command === "calibration.finish") return blob.toString("base64");
    };
    tracker.calibrationSamples = [
      { raw: { x: 0.1, y: 0.1 }, target: { x: 0.2, y: 0.2 } },
      { raw: { x: 0.7, y: 0.7 }, target: { x: 0.8, y: 0.8 } }
    ];
    await tracker.finishCalibration();
    assert.deepEqual(await readFile(join(directory, "tobiifree-calibration.bin")), blob);
    const calibration = await readFile(join(directory, "tobiifree-software-calibration.json"), "utf8");
    assert.equal(JSON.parse(calibration).version, 2);
    tracker.softwareCalibration = undefined;
    assert.equal(await tracker.applySavedCalibration(), true);
    assert.equal(JSON.stringify(tracker.softwareCalibration), JSON.stringify(JSON.parse(calibration)));
    assert.equal(commands.at(-1).command, "calibration.apply");
    assert.equal(commands.at(-1).payload.blobBase64, blob.toString("base64"));
    assert.equal(await readFile(join(userData, "preferences.json"), "utf8"), '{"agent":true}');
    if (shared) assert.deepEqual(await readdir(userData), ["preferences.json"]);
    tracker.setScreenRect(0, 0, 1000, 800);
    await tracker.applySavedCalibration();
    assert.equal(tracker.softwareCalibration, undefined, "controller still rejects a different screenRect");
    assert.ok(warnings.every((args) => args.length === 1), "controller calibration diagnostics must not leak coordinates");
  });
}

test("periodic gaze samples require explicit debug opt-in and stop when disabled", (t) => {
  const { tracker, warnings } = setup("/unused");
  t.after(() => tracker.destroy());
  const gaze = [];
  tracker.on("gaze", (point) => gaze.push(point));
  for (let i = 0; i < 120; i++) tracker.onGaze("0.25,0.75");
  const samples = () => warnings.filter(([message]) => message === "[tobiifree-helper] gaze sample");
  assert.equal(samples().length, 0);
  assert.equal(gaze.length, 120);
  tracker.setDebugEnabled(true);
  for (let i = 0; i < 120; i++) tracker.onGaze("0.25,0.75");
  assert.equal(samples().length, 1);
  assert.equal(samples()[0][1].raw.x, 0.25);
  assert.equal(samples()[0][1].normalized.y, 0.75);
  tracker.setDebugEnabled(false);
  for (let i = 0; i < 120; i++) tracker.onGaze("0.25,0.75");
  assert.equal(samples().length, 1);
});

async function observerFixture(t, dependencies) {
  const directory = await mkdtemp(join(tmpdir(), "tobiifree-observer-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fixture = setup(directory, { observeOnly: true }, dependencies);
  t.after(() => fixture.tracker.destroy());
  fixture.tracker.setScreenRect(0, 0, 1000, 800);
  const calibration = {
    version: 2, x: { a: 0.8, b: 0.1 }, y: { a: 0.6, b: 0.2 },
    samples: [{ raw: { x: 0.123, y: 0.456 }, target: { x: 0.2, y: 0.3 } }],
    context: {
      display: fixture.display,
      screenRect: { x: 100, y: 80, width: 500, height: 400 }
    }
  };
  return { ...fixture, directory, calibration };
}

test("observer rejects mutations and never sends hardware calibration commands", async (t) => {
  const { tracker, directory, calibration } = await observerFixture(t);
  const commands = [];
  tracker.sendCommand = async (command) => commands.push(command);
  await writeFile(join(directory, "tobiifree-software-calibration.json"), JSON.stringify(calibration));
  await writeFile(join(directory, "tobiifree-calibration.bin"), "hardware");
  assert.equal(await tracker.applySavedCalibration(), true);
  let autoApplyCalls = 0;
  tracker.applySavedCalibration = async () => { autoApplyCalls++; };
  tracker.onJsonLine(JSON.stringify({ type: "status", state: "tracking", deviceFound: true }));
  assert.equal(autoApplyCalls, 0);
  for (const method of ["startCalibration", "addCalibrationPoint", "finishCalibration"]) {
    await assert.rejects(async () => tracker[method](0.5, 0.5), /observe.only/i);
  }
  assert.throws(() => tracker.restartService(), /observe.only/i);
  assert.deepEqual(commands, []);
  tracker.onGaze("0.3,0.6", Date.now());
  assert.equal(tracker.recentGazePoints.length, 0);
  assert.equal(tracker.calibrationSamples.length, 0);
  assert.equal(tracker.softwareCalibration.samples.length, 0);
  assert.equal(await readFile(join(directory, "tobiifree-calibration.bin"), "utf8"), "hardware");
});

test("observer maps saved window calibration to fullscreen DIP without coordinate logs", async (t) => {
  const { tracker, directory, calibration, warnings } = await observerFixture(t);
  await writeFile(join(directory, "tobiifree-software-calibration.json"), JSON.stringify(calibration));
  assert.equal(await tracker.applySavedCalibration(), true);
  tracker.setScaleFactor(2);
  const points = [];
  tracker.on("gaze", (point) => points.push(point));
  tracker.onGaze("0.5,0.5", Date.now());
  assert.equal(points[0].x, 350);
  assert.equal(points[0].y, 280);
  assert.ok(warnings.every((args) => args.length === 1), "default diagnostics must not include coordinate payloads");
  tracker.setDebugEnabled(true);
  await tracker.applySavedCalibration();
  assert.ok(warnings.some(([message, payload]) => message.includes("calibration loaded") && payload));
});

test("observer watches actual file updates and reloads after screenRect changes, then closes watcher", async (t) => {
  const { tracker, directory, calibration, watchers, watchOptions } = await observerFixture(t);
  const file = join(directory, "tobiifree-software-calibration.json");
  await writeFile(file, JSON.stringify(calibration));
  await tracker.applySavedCalibration();
  assert.equal(watchers.length, 1);
  assert.equal(watchOptions[0].persistent, false);
  const reload = tracker.loadSoftwareCalibration.bind(tracker);
  let checkReload = () => {};
  tracker.loadSoftwareCalibration = async () => { await reload(); checkReload(); };
  function waitForReload(predicate) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("calibration reload did not reach expected state")), 3000);
      t.after(() => clearTimeout(timer));
      checkReload = () => {
        if (predicate()) { clearTimeout(timer); resolve(); }
      };
    });
  }
  const reloaded = waitForReload(() => tracker.softwareCalibration?.x.b === 0.25);
  calibration.x.b = 0.3;
  await writeFile(file, JSON.stringify(calibration));
  await reloaded;
  assert.equal(tracker.softwareCalibration.x.b, 0.25);
  const screenReloaded = waitForReload(() => tracker.softwareCalibration?.x.b === 0.3);
  tracker.setScreenRect(100, 80, 500, 400);
  await screenReloaded;
  assert.equal(tracker.softwareCalibration.x.b, 0.3);
  const replaced = waitForReload(() => tracker.softwareCalibration?.x.b === 0.4);
  calibration.x.b = 0.4;
  await writeFile(`${file}.tmp`, JSON.stringify(calibration));
  await rename(`${file}.tmp`, file);
  await replaced;
  assert.equal(tracker.softwareCalibration.x.b, 0.4);
  const removed = waitForReload(() => tracker.softwareCalibration === undefined);
  await rm(file);
  await removed;
  assert.equal(tracker.softwareCalibration, undefined);
  const closed = new Promise((resolve) => watchers[0].once("close", resolve));
  tracker.destroy();
  await closed;
});

test("observer rejects incompatible displays and invalid affine or rectangles", async (t) => {
  const { tracker, directory, calibration } = await observerFixture(t);
  const file = join(directory, "tobiifree-software-calibration.json");
  for (const mutate of [
    (value) => { value.context.display.scaleFactor = 2; },
    (value) => { value.context.display.bounds.x = 100; },
    (value) => { value.context.display.workArea.height = 700; },
    (value) => { value.context.screenRect.width = 0; },
    (value) => { value.context.screenRect.height = -1; },
    (value) => { value.context.screenRect.x = null; },
    (value) => { value.x.a = null; },
    (value) => { value.y.b = "NaN"; },
    (value) => { value.context = {}; }
  ]) {
    await writeFile(file, JSON.stringify(calibration));
    assert.equal(await tracker.applySavedCalibration(), true);
    const invalid = structuredClone(calibration);
    mutate(invalid);
    await writeFile(file, JSON.stringify(invalid));
    assert.equal(await tracker.applySavedCalibration(), false);
    assert.equal(tracker.softwareCalibration, undefined);
  }
  await writeFile(file, JSON.stringify(calibration));
  tracker.setScreenRect(0, 0, 0, 800);
  assert.equal(await tracker.applySavedCalibration(), false);
  tracker.setScreenRect(0, 0, 1000, Infinity);
  assert.equal(await tracker.applySavedCalibration(), false);
  tracker.setScreenRect(0, 0, 1e-300, 800);
  calibration.x.a = 1e308;
  await writeFile(file, JSON.stringify(calibration));
  assert.equal(await tracker.applySavedCalibration(), false, "finite inputs must not overflow the transformed affine");
});

test("older observer loads and pending loads after destroy cannot replace state", async (t) => {
  const pending = [];
  const dependencies = { "fs/promises": {
    ...require("node:fs/promises"),
    readFile: () => new Promise((resolve) => pending.push(resolve))
  } };
  const { tracker, calibration } = await observerFixture(t, dependencies);
  const older = tracker.loadSoftwareCalibration();
  const newer = tracker.loadSoftwareCalibration();
  let olderFinished = false;
  older.then(() => { olderFinished = true; });
  pending.at(-2)(JSON.stringify(calibration));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(olderFinished, false, "superseded callers must wait for the newest load");
  const updated = structuredClone(calibration);
  updated.x.b = 0.3;
  pending.at(-1)(JSON.stringify(updated));
  await newer;
  await older;
  assert.equal(tracker.softwareCalibration.x.b, 0.25);
  const afterDestroy = tracker.loadSoftwareCalibration();
  tracker.destroy();
  pending.at(-1)(JSON.stringify(calibration));
  await afterDestroy;
  assert.equal(tracker.softwareCalibration.x.b, 0.25);
});

test("observer preserves stale helper timestamps and rejects missing or invalid timestamps", async (t) => {
  const { tracker } = await observerFixture(t);
  const points = [];
  tracker.on("gaze", (point) => points.push(point));
  const stale = Date.now() - 60000;
  const frame = { type: "gaze", x: 0.25, y: 0.75, timestamp: stale };
  tracker.onSocketData(`${JSON.stringify(frame)}\n`);
  assert.equal(points.length, 1);
  assert.equal(points[0].valid, true);
  assert.equal(points[0].timestamp, stale);
  assert.equal(tracker.getStatus().lastGazeAt, stale);
  let exits = 0;
  tracker.on("exit", () => exits++);
  for (const timestamp of [undefined, null, "123", "NaN", NaN, Infinity]) {
    tracker.currentIndex = 0;
    tracker.onSocketData(`${JSON.stringify({ ...frame, timestamp })}\n`);
  }
  tracker.currentIndex = 0;
  tracker.onSocketData("gaze:0.25,0.75\n");
  assert.equal(points.length, 1, "invalid timestamp must not emit a fresh valid gaze point");
  assert.equal(exits, 7);
  assert.equal(tracker.getStatus().lastGazeAt, stale);
});
