const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { createRequire, stripTypeScriptTypes } = require("node:module");
const { join } = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const source = stripTypeScriptTypes(readFileSync(join(__dirname, "../src/main/NativeTobiiTrackerProcess.ts"), "utf8"))
  .replace(/import \{([^}]+)\} from "([^"]+)";/g, "const {$1} = require('$2');")
  .replace("export class NativeTobiiTrackerProcess", "class NativeTobiiTrackerProcess");

for (const location of ["src/main/NativeTobiiTrackerProcess.ts", "dist/main/NativeTobiiTrackerProcess.js"]) {
  test(`public native adapter loads the internal addon relative to ${location}`, () => {
    const filename = join(__dirname, "..", location);
    const exports = {};
    const requests = [];
    let destroyed = 0;
    vm.runInNewContext(`${source}\nexports.Tracker = NativeTobiiTrackerProcess;`, {
      exports, __filename: filename,
      require: (name) => {
        if (name === "electron") return { app: { getPath: () => "/unused" } };
        if (name === "module") return { createRequire: (base) => {
          assert.equal(base, filename);
          const scopedRequire = createRequire(base);
          return (specifier) => {
            requests.push(specifier);
            assert.equal(specifier, "../../native/tobiifree-native");
            assert.equal(scopedRequire.resolve(specifier), join(__dirname, "../native/tobiifree-native/index.js"));
            return { NativeTobiiTracker: class { destroy() { destroyed++; } } };
          };
        } };
        return require(name);
      }
    });
    const adapter = new exports.Tracker();
    adapter.destroy();
    assert.deepEqual(requests, ["../../native/tobiifree-native"]);
    assert.equal(destroyed, 1);
  });
}
