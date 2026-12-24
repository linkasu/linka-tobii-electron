const assert = require("node:assert/strict");
const { existsSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");

test("native addon is explicit opt-in with dev-only build tools and a declared runtime loader", () => {
  const metadata = JSON.parse(readFileSync(join(__dirname, "../package.json"), "utf8"));
  assert.ok(Object.values(metadata.optionalDependencies || {}).every((value) => !value.startsWith("file:")));
  assert.equal(metadata.optionalDependencies?.["@linka/tobiifree-native"], undefined);
  for (const [name, version] of [["node-gyp", "^11.5.0"], ["node-addon-api", ">=1.7.2 <9"]]) {
    assert.equal(metadata.dependencies[name], undefined);
    assert.equal(metadata.devDependencies[name], version);
  }
  assert.equal(metadata.dependencies["node-gyp-build"], "^4.8.4");
  assert.equal(metadata.scripts["native:build"], "npm --prefix native/tobiifree-native run build");
  assert.equal(metadata.scripts["native:test-load"], "npm --prefix native/tobiifree-native run test:load");
  assert.ok(readFileSync(join(__dirname, "../native/tobiifree-native/src/addon.cc")).length);
});

test("source lock keeps native build tools development-only", {
  // npm intentionally omits package-lock.json from published packages; source CI owns this check.
  skip: !existsSync(join(__dirname, "../package-lock.json")) && "npm package has no source lock"
}, () => {
  const lock = JSON.parse(readFileSync(join(__dirname, "../package-lock.json"), "utf8"));
  for (const [name, version] of [["node-gyp", "^11.5.0"], ["node-addon-api", ">=1.7.2 <9"]])
    assert.equal(lock.packages[""].devDependencies[name], version);
  for (const name of ["node-gyp", "make-fetch-happen", "cacache", "glob", "tar"])
    assert.equal(lock.packages[`node_modules/${name}`].dev, true, `${name} must not enter the runtime build chain`);
  assert.equal(lock.packages[""].dependencies["node-gyp-build"], "^4.8.4");
  assert.equal(lock.packages["node_modules/@linka/tobiifree-native"], undefined);
});
