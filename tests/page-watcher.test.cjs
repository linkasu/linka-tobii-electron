const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { test } = require("node:test");
const vm = require("node:vm");
const path = require("node:path");
const { createHash } = require("node:crypto");

const renderer = readFileSync(require.resolve("../dist/renderer/PageWatcher.js"), "utf8");

test("unchanged embedded WASM ships its pinned corresponding source", () => {
  const sdk = path.resolve(__dirname, "../tools/tobiifree-sdk");
  const source = path.join(sdk, "corresponding-source");
  const provenance = JSON.parse(readFileSync(path.join(source, "PROVENANCE.json"), "utf8"));
  const sha256 = (data) => createHash("sha256").update(data).digest("hex");
  assert.equal(provenance.revision, "713af3760650254947b5999785a1199d0dd38129");
  const expected = "1e9984cea6b5a142b48a0d2b8867d7418903252b1d3c95201247af1503ffaaa0";
  for (const file of ["src/wasm-bundle.ts", "dist/wasm-bundle.js"]) {
    const text = readFileSync(path.join(sdk, file), "utf8");
    const encoded = text.match(/const BASE64 = '([^']+)'/);
    assert.ok(encoded, file);
    const binary = Buffer.from(encoded[1], "base64");
    assert.equal(binary.length, 644600);
    assert.equal(sha256(binary), expected);
    if (file.startsWith("src/")) assert.equal(sha256(text), provenance.bundle_sha256);
  }
  for (const file of provenance.files) {
    assert.equal(sha256(readFileSync(path.join(source, file.path))), file.sha256, file.path);
  }
  assert.equal(provenance.files.length, 16);
  assert.ok(readFileSync(path.join(source, "SOURCE.md")).length);
});

test("package includes its license and corresponding integration source", () => {
  const root = path.resolve(__dirname, "..");
  const metadata = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  assert.equal(metadata.license, "GPL-3.0-or-later");
  for (const file of ["LICENSE", "README.md", "THIRD_PARTY_NOTICES.md",
    "src/renderer/PageWatcher.ts", "tsconfig.json"]) {
    assert.ok(readFileSync(path.join(root, file)).length, file);
  }
});

function gamepad(axes = [], pressed = [], index = 0, id = "test", connected = true) {
  return { index, id, connected, axes,
    buttons: Array.from({ length: Math.max(2, ...pressed.map((button) => button + 1)) },
      (_, button) => ({ value: Number(pressed.includes(button)), pressed: pressed.includes(button) })) };
}

function target(x, y, locked) {
  const element = new EventTarget();
  element.dataset = {};
  element.classList = { contains: (name) => locked && name === "lock" };
  element.getBoundingClientRect = () => ({ x, y, width: 100, height: 100 });
  return element;
}

function setup(overrides = {}, locked = false, config = {}) {
  const settings = {
    enabled: true, eyeSelect: true, eyeActivation: true,
    keyboardActivation: false, joystickActivation: false, timeout: 1000,
    ...overrides
  };
  const positions = config.positions || [[0, 0]];
  const elements = positions.map(([x, y], index) => target(x, y,
    index === 0 ? locked : (config.locks || []).includes(index)));
  const element = elements[0];
  const selections = [];
  const activations = [];
  elements.forEach((element, index) => {
    element.addEventListener("eye-enter", () => selections.push(index));
    element.addEventListener("click", () => activations.push(index));
  });
  let clicks = 0;
  let enters = 0;
  element.addEventListener("click", () => clicks++);
  element.addEventListener("eye-enter", () => enters++);
  const window = new EventTarget();
  const windowListeners = new Map();
  for (const method of ["addEventListener", "removeEventListener"]) {
    const original = window[method].bind(window);
    window[method] = (type, listener, options) => {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      if (method === "addEventListener") windowListeners.get(type).add(listener);
      else windowListeners.get(type).delete(listener);
      return original(type, listener, options);
    };
  }
  class KeyboardEvent extends Event {
    constructor(type, options = {}) {
      super(type, options);
      this.code = options.code || "";
      this.repeat = !!options.repeat;
    }
  }
  const document = new EventTarget();
  document.getElementsByClassName = () => elements;
  const joystickEvents = [];
  document.addEventListener("joystick-keydown", (event) => {
    joystickEvents.push({ code: event.code, repeat: event.repeat,
      cancelable: event.cancelable, keyboardEvent: event instanceof KeyboardEvent });
  });
  const listeners = new Map();
  let frame;
  let frameId = 0;
  let now = 0;
  let pads = config.pads;
  let pressed = false;
  const exports = {};
  vm.runInNewContext(renderer, {
    exports, CustomEvent, KeyboardEvent, HTMLInputElement: class {}, window, document,
    performance: { now: () => now },
    MutationObserver: class { observe() {} disconnect() {} },
    navigator: { getGamepads: () => pads === undefined
      ? [{ id: "test", index: 0, connected: true, axes: [], buttons: [{ value: Number(pressed) }] }]
      : pads },
    requestAnimationFrame: (callback) => { frame = (timestamp = now) => callback(timestamp); return ++frameId; },
    cancelAnimationFrame: () => { frame = undefined; },
    require: (name) => {
      if (name === "electron") return {};
      if (name === "uuid") return { v4: () => "test-elements" };
      throw new Error(`Unexpected dependency: ${name}`);
    }
  });
  const createWatcher = () => new exports.PageWatcher({
    getSettings: () => settings,
    getKeyMapping: () => config.mapping || ({ enter: ["Enter", "joy0"], right: ["ArrowRight", "joy1"] }),
    ipcRenderer: {
      on: (channel, listener) => listeners.set(channel, listener),
      off: (channel) => listeners.delete(channel), send() {}
    }
  });
  const watcher = createWatcher();
  function press(source) {
    if (source === "gaze") {
      listeners.get("eye-enter")(null, { id: "test-elements", elementIndex: 0 });
      listeners.get("eye-click")(null, { id: "test-elements", elementIndex: 0, count: 1 });
    } else if (source === "joystick") {
      pressed = true;
      frame();
      pressed = false;
      frame();
    } else {
      const event = new Event("keydown", { cancelable: true });
      event.code = "Enter";
      window.dispatchEvent(event);
    }
  }
  return {
    watcher, createWatcher, settings, element, elements, press, document, window, joystickEvents,
    selections, activations, windowListeners,
    pendingFrame: () => frame !== undefined,
    tick: (timestamp, snapshots = pads) => {
      now = timestamp;
      pads = snapshots;
      assert.equal(typeof frame, "function", "a frame must be scheduled");
      const callback = frame;
      frame = undefined;
      callback(timestamp);
    },
    clicks: () => clicks, enters: () => enters,
    cleanup: () => { watcher.destroy(); assert.equal(listeners.size, 0); assert.equal(frame, undefined); }
  };
}

for (const eyeActivation of [false, true]) {
  for (const keyboardActivation of [false, true]) {
    for (const joystickActivation of [false, true]) {
      for (const source of ["gaze", "keyboard", "joystick"]) {
        test(`${source}: eye=${eyeActivation} keyboard=${keyboardActivation} joystick=${joystickActivation}`, () => {
          const fixture = setup({ eyeActivation, keyboardActivation, joystickActivation });
          try {
            fixture.press(source);
            fixture.press(source);
            const enabled = source === "gaze" ? eyeActivation : source === "keyboard" ? keyboardActivation : joystickActivation;
            assert.equal(fixture.clicks(), enabled ? (source === "gaze" ? 2 : 1) : 0);
            if (source !== "gaze") assert.equal(fixture.enters(), enabled ? 1 : 0);
          } finally { fixture.cleanup(); }
        });
      }
    }
  }
}

test("two-argument clickWatch retains keyboard gating", () => {
  const fixture = setup({ joystickActivation: true });
  try {
    fixture.watcher.clickWatch(fixture.element, false);
    assert.equal(fixture.clicks(), 0);
    fixture.settings.keyboardActivation = true;
    fixture.watcher.clickWatch(fixture.element, false);
    assert.equal(fixture.clicks(), 1);
  } finally { fixture.cleanup(); }
});

for (const source of ["gaze", "keyboard", "joystick"]) {
  test(`${source} can resume a lock while enabled=false`, () => {
    const fixture = setup({ enabled: false, eyeSelect: false, eyeActivation: false,
      keyboardActivation: source === "keyboard", joystickActivation: source === "joystick" }, true);
    try {
      fixture.press(source);
      fixture.press(source);
      assert.equal(fixture.clicks(), source === "gaze" ? 2 : 1);
    } finally { fixture.cleanup(); }
  });
}

test("eye-disabled blocks gaze but not keyboard or joystick", () => {
  const fixture = setup({ keyboardActivation: true, joystickActivation: true });
  fixture.element.dataset.eyeDisabled = "1";
  try {
    fixture.press("gaze");
    assert.equal(fixture.clicks(), 0);
    fixture.press("keyboard");
    fixture.press("keyboard");
    fixture.press("joystick");
    assert.equal(fixture.clicks(), 2);
  } finally { fixture.cleanup(); }
});

const axisMapping = {
  enter: ["Enter", "joy0"],
  right: ["ArrowRight", "joy1", "joyaxis0+", "joyaxis2+"],
  left: ["ArrowLeft", "joyaxis0-"],
  down: ["ArrowDown", "joyaxis1+"],
  up: ["ArrowUp", "joyaxis1-"]
};

function joystickSetup(overrides = {}, config = {}) {
  return setup({ joystickActivation: true, ...overrides }, false, {
    mapping: axisMapping, pads: [gamepad([0, 0, 0])],
    positions: [[0, 0], [200, 0], [400, 0], [600, 0], [800, 0]],
    ...config
  });
}

function recordCodes(fixture) {
  const codes = [];
  const original = fixture.watcher.onKeyboard;
  fixture.watcher.onKeyboard = function (code) {
    codes.push(code);
    return original.call(this, code);
  };
  return codes;
}

test("axis first edge and 400/150ms repeats use frame time without catch-up bursts", () => {
  const fixture = joystickSetup();
  const codes = recordCodes(fixture);
  try {
    fixture.tick(10, [gamepad([0.6, 0, 0])]);
    assert.deepEqual(codes, ["joyaxis0+"]);
    assert.deepEqual(fixture.selections, [0]);
    fixture.tick(409);
    assert.equal(codes.length, 1, "399ms is before the first repeat");
    fixture.tick(410);
    assert.equal(codes.length, 2, "400ms emits the first repeat");
    fixture.tick(559);
    assert.equal(codes.length, 2);
    fixture.tick(560);
    assert.equal(codes.length, 3, "550ms emits the next repeat");
    fixture.tick(5000);
    assert.equal(codes.length, 4, "a long frame gap emits at most one repeat");
    assert.deepEqual(fixture.selections, [0, 1, 2, 3]);
    assert.deepEqual(fixture.joystickEvents.map(({ repeat }) => repeat), [false, true, true, true]);
    assert.equal(fixture.clicks(), 0);
  } finally { fixture.cleanup(); }
});

test("axis thresholds are inclusive, hysteresis holds at .3, and reversal resets repeat", () => {
  const fixture = joystickSetup();
  const codes = recordCodes(fixture);
  try {
    fixture.tick(10, [gamepad([0.49])]);
    assert.deepEqual(codes, []);
    fixture.tick(20, [gamepad([0.5])]);
    fixture.tick(30, [gamepad([0.3])]);
    fixture.tick(35, [gamepad([0.6])]);
    assert.deepEqual(codes, ["joyaxis0+"]);
    fixture.tick(40, [gamepad([0.25])]);
    fixture.tick(50, [gamepad([0.5])]);
    assert.deepEqual(codes, ["joyaxis0+", "joyaxis0+"]);
    fixture.tick(60, [gamepad([0.2])]);
    fixture.tick(70, [gamepad([0.6])]);
    fixture.tick(80, [gamepad([-0.5])]);
    assert.deepEqual(codes, ["joyaxis0+", "joyaxis0+", "joyaxis0+", "joyaxis0-"]);
    fixture.tick(470);
    assert.equal(codes.length, 4, "the reversed direction has its own 400ms delay");
    fixture.tick(479);
    assert.equal(codes.length, 4);
    fixture.tick(480);
    assert.equal(codes.at(-1), "joyaxis0-");
    assert.equal(codes.length, 5);
    fixture.tick(490, [gamepad([-0.25])]);
    fixture.tick(500, [gamepad([-0.5])]);
    assert.equal(codes.length, 6, "negative release is inclusive too");
  } finally { fixture.cleanup(); }
});

test("initially held axis and button wait for neutral/release before selection or click", () => {
  const fixture = joystickSetup({}, { pads: [gamepad([0.8], [0])] });
  const codes = recordCodes(fixture);
  try {
    assert.deepEqual(fixture.joystickEvents, []);
    fixture.tick(1000);
    assert.deepEqual(codes, []);
    assert.deepEqual(fixture.selections, []);
    assert.deepEqual(fixture.activations, []);
    fixture.tick(1010, [gamepad([0])]);
    fixture.tick(1020, [gamepad([0.6])]);
    assert.deepEqual(codes, ["joyaxis0+"]);
    assert.deepEqual(fixture.selections, [0]);
    fixture.tick(1030, [gamepad([0])]);
    fixture.tick(1040, [gamepad([0], [0])]);
    fixture.tick(2000);
    assert.deepEqual(codes, ["joyaxis0+", "joy0"]);
    assert.deepEqual(fixture.activations, [0]);
  } finally { fixture.cleanup(); }
});

test("two same-id pads at different indices keep independent axes, repeats and button edges", () => {
  const fixture = joystickSetup({}, {
    pads: [gamepad([0]), gamepad([0], [], 1)]
  });
  const codes = recordCodes(fixture);
  try {
    fixture.tick(10, [gamepad([0.6]), gamepad([0], [], 1)]);
    fixture.tick(20, [gamepad([0.6]), gamepad([0.6], [], 1)]);
    assert.deepEqual(codes, ["joyaxis0+", "joyaxis0+"]);
    fixture.tick(409);
    assert.equal(codes.length, 2);
    fixture.tick(410);
    assert.equal(codes.length, 3);
    fixture.tick(420);
    assert.equal(codes.length, 4, "pad 1 does not inherit pad 0's repeat clock");
    fixture.tick(430, [gamepad([0]), gamepad([0], [], 1)]);
    fixture.tick(440, [gamepad([0], [0]), gamepad([0], [], 1)]);
    fixture.tick(450, [gamepad([0], [0]), gamepad([0], [0], 1)]);
    fixture.tick(1000);
    assert.deepEqual(codes.slice(4), ["joy0", "joy0"]);
    assert.equal(fixture.activations.length, 2, "same-id button snapshots must not overwrite each other");
  } finally { fixture.cleanup(); }
});

for (const removal of ["null", "disconnected", "replacement"]) {
  test(`${removal} resets gamepad admission for axes and buttons`, () => {
    for (const input of ["axis", "button"]) {
      const fixture = joystickSetup();
      const codes = recordCodes(fixture);
      const held = (id = "test") => gamepad(input === "axis" ? [0.8] : [0],
        input === "button" ? [0] : [], 0, id);
      try {
        fixture.tick(10, [held()]);
        assert.deepEqual(codes, [input === "axis" ? "joyaxis0+" : "joy0"]);
        fixture.tick(15, [gamepad([0])]);
        const id = removal === "replacement" ? "replacement" : "test";
        const absent = removal === "null" ? null : removal === "disconnected"
          ? { ...held(), connected: false } : held(id);
        fixture.tick(20, [absent]);
        fixture.tick(30, [held(id)]);
        fixture.tick(1000);
        assert.equal(codes.length, 1, `${input}: reconnect/replacement must not replay a hold`);
        fixture.tick(1010, [gamepad([0], [], 0, id)]);
        fixture.tick(1020, [held(id)]);
        assert.equal(codes.length, 2, `${input}: neutral admits a fresh edge`);
      } finally { fixture.cleanup(); }
    }
  });
}

test("one dominant axis wins by magnitude, then previous axis, otherwise horizontal", () => {
  const fixture = joystickSetup();
  const codes = recordCodes(fixture);
  try {
    fixture.tick(10, [gamepad([0.6, 0.8])]);
    assert.deepEqual(codes, ["joyaxis1+"]);
    fixture.tick(20, [gamepad([0.8, 0.8])]);
    assert.equal(codes.length, 1, "an exact tie retains the previous vertical axis");
    fixture.tick(30, [gamepad([0.9, 0.8])]);
    assert.deepEqual(codes, ["joyaxis1+", "joyaxis0+"]);
    fixture.tick(40, [gamepad([0.8, 0.8])]);
    assert.equal(codes.length, 2, "an exact tie now retains horizontal");
  } finally { fixture.cleanup(); }
  const fresh = joystickSetup();
  const freshCodes = recordCodes(fresh);
  try {
    fresh.tick(10, [gamepad([0.8, 0.8])]);
    assert.deepEqual(freshCodes, ["joyaxis0+"], "a tie without history emits only horizontal");
  } finally { fresh.cleanup(); }
});

test("axis 2 is assignable through the existing mapping and public keyboard path", () => {
  const fixture = joystickSetup({ keyboardActivation: false });
  const codes = recordCodes(fixture);
  try {
    fixture.tick(10, [gamepad([0, 0, 0.6])]);
    fixture.tick(410);
    assert.deepEqual(codes, ["joyaxis2+", "joyaxis2+"]);
    assert.deepEqual(fixture.selections, [0, 1]);
  } finally { fixture.cleanup(); }
});

for (const input of ["axis", "button"]) {
  test(`${input} mapped to Enter is edge-only even during a long hold`, () => {
    const fixture = joystickSetup({}, {
      mapping: { ...axisMapping, enter: ["joy0", "joyaxis2+"], right: ["joy1"] }
    });
    const codes = recordCodes(fixture);
    const held = () => gamepad(input === "axis" ? [0, 0, 0.6] : [0, 0, 0],
      input === "button" ? [0] : []);
    try {
      fixture.tick(10, [held()]);
      fixture.tick(410);
      fixture.tick(560);
      fixture.tick(5000);
      assert.equal(codes.length, 1);
      assert.deepEqual(fixture.selections, [0]);
      assert.deepEqual(fixture.activations, []);
      fixture.tick(5010, [gamepad([0, 0, 0])]);
      fixture.tick(5020, [held()]);
      fixture.tick(9000);
      assert.equal(codes.length, 2);
      assert.deepEqual(fixture.activations, [0]);
      assert.deepEqual(fixture.joystickEvents.map(({ repeat }) => repeat), [false, false]);
    } finally { fixture.cleanup(); }
  });
}

test("a navigation-mapped joyN button also remains edge-only", () => {
  const fixture = joystickSetup();
  const codes = recordCodes(fixture);
  try {
    fixture.tick(10, [gamepad([0], [1])]);
    fixture.tick(410);
    fixture.tick(560);
    fixture.tick(5000);
    assert.deepEqual(codes, ["joy1"]);
    assert.deepEqual(fixture.selections, [0]);
    fixture.tick(5010, [gamepad([0])]);
    fixture.tick(5020, [gamepad([0], [1])]);
    assert.deepEqual(codes, ["joy1", "joy1"]);
    assert.deepEqual(fixture.selections, [0, 1]);
  } finally { fixture.cleanup(); }
});

for (const invalid of [NaN, Infinity, -Infinity, 1.1, -1.1]) {
  test(`invalid axis ${invalid} disarms all axes until actual valid neutral`, () => {
    const fixture = joystickSetup();
    const codes = recordCodes(fixture);
    try {
      fixture.tick(10, [gamepad([invalid, 0.8])]);
      assert.deepEqual(codes, [], "invalid input must not activate another held axis");
      fixture.tick(20, [gamepad([0, 0.8])]);
      fixture.tick(1000);
      assert.deepEqual(codes, [], "repairing invalid to zero is not whole-pad neutral");
      fixture.tick(1010, [gamepad([0, 0])]);
      fixture.tick(1020, [gamepad([0.6, 0])]);
      assert.deepEqual(codes, ["joyaxis0+"]);
      fixture.tick(1030, [gamepad([invalid, 0])]);
      fixture.tick(1040, [gamepad([0.6, 0])]);
      fixture.tick(2000);
      assert.equal(codes.length, 1, "invalid samples also disarm a previously active latch");
      fixture.tick(2010, [gamepad([0, 0])]);
      fixture.tick(2020, [gamepad([0.6, 0])]);
      assert.equal(codes.length, 2);
    } finally { fixture.cleanup(); }
  });
}

for (const setting of ["joystickActivation", "enabled"]) {
  test(`toggling ${setting} cannot replay withheld held axes or buttons`, () => {
    for (const input of ["axis", "button"]) {
      const fixture = joystickSetup();
      const held = () => gamepad(input === "axis" ? [0.8] : [0],
        input === "button" ? [0] : []);
      try {
        fixture.watcher.onKeyboard("joy1");
        assert.deepEqual(fixture.selections, [0]);
        fixture.settings[setting] = false;
        fixture.tick(10, [held()]);
        fixture.tick(410);
        assert.deepEqual(fixture.selections, [0]);
        assert.deepEqual(fixture.activations, []);
        fixture.settings[setting] = true;
        fixture.tick(420);
        fixture.tick(1000);
        assert.deepEqual(fixture.selections, [0], `${input}: enabling must not replay selection`);
        assert.deepEqual(fixture.activations, [], `${input}: enabling must not replay click`);
        fixture.tick(1010, [gamepad([0])]);
        fixture.tick(1020, [held()]);
        assert.deepEqual(fixture.selections, input === "axis" ? [0, 1] : [0]);
        assert.deepEqual(fixture.activations, input === "button" ? [0] : []);
        fixture.settings[setting] = false;
        fixture.tick(1030);
        fixture.settings[setting] = true;
        fixture.tick(1040);
        fixture.tick(2000);
        assert.deepEqual(fixture.selections, input === "axis" ? [0, 1] : [0],
          `${input}: an already active hold must also be reset across toggles`);
        assert.deepEqual(fixture.activations, input === "button" ? [0] : []);
        fixture.tick(2010, [gamepad([0])]);
        fixture.tick(2020, [held()]);
        assert.deepEqual(fixture.selections, input === "axis" ? [0, 1, 2] : [0]);
        assert.deepEqual(fixture.activations, input === "button" ? [0, 0] : []);
      } finally { fixture.cleanup(); }
    }
  });
}

for (const source of ["gaze", "keyboard", "joystick"]) {
  test(`paused ordinary target rejects ${source} selection and activation`, () => {
    const fixture = setup({ enabled: false, eyeActivation: true, eyeSelect: true,
      keyboardActivation: true, joystickActivation: true });
    try {
      fixture.press(source);
      fixture.press(source);
      assert.equal(fixture.enters(), 0);
      assert.equal(fixture.clicks(), 0);
    } finally { fixture.cleanup(); }
  });
}

test("paused clickWatch cannot bypass ordinary-target safety through any source", () => {
  const fixture = setup({ enabled: false, eyeActivation: true,
    keyboardActivation: true, joystickActivation: true });
  try {
    fixture.watcher.clickWatch(fixture.element, true);
    fixture.watcher.clickWatch(fixture.element, false);
    fixture.watcher.clickWatch(fixture.element, false, "joystick");
    assert.equal(fixture.clicks(), 0);
  } finally { fixture.cleanup(); }
});

for (const source of ["keyboard", "joystick"]) {
  test(`paused ${source} skips ordinary targets and can activate a later resume-lock`, () => {
    const fixture = setup({ enabled: false, keyboardActivation: source === "keyboard",
      joystickActivation: source === "joystick" }, false, {
      positions: [[0, 0], [200, 0]], locks: [1]
    });
    try {
      fixture.press(source);
      fixture.press(source);
      assert.deepEqual(fixture.selections, [1]);
      assert.deepEqual(fixture.activations, [1]);
    } finally { fixture.cleanup(); }
  });
}

for (const source of ["keyboard", "joystick"]) {
  test(`disabled ${source} cannot select or activate a paused resume-lock`, () => {
    const fixture = setup({ enabled: false, keyboardActivation: false, joystickActivation: false }, true);
    try {
      fixture.press(source);
      fixture.press(source);
      assert.equal(fixture.enters(), 0);
      assert.equal(fixture.clicks(), 0);
    } finally { fixture.cleanup(); }
  });
}

test("unpaused spatial selection still favors alignment over a nearer diagonal", () => {
  const fixture = setup({ keyboardActivation: true }, false, {
    positions: [[0, 0], [200, 0], [110, 110], [400, 0]],
    mapping: axisMapping
  });
  try {
    for (const code of ["ArrowRight", "ArrowRight", "ArrowRight", "ArrowLeft", "Enter"]) {
      fixture.watcher.onKeyboard(code);
    }
    assert.deepEqual(fixture.selections, [0, 1, 3, 1]);
    assert.deepEqual(fixture.activations, [1]);
  } finally { fixture.cleanup(); }
});

test("joystick-keydown is a cancelable KeyboardEvent emitted before normal dispatch", () => {
  const fixture = joystickSetup();
  const order = [];
  const original = fixture.watcher.onKeyboard;
  fixture.watcher.onKeyboard = function (code) {
    order.push(`dispatch:${code}`);
    return original.call(this, code);
  };
  const consume = (event) => {
    order.push(`event:${event.code}`);
    event.preventDefault();
  };
  fixture.document.addEventListener("joystick-keydown", consume);
  try {
    fixture.tick(10, [gamepad([0.6])]);
    assert.deepEqual(order, ["event:joyaxis0+"]);
    assert.deepEqual(fixture.joystickEvents, [{
      code: "joyaxis0+", repeat: false, cancelable: true, keyboardEvent: true
    }]);
    assert.deepEqual(fixture.selections, []);
    fixture.document.removeEventListener("joystick-keydown", consume);
    fixture.tick(410);
    fixture.tick(1000);
    assert.deepEqual(order, ["event:joyaxis0+"], "a consumed hold cannot spill after capture ends");
    fixture.tick(1010, [gamepad([0])]);
    fixture.document.addEventListener("joystick-keydown", (event) => order.push(`event:${event.code}`));
    fixture.tick(1020, [gamepad([0.6])]);
    assert.deepEqual(order, ["event:joyaxis0+", "event:joyaxis0+", "dispatch:joyaxis0+"]);
    assert.deepEqual(fixture.selections, [0]);
  } finally {
    fixture.document.removeEventListener("joystick-keydown", consume);
    fixture.cleanup();
  }
});

test("binding UI observes unmapped axis and button codes even with joystick activation disabled", () => {
  const fixture = joystickSetup({ joystickActivation: false }, { mapping: {} });
  const capture = (event) => event.preventDefault();
  fixture.document.addEventListener("joystick-keydown", capture);
  try {
    fixture.tick(10, [gamepad([0, 0, 0.6])]);
    fixture.tick(410);
    fixture.tick(560);
    fixture.tick(570, [gamepad([0, 0, 0])]);
    fixture.tick(580, [gamepad([0, 0, 0], [1])]);
    fixture.tick(1000);
    assert.deepEqual(fixture.joystickEvents, [
      { code: "joyaxis2+", repeat: false, cancelable: true, keyboardEvent: true },
      { code: "joy1", repeat: false, cancelable: true, keyboardEvent: true }
    ]);
    assert.deepEqual(fixture.selections, []);
    assert.deepEqual(fixture.activations, []);
  } finally {
    fixture.document.removeEventListener("joystick-keydown", capture);
    fixture.cleanup();
  }
});

test("unmapped axes emit a first binding edge but never repeat", () => {
  const fixture = joystickSetup({}, { mapping: {} });
  try {
    fixture.tick(10, [gamepad([0.6])]);
    fixture.tick(410);
    fixture.tick(560);
    fixture.tick(5000);
    assert.deepEqual(fixture.joystickEvents.map(({ code, repeat }) => [code, repeat]),
      [["joyaxis0+", false]]);
    assert.deepEqual(fixture.selections, []);
  } finally { fixture.cleanup(); }
});

test("active binding capture ignores/consumes repeats and assigns each fresh axis/button once", () => {
  const fixture = joystickSetup();
  const codes = recordCodes(fixture);
  const bindings = [];
  const capture = (event) => {
    event.preventDefault();
    if (!event.repeat) bindings.push(event.code);
  };
  try {
    fixture.tick(10, [gamepad([0.6])]);
    assert.deepEqual(codes, ["joyaxis0+"]);
    fixture.document.addEventListener("joystick-keydown", capture);
    fixture.tick(410);
    assert.deepEqual(bindings, [], "capturing an existing hold must not assign its repeat");
    assert.equal(fixture.joystickEvents.at(-1).repeat, true);
    assert.equal(codes.length, 1, "consuming the repeat prevents normal dispatch");
    fixture.document.removeEventListener("joystick-keydown", capture);
    fixture.tick(560);
    fixture.tick(900);
    assert.equal(codes.length, 1, "consumed repeat disarms the axis until neutral");
    fixture.tick(910, [gamepad([0])]);
    fixture.document.addEventListener("joystick-keydown", capture);
    fixture.tick(920, [gamepad([0.6])]);
    fixture.tick(1320);
    fixture.tick(1330, [gamepad([0])]);
    fixture.tick(1340, [gamepad([0], [0])]);
    fixture.tick(1740);
    assert.deepEqual(bindings, ["joyaxis0+", "joy0"]);
    assert.equal(codes.length, 1);
    assert.deepEqual(fixture.activations, []);
    fixture.document.removeEventListener("joystick-keydown", capture);
    fixture.tick(2000);
    assert.equal(codes.length, 1);
    fixture.tick(2010, [gamepad([0])]);
    fixture.tick(2020, [gamepad([0.6])]);
    assert.deepEqual(codes, ["joyaxis0+", "joyaxis0+"]);
    assert.deepEqual(fixture.selections, [0, 1]);
  } finally {
    fixture.document.removeEventListener("joystick-keydown", capture);
    fixture.cleanup();
  }
});

test("destroy removes listeners and scheduled frames and a new watcher does not inherit input state", () => {
  const fixture = joystickSetup({ keyboardActivation: true });
  let replacement;
  try {
    fixture.tick(10, [gamepad([0.6])]);
    fixture.watcher.destroy();
    assert.equal(fixture.pendingFrame(), false);
    for (const listeners of fixture.windowListeners.values()) assert.equal(listeners.size, 0);
    const event = new Event("keydown", { cancelable: true });
    event.code = "Enter";
    fixture.window.dispatchEvent(event);
    assert.deepEqual(fixture.activations, []);
    fixture.joystickEvents.length = 0;
    fixture.selections.length = 0;
    replacement = fixture.createWatcher();
    fixture.tick(1000);
    assert.deepEqual(fixture.joystickEvents, []);
    assert.deepEqual(fixture.selections, []);
    assert.deepEqual(fixture.activations, []);
  } finally {
    if (replacement) replacement.destroy();
    fixture.cleanup();
  }
});

test("destroy from the public input callback stops later buttons and does not reschedule", () => {
  const fixture = joystickSetup();
  const codes = [];
  const original = fixture.watcher.onKeyboard;
  fixture.watcher.onKeyboard = function (code) {
    codes.push(code);
    const handled = original.call(this, code);
    this.destroy();
    return handled;
  };
  try {
    fixture.tick(10, [gamepad([0], [0, 1])]);
    assert.deepEqual(codes, ["joy0"]);
    assert.deepEqual(fixture.selections, [0]);
    assert.deepEqual(fixture.activations, []);
    assert.equal(fixture.pendingFrame(), false);
    for (const listeners of fixture.windowListeners.values()) assert.equal(listeners.size, 0);
  } finally { fixture.cleanup(); }
});

test("destroy from a binding event stops later inputs and does not reschedule", () => {
  const fixture = joystickSetup();
  const destroy = () => fixture.watcher.destroy();
  fixture.document.addEventListener("joystick-keydown", destroy);
  try {
    fixture.tick(10, [gamepad([0.6], [0, 1])]);
    assert.equal(fixture.joystickEvents.length, 1);
    assert.equal(fixture.pendingFrame(), false);
    assert.deepEqual(fixture.activations, []);
    for (const listeners of fixture.windowListeners.values()) assert.equal(listeners.size, 0);
  } finally {
    fixture.document.removeEventListener("joystick-keydown", destroy);
    fixture.cleanup();
  }
});

test("destroy from ordinary eye-exit stops neighbor selection and later input", () => {
  const fixture = setup({ keyboardActivation: true }, false, {
    positions: [[0, 0], [200, 0]]
  });
  try {
    fixture.watcher.onKeyboard("ArrowRight");
    assert.deepEqual(fixture.selections, [0]);
    fixture.element.addEventListener("eye-exit", () => fixture.watcher.destroy(), { once: true });
    fixture.watcher.onKeyboard("ArrowRight");
    assert.deepEqual(fixture.selections, [0], "destroy during exit must prevent the neighbor's eye-enter");
    fixture.watcher.onKeyboard("Enter");
    fixture.watcher.onKeyboard("ArrowRight");
    assert.deepEqual(fixture.selections, [0]);
    assert.deepEqual(fixture.activations, []);
    assert.equal(fixture.pendingFrame(), false);
  } finally { fixture.cleanup(); }
});

test("destroy from paused handoff eye-exit stops resume-lock selection and activation", () => {
  const fixture = setup({ joystickActivation: true }, false, {
    positions: [[0, 0], [200, 0]], locks: [1]
  });
  try {
    fixture.watcher.enterWatch(fixture.element);
    assert.deepEqual(fixture.selections, [0]);
    fixture.settings.enabled = false;
    fixture.element.addEventListener("eye-exit", () => fixture.watcher.destroy(), { once: true });
    fixture.watcher.onKeyboard("joy0");
    assert.deepEqual(fixture.selections, [0], "destroy during exit must prevent the lock's eye-enter");
    fixture.watcher.onKeyboard("joy0");
    assert.deepEqual(fixture.selections, [0]);
    assert.deepEqual(fixture.activations, []);
    assert.equal(fixture.pendingFrame(), false);
  } finally { fixture.cleanup(); }
});
