import { ipcRenderer as electronIpcRenderer } from "electron";
import { v4 as uuid } from "uuid";
import type { BrowserElementsState, EyeTargetAction, EyeTargetKeyMapping, EyeTargetSettings } from "../types";

type IpcRendererLike = {
  on(channel: string, listener: (event: unknown, data: any) => void): void;
  off?(channel: string, listener: (event: unknown, data: any) => void): void;
  removeListener?(channel: string, listener: (event: unknown, data: any) => void): void;
  send(channel: string, data?: unknown): void;
};

type GamepadInputState = {
  id: string;
  buttons: boolean[];
  joystickActivation: boolean;
  enabled: boolean;
  axesArmed: boolean;
  axis?: number;
  direction: number;
  nextRepeat: number;
};

export type PageWatcherOptions = {
  className?: string;
  ipcRenderer?: IpcRendererLike;
  getSettings?: () => EyeTargetSettings;
  getKeyMapping?: () => EyeTargetKeyMapping;
  distance?: (a: { x: number, y: number }, b: { x: number, y: number }) => number;
};

const defaultSettings: EyeTargetSettings = {
  timeout: 1000,
  enabled: true,
  eyeActivation: true,
  eyeSelect: true,
  keyboardActivation: false,
  joystickActivation: false
};

const defaultDistance = (a: { x: number, y: number }, b: { x: number, y: number }) => {
  return Math.hypot(a.x - b.x, a.y - b.y);
};

export class PageWatcher {
  static TIMEOUT = defaultSettings.timeout;
  static EXIT_TIMEOUT = 150;
  static instance?: PageWatcher;

  private readonly className: string;
  private readonly ipcRenderer: IpcRendererLike;
  private readonly getSettings: () => EyeTargetSettings;
  private readonly getKeyMapping: () => EyeTargetKeyMapping;
  private readonly distance: (a: { x: number, y: number }, b: { x: number, y: number }) => number;
  private readonly observer: MutationObserver;
  private readonly onResize = () => this.watchElementsChange();
  private readonly onKeyDown = (event: KeyboardEvent) => {
    if (event.target instanceof HTMLInputElement) return;
    if (this.onKeyboard(event.code)) {
      event.preventDefault();
      return false;
    }
    return undefined;
  };
  private readonly onEyeEnter = (_event: unknown, data: { id: string, elementIndex: number }) => {
    if (data.id !== this.elements.id) return;
    const element = this.elements.elements[data.elementIndex];
    this.enterWatch(element);
  };
  private readonly onEyeExit = (_event: unknown, data?: { id: string }) => {
    if (data?.id !== this.elements.id) return;
    this.exitWatch();
  };
  private readonly onEyeClick = (_event: unknown, data?: { id: string, elementIndex: number, count: number }) => {
    if (data?.id !== this.elements.id) return;
    const element = this.elements.elements[data.elementIndex];
    if (data.count > 1) return;
    if (element !== undefined) this.clickWatch(element, true);
  };

  private lastElement?: Element;
  private gamepadStates = new Map<number, GamepadInputState>();
  private destroyed = false;
  private animationFrame?: number;
  private elements: BrowserElementsState = {
    id: "",
    elements: [],
    bounds: []
  };

  constructor (options: PageWatcherOptions = {}) {
    PageWatcher.instance = this;
    this.className = options.className || "eye";
    this.ipcRenderer = options.ipcRenderer || electronIpcRenderer;
    this.getSettings = options.getSettings || (() => defaultSettings);
    this.getKeyMapping = options.getKeyMapping || (() => ({}));
    this.distance = options.distance || defaultDistance;

    this.watchElementsChange();
    window.addEventListener("resize", this.onResize);
    window.addEventListener("keydown", this.onKeyDown);
    this.observer = new MutationObserver(() => this.watchElementsChange());
    this.observer.observe(document, {
      childList: true,
      subtree: true
    });

    this.ipcRenderer.on("eye-enter", this.onEyeEnter);
    this.ipcRenderer.on("eye-exit", this.onEyeExit);
    this.ipcRenderer.on("eye-click", this.onEyeClick);
    this.joystickCycle();
  }

  destroy () {
    this.destroyed = true;
    this.gamepadStates.clear();
    window.removeEventListener("resize", this.onResize);
    window.removeEventListener("keydown", this.onKeyDown);
    this.observer.disconnect();
    if (this.animationFrame !== undefined) cancelAnimationFrame(this.animationFrame);
    this.animationFrame = undefined;
    this.off("eye-enter", this.onEyeEnter);
    this.off("eye-exit", this.onEyeExit);
    this.off("eye-click", this.onEyeClick);
    if (PageWatcher.instance === this) PageWatcher.instance = undefined;
  }

  watchElementsChange (force = false) {
    if (this.destroyed) return;
    const eyes = [...document.getElementsByClassName(this.className)];
    const bounds = eyes.map((el) => el.getBoundingClientRect());
    if (!force) {
      const equals = bounds.length === this.elements.bounds.length && !bounds.map((b, index) => {
        const a = this.elements.bounds[index];
        return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
      }).includes(false);
      if (equals) return;
    }
    this.elements = {
      elements: eyes,
      bounds,
      id: uuid()
    };
    this.ipcRenderer.send("eye-elements", JSON.parse(JSON.stringify(this.elements)));
  }

  onKeyboard (code: string): boolean {
    if (this.destroyed) return false;
    const settings = this.getSettings();
    const joy = code.startsWith("joy");
    if ((!joy && !settings.keyboardActivation) || (joy && !settings.joystickActivation)) return false;

    const elements = document.getElementsByClassName(this.className);
    const action = this.mappedAction(code);
    if (action === null) return false;
    if (this.lastElement?.getBoundingClientRect().width === 0) this.lastElement = undefined;
    if (!settings.enabled) {
      const lock = this.lastElement && this.isLocked(this.lastElement) && Array.from(elements).includes(this.lastElement)
        ? this.lastElement : Array.from(elements).find((element) => this.isLocked(element));
      if (!lock) return false;
      if (this.lastElement !== lock) {
        this.lastElement?.dispatchEvent(new CustomEvent("eye-exit", { detail: {} }));
        if (this.destroyed) return true;
        this.lastElement = lock;
        lock.dispatchEvent(new CustomEvent("eye-enter", { detail: {} }));
      } else if (action === "enter") {
        this.clickWatch(lock, false, joy ? "joystick" : "keyboard");
      }
      return true;
    }
    if (!this.lastElement && elements[0]) {
      this.lastElement = elements[0];
      this.lastElement.dispatchEvent(new CustomEvent("eye-enter", { detail: {} }));
      return true;
    }
    if (!this.lastElement) return true;

    if (action !== "enter") {
      const next = this.findNear(elements, action);
      if (!next) return true;
      this.lastElement.dispatchEvent(new CustomEvent("eye-exit", { detail: {} }));
      if (this.destroyed) return true;
      this.lastElement = next;
      this.lastElement.dispatchEvent(new CustomEvent("eye-enter", { detail: {} }));
    } else {
      this.clickWatch(this.lastElement, false, joy ? "joystick" : "keyboard");
    }
    return true;
  }

  clickWatch (el: Element, eye: boolean, source: "keyboard" | "joystick" = "keyboard") {
    if (this.destroyed) return;
    const settings = this.getSettings();
    const sourceEnabled = eye ? settings.eyeActivation
      : source === "joystick" ? settings.joystickActivation : settings.keyboardActivation;
    if (!settings.enabled && !this.isLocked(el)) return;
    if (eye && this.isEyeDisabled(el)) return;
    if ((!this.isLocked(el) || (!settings.enabled && !eye)) && !sourceEnabled) return;
    el.dispatchEvent(new CustomEvent("click", { detail: {} }));
  }

  enterWatch (el?: Element) {
    if (this.destroyed) return;
    const settings = this.getSettings();
    if (!el) return;
    if (!settings.enabled && !this.isLocked(el)) return;
    if (this.isEyeDisabled(el)) return;
    if (!settings.eyeSelect && !this.isLocked(el)) return;
    this.lastElement = el;
    el.dispatchEvent(new CustomEvent("eye-enter", { detail: { eye: true } }));
  }

  exitWatch () {
    if (this.destroyed) return;
    const settings = this.getSettings();
    if (!settings.eyeSelect && !this.isLocked(this.lastElement)) return;
    if (this.lastElement && this.isEyeDisabled(this.lastElement)) return;
    this.lastElement?.dispatchEvent(new CustomEvent("eye-exit", { detail: { eye: true } }));
    this.lastElement = undefined;
  }

  private mappedAction (code: string): EyeTargetAction | null {
    const map = this.getKeyMapping();
    for (const key in map) {
      const action = key as EyeTargetAction;
      if ((map[action] || []).includes(code)) return action;
    }
    return null;
  }

  private dispatchJoystick (code: string, repeat: boolean): boolean {
    if (this.destroyed) return true;
    const event = new KeyboardEvent("joystick-keydown", { code, repeat, cancelable: true });
    document.dispatchEvent(event);
    if (!this.destroyed && !event.defaultPrevented) this.onKeyboard(code);
    return event.defaultPrevented;
  }

  private joystickCycle (timestamp = performance.now()) {
    if (this.destroyed) return;
    this.animationFrame = undefined;
    const settings = this.getSettings();
    const gamepads = navigator.getGamepads();
    const present = new Set<number>();
    for (const gamepad of gamepads) {
      if (!gamepad || gamepad.connected === false) continue;
      present.add(gamepad.index);
      const buttons = gamepad.buttons.map(({ value }) => !!value);
      let state = this.gamepadStates.get(gamepad.index);
      if (!state || state.id !== gamepad.id || state.joystickActivation !== settings.joystickActivation ||
        state.enabled !== settings.enabled) {
        state = {
          id: gamepad.id, buttons, joystickActivation: settings.joystickActivation,
          enabled: settings.enabled, axesArmed: false, direction: 0, nextRepeat: 0
        };
        this.gamepadStates.set(gamepad.index, state);
      } else {
        const lasts = state.buttons;
        state.buttons = buttons;
        for (let index = 0; index < buttons.length; index++) {
          if (!lasts[index] && buttons[index]) this.dispatchJoystick(`joy${index}`, false);
          if (this.destroyed) return;
        }
      }

      const axes = gamepad.axes;
      if (!axes.every((value) => Number.isFinite(value) && Math.abs(value) <= 1)) {
        state.axesArmed = false;
        state.axis = undefined;
        continue;
      }
      if (!state.axesArmed) {
        if (axes.every((value) => Math.abs(value) <= 0.25)) state.axesArmed = true;
        continue;
      }
      let axis: number | undefined;
      for (let index = 0; index < axes.length; index++) {
        const magnitude = Math.abs(axes[index]);
        const latched = index === state.axis && Math.sign(axes[index]) === state.direction && magnitude > 0.25;
        if (magnitude < 0.5 && !latched) continue;
        if (axis === undefined || magnitude > Math.abs(axes[axis]) ||
          (magnitude === Math.abs(axes[axis]) && index === state.axis)) axis = index;
      }
      if (axis === undefined) {
        state.axis = undefined;
        continue;
      }
      const direction = Math.sign(axes[axis]);
      const code = `joyaxis${axis}${direction > 0 ? "+" : "-"}`;
      const edge = axis !== state.axis || direction !== state.direction;
      state.axis = axis;
      state.direction = direction;
      if (!edge) {
        const action = this.mappedAction(code);
        if (action === null || action === "enter" || timestamp < state.nextRepeat) continue;
      }
      state.nextRepeat = timestamp + (edge ? 400 : 150);
      const consumed = this.dispatchJoystick(code, !edge);
      if (this.destroyed) return;
      if (consumed) {
        state.axesArmed = false;
        state.axis = undefined;
      }
    }
    for (const index of this.gamepadStates.keys()) {
      if (!present.has(index)) this.gamepadStates.delete(index);
    }
    if (!this.destroyed) this.animationFrame = requestAnimationFrame((time) => this.joystickCycle(time));
  }

  private isEyeDisabled (el?: Element): boolean {
    if (!el) return false;
    return (el as HTMLElement).dataset.eyeDisabled === "1";
  }

  private isLocked (el?: Element): boolean {
    return !!el?.classList.contains("lock");
  }

  private findNear (elements: HTMLCollectionOf<Element>, where: EyeTargetAction, strict = false): Element | null {
    if (!this.lastElement) return null;
    const currentRect = this.lastElement.getBoundingClientRect();
    let nearestDistance = Number.MAX_VALUE;
    let next = this.lastElement;
    for (const element of elements) {
      if (this.lastElement === element) continue;
      const rect = element.getBoundingClientRect();
      const rx = rect.x + rect.width / 2;
      const ry = rect.y + rect.height / 2;
      const cx = currentRect.x + currentRect.width / 2;
      const cy = currentRect.y + currentRect.height / 2;

      switch (where) {
        case "left":
          if (rx >= cx) continue;
          break;
        case "right":
          if (rx <= cx) continue;
          break;
        case "up":
          if (ry >= cy) continue;
          break;
        case "down":
          if (ry <= cy) continue;
          break;
        case "enter":
          break;
      }

      const vertical = where !== "left" && where !== "right";
      const xFactor = vertical ? 1000 : 1;
      const yFactor = !vertical ? 1000 : 1;
      const d = this.distance({ x: rx * xFactor, y: ry * yFactor }, { x: cx * xFactor, y: cy * yFactor });
      if (d < nearestDistance) {
        nearestDistance = d;
        next = element;
      }
    }
    if (next === this.lastElement && !strict) return this.findNear(elements, where, true);
    return next;
  }

  private off(channel: string, listener: (event: unknown, data: any) => void) {
    if (this.ipcRenderer.off) {
      this.ipcRenderer.off(channel, listener);
      return;
    }
    this.ipcRenderer.removeListener?.(channel, listener);
  }
}
