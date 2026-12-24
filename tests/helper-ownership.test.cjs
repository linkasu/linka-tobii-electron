const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { chmod, link, lstat, mkdtemp, readFile, rm, symlink, writeFile } = require("node:fs/promises");
const { createConnection, createServer } = require("node:net");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const darwinOnly = { timeout: 10000, skip: process.platform !== "darwin" && "BSD O_EXLOCK requires Darwin" };

function startHelper(socketPath, usbOpenPids, options = {}) {
  const child = spawn(process.execPath, [
    ...(options.foreignUid ? ["--import", pathToFileURL(join(__dirname, "fixtures/foreign-lock-uid.mjs")).href] : []),
    join(__dirname, "../tools/tobiifree-helper/index.mjs"), "--service", "--socket", socketPath
  ], {
    env: {
      ...process.env,
      TOBIIFREE_TEST_HOLD: options.hold || "",
      TOBIIFREE_SDK_MODULE: pathToFileURL(join(__dirname, "fixtures/fake-tobii-sdk.mjs")).href
    },
    stdio: ["ignore", "ignore", "pipe", "ipc"]
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-4096); });
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  const startup = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`helper startup timed out: ${stderr}`)), 3000);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("message", (message) => {
      if (message.type !== "fake-usb-open") return;
      usbOpenPids.push(message.pid);
      clearTimeout(timer);
      resolve({ type: "usb-open" });
    });
    exited.then((result) => {
      clearTimeout(timer);
      resolve({ type: "exit", ...result });
    });
  });
  return {
    child, startup, exited,
    stderr: () => stderr,
    async stop(signal = "SIGTERM") {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
      const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
      child.kill(signal);
      try { await exited; } finally { clearTimeout(timer); }
    }
  };
}

function readStatus(socketPath) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("helper status timed out"));
    }, 3000);
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("error", reject);
    socket.on("close", () => {
      clearTimeout(timer);
      reject(new Error("helper closed connection before status"));
    });
    socket.on("data", (chunk) => {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) {
        const message = JSON.parse(line);
        if (message.type !== "status") continue;
        socket.destroy();
        resolve(message);
      }
    });
  });
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "tobii-owner-"));
  const socketPath = join(directory, "service.sock");
  const helpers = [];
  t.after(async () => {
    for (const helper of helpers.reverse()) await helper.stop();
    await rm(directory, { recursive: true, force: true });
  });
  const usbOpenPids = [];
  return {
    directory, socketPath, usbOpenPids,
    start(options) {
      const helper = startHelper(socketPath, usbOpenPids, options);
      helpers.push(helper);
      return helper;
    }
  };
}

test("second helper cannot replace an existing socket owner or open USB", darwinOnly, async (t) => {
  const { socketPath, usbOpenPids, start } = await fixture(t);
  const first = start();
  assert.equal((await first.startup).type, "usb-open");
  assert.equal((await readStatus(socketPath)).servicePid, first.child.pid);
  const second = start();
  const secondResult = await second.startup;
  const status = await readStatus(socketPath);
  assert.deepEqual({
    listenerPid: status.servicePid,
    usbOpenPids
  }, {
    listenerPid: first.child.pid,
    usbOpenPids: [first.child.pid]
  }, "the first listener must retain ownership and only it may call fromUsb");
  assert.deepEqual(secondResult, { type: "exit", code: 0, signal: null });
  assert.equal(first.child.exitCode, null);
});

test("SIGKILL releases the kernel lock and a new owner recovers the stale socket", darwinOnly, async (t) => {
  const { socketPath, usbOpenPids, start } = await fixture(t);
  const first = start();
  assert.equal((await first.startup).type, "usb-open");
  const lock = await lstat(`${socketPath}.lock`);
  assert.equal(lock.nlink, 1);
  assert.equal(lock.mode & 0o077, 0);
  await first.stop("SIGKILL");
  assert.equal((await lstat(socketPath)).isSocket(), true);
  const next = start();
  assert.equal((await next.startup).type, "usb-open");
  assert.equal((await readStatus(socketPath)).servicePid, next.child.pid);
  assert.deepEqual(usbOpenPids, [first.child.pid, next.child.pid]);
  assert.equal((await lstat(`${socketPath}.lock`)).ino, lock.ino, "lock inode must never be replaced");
  await next.stop();
  await assert.rejects(lstat(socketPath), { code: "ENOENT" });
  assert.equal((await lstat(`${socketPath}.lock`)).ino, lock.ino);
  const afterStop = start();
  assert.equal((await afterStop.startup).type, "usb-open", "normal stop must also release the lock");
});

test("the kernel lock excludes another helper even without a socket pathname", darwinOnly, async (t) => {
  const { socketPath, usbOpenPids, start } = await fixture(t);
  const first = start();
  assert.equal((await first.startup).type, "usb-open");
  await rm(socketPath);
  const contender = start();
  assert.deepEqual(await contender.startup, { type: "exit", code: 0, signal: null });
  assert.deepEqual(usbOpenPids, [first.child.pid], "exclusion must come from the FD lock, not the live socket probe");
});

test("a live legacy listener without a lock is preserved", darwinOnly, async (t) => {
  const { socketPath, usbOpenPids, start } = await fixture(t);
  const legacy = createServer((client) => {
    client.on("error", () => {});
    client.end(`${JSON.stringify({ type: "status", servicePid: process.pid })}\n`);
  });
  await new Promise((resolve, reject) => {
    legacy.once("error", reject);
    legacy.listen(socketPath, resolve);
  });
  t.after(() => new Promise((resolve) => legacy.close(resolve)));
  const inode = (await lstat(socketPath)).ino;
  const helper = start();
  assert.deepEqual(await helper.startup, { type: "exit", code: 0, signal: null });
  assert.equal((await readStatus(socketPath)).servicePid, process.pid);
  assert.equal((await lstat(socketPath)).ino, inode);
  assert.deepEqual(usbOpenPids, []);
});

for (const unsafe of ["symlink", "hardlink", "public-mode", "foreign-uid", "public-parent"]) {
  test(`unsafe ${unsafe} lock path fails closed without USB or socket removal`, darwinOnly, async (t) => {
    const { directory, socketPath, usbOpenPids, start } = await fixture(t);
    const lockPath = `${socketPath}.lock`;
    const target = join(directory, "untouched");
    await writeFile(target, "untouched", { mode: 0o600 });
    await writeFile(socketPath, "not a socket", { mode: 0o600 });
    if (unsafe === "symlink") await symlink(target, lockPath);
    if (unsafe === "hardlink") await link(target, lockPath);
    if (unsafe === "public-mode") await writeFile(lockPath, "", { mode: 0o644 });
    if (unsafe === "public-parent") await chmod(directory, 0o755);
    const helper = start({ foreignUid: unsafe === "foreign-uid" });
    const result = await helper.startup;
    assert.equal(result.type, "exit", helper.stderr());
    assert.equal(result.code, 1, helper.stderr());
    assert.match(helper.stderr(), unsafe === "symlink" ? /ELOOP/ :
      unsafe === "public-parent" ? /private owned directory/ : /Unsafe Tobii service lock file/);
    assert.deepEqual(usbOpenPids, []);
    assert.equal(await readFile(target, "utf8"), "untouched");
    assert.equal(await readFile(socketPath, "utf8"), "not a socket");
    if (unsafe === "public-parent") assert.equal((await lstat(directory)).mode & 0o777, 0o755);
  });
}

test("an existing non-socket path is never removed during stale recovery", darwinOnly, async (t) => {
  const { socketPath, usbOpenPids, start } = await fixture(t);
  await writeFile(socketPath, "not a socket");
  const helper = start();
  const result = await helper.startup;
  assert.equal(result.type, "exit");
  assert.equal(result.code, 1);
  assert.equal(await readFile(socketPath, "utf8"), "not a socket");
  assert.deepEqual(usbOpenPids, []);
});

test("a symlink at the socket path is never followed or removed", darwinOnly, async (t) => {
  const { directory, socketPath, usbOpenPids, start } = await fixture(t);
  const target = join(directory, "untouched");
  await writeFile(target, "untouched");
  await symlink(target, socketPath);
  const helper = start();
  assert.deepEqual(await helper.startup, { type: "exit", code: 1, signal: null });
  assert.equal((await lstat(socketPath)).isSymbolicLink(), true);
  assert.equal(await readFile(target, "utf8"), "untouched");
  assert.deepEqual(usbOpenPids, []);
});

for (const hold of ["open", "close"]) {
  test(`ownership is retained until pending source ${hold} finishes during stop`, darwinOnly, async (t) => {
    const { socketPath, usbOpenPids, start } = await fixture(t);
    const first = start({ hold });
    assert.equal((await first.startup).type, "usb-open");
    const closing = hold === "close"
      ? new Promise((resolve) => first.child.once("message", resolve))
      : undefined;
    const stopping = first.stop();
    if (closing) assert.equal((await closing).type, "fake-usb-close");
    const contender = start();
    assert.deepEqual(await contender.startup, { type: "exit", code: 0, signal: null });
    assert.deepEqual(usbOpenPids, [first.child.pid]);
    first.child.send({ type: "release" });
    await stopping;
    const next = start();
    assert.equal((await next.startup).type, "usb-open");
    assert.equal((await readStatus(socketPath)).servicePid, next.child.pid);
  });
}

test("unsupported service platforms fail explicitly without opening USB", {
  timeout: 10000, skip: process.platform === "darwin" && "unsupported-platform check runs outside Darwin"
}, async (t) => {
  const { usbOpenPids, start } = await fixture(t);
  const helper = start();
  assert.deepEqual(await helper.startup, { type: "exit", code: 1, signal: null });
  assert.match(helper.stderr(), /requires Darwin BSD O_EXLOCK/);
  assert.deepEqual(usbOpenPids, []);
});
