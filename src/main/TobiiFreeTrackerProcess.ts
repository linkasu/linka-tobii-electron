import { EventEmitter } from "events";
import { app, screen } from "electron";
import { spawn, type ChildProcess } from "child_process";
import { Socket } from "net";
import { tmpdir } from "os";
import { mkdir, readFile, rm, writeFile } from "fs/promises";
import { watch, type FSWatcher } from "fs";
import { join } from "path";
import { resolvePackageExtraResource } from "./resolvePackageExtraResource";
import type { EyeTrackerBound, EyeTrackerDebugState, EyeTrackerGazePoint, EyeTrackerProcess, TobiiStatus } from "./EyeTrackerProcess";

type PendingRequest = {
  resolve: (value?: string) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};
type PendingReady = {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};
type HelperResponse = {
  type?: "response";
  id?: number;
  ok?: boolean;
  error?: string;
  blobBase64?: string;
  status?: TobiiStatus;
};
type HelperStatusMessage = TobiiStatus & { type: "status" };
type HelperGazeMessage = { type: "gaze", x: number, y: number, timestamp?: number };
type HelperInvalidMessage = { type: "invalid" };
type HelperDiagnosticMessage = { type: "diagnostic", level?: string, message?: string, data?: unknown };
type HelperMessage = HelperResponse | HelperStatusMessage | HelperGazeMessage | HelperInvalidMessage | HelperDiagnosticMessage;

type GazePoint = {
  x: number;
  y: number;
};

type RecentGazePoint = GazePoint & {
  time: number;
};

type SoftwareCalibrationSample = {
  raw: GazePoint;
  target: GazePoint;
};

type SoftwareCalibrationAxis = {
  a: number;
  b: number;
};

type SoftwareCalibration = {
  version: 2;
  x: SoftwareCalibrationAxis;
  y: SoftwareCalibrationAxis;
  samples: SoftwareCalibrationSample[];
  context?: SoftwareCalibrationContext;
};

type RectLike = {
  x: number;
  y: number;
  width: number;
  height: number;
};

type SoftwareCalibrationContext = {
  display: {
    bounds: RectLike;
    workArea: RectLike;
    scaleFactor: number;
  };
  screenRect: RectLike;
};

type TobiiFreeEvents = {
  enter: [index: number];
  exit: [];
  click: [index: number, count: number];
  debug: [state: EyeTrackerDebugState];
  gaze: [point: EyeTrackerGazePoint];
  status: [status: TobiiStatus];
};

type TobiiFreeEventName = keyof TobiiFreeEvents;

const SERVICE_START_COOLDOWN_MS = 2000;
const SERVICE_RECONNECT_MAX_MS = 5000;

export type TobiiFreeTrackerProcessOptions = {
  resolveExtraResource?: (...segments: string[]) => string;
  socketName?: string;
  calibrationDirectory?: string;
  observeOnly?: boolean;
};

export class TobiiFreeTrackerProcess extends EventEmitter implements EyeTrackerProcess {
  private readonly resolveExtraResource: (...segments: string[]) => string;
  private process?: ChildProcess;
  private socket?: Socket;
  private helperReady = false;
  private buffer = "";
  private bounds: EyeTrackerBound[] = [];
  private screenRect = { x: 0, y: 0, width: 1, height: 1 };
  private timeout = 1000;
  private scaleFactor = 1;
  private readonly extraOffsetX = Number(process.env.TOBIIFREE_GAZE_OFFSET_X || 0);
  private readonly extraOffsetY = Number(process.env.TOBIIFREE_GAZE_OFFSET_Y || 0);
  private currentIndex?: number;
  private enteredAt = 0;
  private clicked = false;
  private requestId = 1;
  private gazeSamples = 0;
  private lastDebugAt = 0;
  private debugEnabled = false;
  private boundsLogged = false;
  private displayLogged = false;
  private destroyed = false;
  private reconnectAttempt = 0;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private lastServiceStartAt = 0;
  private lastAutoApplyAt = 0;
  private pending = new Map<number, PendingRequest>();
  private readyWaiters: PendingReady[] = [];
  private readonly socketPath: string = "";
  private readonly calibrationDirectory: string;
  private readonly calibrationPath: string;
  private readonly softwareCalibrationPath: string;
  private readonly observeOnly: boolean;
  private calibrationWatcher?: FSWatcher;
  private calibrationLoadId = 0;
  private calibrationLoad?: Promise<void>;
  private softwareCalibration?: SoftwareCalibration;
  private calibrationSamples: SoftwareCalibrationSample[] = [];
  private recentGazePoints: RecentGazePoint[] = [];
  private status: TobiiStatus = {
    state: "service_starting",
    mode: "socket-service",
    message: "Запуск службы Tobii",
    socketPath: this.socketPath,
    deviceFound: false,
    updatedAt: Date.now()
  };

  constructor (options: TobiiFreeTrackerProcessOptions = {}) {
    super();
    this.resolveExtraResource = options.resolveExtraResource || resolvePackageExtraResource;
    this.calibrationDirectory = options.calibrationDirectory ?? app.getPath("userData");
    this.calibrationPath = join(this.calibrationDirectory, "tobiifree-calibration.bin");
    this.softwareCalibrationPath = join(this.calibrationDirectory, "tobiifree-software-calibration.json");
    this.observeOnly = options.observeOnly ?? false;
    const socketName = options.socketName || "su.linka.tobii";
    this.socketPath = process.env.TOBIIFREE_SERVICE_SOCKET || join(tmpdir(), `${socketName}.${typeof process.getuid === "function" ? process.getuid() : "user"}.sock`);
    this.status.socketPath = this.socketPath;
    this.connectToService();
    if (this.observeOnly) {
      this.watchSoftwareCalibration();
      void this.loadSoftwareCalibration();
    }
  }

  on<K extends TobiiFreeEventName> (event: K, listener: (...args: TobiiFreeEvents[K]) => void): this {
    return super.on(event, listener);
  }

  emit<K extends TobiiFreeEventName> (event: K, ...args: TobiiFreeEvents[K]): boolean {
    return super.emit(event, ...args);
  }

  getStatus () {
    return this.status;
  }

  setBounds (bounds: EyeTrackerBound[]) {
    this.bounds = bounds;
    if (!this.boundsLogged) {
      this.boundsLogged = true;
      console.warn("[tobiifree-helper] bounds received", { count: bounds.length });
    }
  }

  setTimeout (value: number) {
    this.timeout = value;
  }

  setScaleFactor (value: number) {
    this.scaleFactor = value;
  }

  setScreenRect (x: number, y: number, width: number, height: number) {
    this.screenRect = { x, y, width, height };
    this.displayLogged = false;
    if (this.observeOnly) {
      this.softwareCalibration = undefined;
      void this.loadSoftwareCalibration();
    }
  }

  setDebugEnabled (value: boolean) {
    this.debugEnabled = value;
  }

  async initialize () {
    await this.waitForHelperReady(15000);
  }

  destroy () {
    this.destroyed = true;
    this.calibrationLoadId += 1;
    this.calibrationWatcher?.close();
    this.calibrationWatcher = undefined;
    this.resetTarget(true);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.socket?.destroy();
    this.socket = undefined;
    for (const [, request] of this.pending) {
      clearTimeout(request.timer);
      request.reject(new Error("TobiiFree helper stopped"));
    }
    this.pending.clear();
    for (const waiter of this.readyWaiters) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("TobiiFree helper stopped"));
    }
    this.readyWaiters = [];
  }

  async startCalibration () {
    this.requireController();
    this.resetTarget(true);
    this.calibrationSamples = [];
    await this.sendCommand("calibration.start");
  }

  async addCalibrationPoint (x: number, y: number) {
    this.requireController();
    this.rememberSoftwareCalibrationPoint({ x, y });
    await this.sendCommand("calibration.addPoint", { x, y });
  }

  async finishCalibration () {
    this.requireController();
    const blobBase64 = await this.sendCommand("calibration.finish", undefined, 30000);
    if (!blobBase64) return;
    await mkdir(this.calibrationDirectory, { recursive: true });
    await writeFile(this.calibrationPath, Buffer.from(blobBase64, "base64"));
    await this.saveSoftwareCalibration();
  }

  async applySavedCalibration () {
    if (this.observeOnly) {
      await this.loadSoftwareCalibration();
      return !!this.softwareCalibration;
    }
    let hardwareCalibrationApplied = false;
    try {
      const blob = await readFile(this.calibrationPath);
      await this.sendCommand("calibration.apply", { blobBase64: blob.toString("base64") }, 15000);
      hardwareCalibrationApplied = true;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        console.warn("[tobiifree-helper] could not apply saved calibration", error);
      }
    }

    await this.loadSoftwareCalibration();
    return hardwareCalibrationApplied || !!this.softwareCalibration;
  }

  restartService () {
    this.requireController();
    this.socket?.destroy();
    this.helperReady = false;
    this.rejectPending(new Error("Tobii service restart requested"));
    this.startService(true);
    this.scheduleReconnect("restart requested");
  }

  private connectToService () {
    if (this.destroyed) return;
    this.socket?.destroy();
    this.buffer = "";
    let connected = false;
    const socket = new Socket();
    this.socket = socket;
    this.updateStatus({
      state: this.reconnectAttempt > 0 ? "reconnecting" : "connecting",
      message: this.reconnectAttempt > 0 ? "Переподключение к службе Tobii" : "Подключение к службе Tobii",
      reconnectAttempt: this.reconnectAttempt,
      deviceFound: false
    });
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      connected = true;
      this.helperReady = true;
      this.reconnectAttempt = 0;
      this.resolveReadyWaiters();
      this.updateStatus({ state: "connecting", message: "Служба Tobii подключена", deviceFound: false });
      this.writeSocketCommand({ command: "subscribe.gaze" });
      this.writeSocketCommand({ command: "status.get" });
    });
    socket.on("data", (chunk) => this.onSocketData(chunk.toString()));
    socket.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED") {
        void rm(this.socketPath, { force: true });
      }
      console.warn("[tobiifree-helper] socket error", error.message);
      if (!connected) this.startService();
      this.updateStatus({
        state: "service_unavailable",
        message: "Служба Tobii недоступна, пробую запустить",
        lastError: error.message,
        deviceFound: false
      });
    });
    socket.on("close", () => {
      if (this.destroyed) return;
      this.helperReady = false;
      this.resetTarget(true);
      this.rejectPending(new Error("Tobii service disconnected"));
      this.scheduleReconnect("socket closed");
    });
    socket.connect(this.socketPath);
  }

  private startService (force = false) {
    const now = Date.now();
    if (!force && now - this.lastServiceStartAt < SERVICE_START_COOLDOWN_MS) return;
    this.lastServiceStartAt = now;
    const helperPath = app.isPackaged
      ? this.resolveExtraResource("bin", "tobiifree-helper", "index.mjs")
      : this.resolveExtraResource("bin", "tobiifree-helper", "index.mjs");
    const command = process.env.TOBIIFREE_HELPER_COMMAND || process.execPath;
    const args = process.env.TOBIIFREE_HELPER_COMMAND ? [] : [helperPath, "--service", "--socket", this.socketPath];
    const env = process.env.TOBIIFREE_HELPER_COMMAND
      ? { ...process.env, TOBIIFREE_SERVICE_SOCKET: this.socketPath }
      : { ...process.env, ELECTRON_RUN_AS_NODE: "1", TOBIIFREE_SERVICE_SOCKET: this.socketPath };

    this.updateStatus({ state: "service_starting", message: "Запуск фоновой службы Tobii", deviceFound: false });
    const child = spawn(command, args, {
      env,
      detached: true,
      stdio: "ignore"
    });
    this.process = child;
    child.unref();
    child.on("error", (error) => {
      this.updateStatus({
        state: "service_unavailable",
        message: "Не удалось запустить службу Tobii",
        lastError: error.message,
        deviceFound: false
      });
      console.warn("[tobiifree-helper] failed to start service", error);
    });
    child.on("exit", (code, signal) => {
      if (this.destroyed) return;
      console.warn("[tobiifree-helper] service exited", { code, signal });
      if (!this.helperReady) {
        this.updateStatus({
          state: "service_unavailable",
          message: "Служба Tobii завершилась до подключения",
          lastError: `exit ${code ?? signal ?? "unknown"}`,
          deviceFound: false
        });
      }
    });
  }

  private scheduleReconnect (reason: string) {
    if (this.destroyed || this.reconnectTimer) return;
    this.reconnectAttempt += 1;
    const delay = Math.min(SERVICE_RECONNECT_MAX_MS, 500 * this.reconnectAttempt);
    this.updateStatus({
      state: "reconnecting",
      message: "Переподключение к Tobii",
      reconnectAttempt: this.reconnectAttempt,
      lastError: reason,
      deviceFound: false
    });
    this.startService();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connectToService();
    }, delay);
  }

  private onSocketData (data: string) {
    this.buffer += data;
    const lines = this.buffer.split(/\r?\n/);
    this.buffer = lines.pop() || "";

    for (const line of lines) {
      this.onLine(line.trim());
    }
  }

  private onLine (line: string) {
    if (!line) return;
    if (!line.startsWith("{")) {
      if (line === "invalid") this.resetTarget();
      if (line.startsWith("gaze:")) this.onGaze(line.slice("gaze:".length));
      if (line.startsWith("error:")) console.warn("[tobiifree-helper]", line);
      return;
    }
    this.onJsonLine(line);
  }

  private onJsonLine (line: string) {
    let message: HelperMessage;
    try {
      message = JSON.parse(line) as HelperMessage;
    } catch {
      console.warn("[tobiifree-helper] invalid json");
      if (this.debugEnabled) console.warn("[tobiifree-helper] invalid json payload", line);
      return;
    }
    if (message.type === "status") {
      const status = this.stripMessageType(message);
      this.updateStatus({ ...status, socketPath: this.socketPath });
      if (status.deviceFound && (status.state === "connected" || status.state === "tracking")) {
        this.maybeAutoApplySavedCalibration();
      }
      return;
    }
    if (message.type === "gaze") {
      if (this.observeOnly && !Number.isFinite(message.timestamp)) {
        this.resetTarget();
        return;
      }
      this.updateStatus({ lastGazeAt: this.observeOnly ? message.timestamp : message.timestamp || Date.now(), deviceFound: true });
      this.onGaze(`${message.x},${message.y}`, message.timestamp);
      return;
    }
    if (message.type === "invalid") {
      this.resetTarget();
      return;
    }
    if (message.type === "diagnostic") {
      if (message.level === "error") {
        console.warn("[tobiifree-helper] diagnostic error");
        if (this.debugEnabled) console.warn("[tobiifree-helper]", message.message, message.data);
      }
      return;
    }
    if (message.type !== "response" || message.id === undefined) return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.ok) {
      if (message.status) this.updateStatus({ ...this.stripMessageType(message.status), socketPath: this.socketPath });
      pending.resolve(message.blobBase64);
      return;
    }
    pending.reject(new Error(message.error || "TobiiFree helper command failed"));
  }

  private sendCommand (command: string, payload: Record<string, unknown> = {}, timeoutMs = 10000) {
    return this.waitForHelperReady(timeoutMs).then(() => {
      if (!this.socket || this.socket.destroyed || !this.socket.writable) {
        return Promise.reject(new Error("Tobii service is not running"));
      }

      const id = this.requestId++;
      const message = JSON.stringify({ id, command, ...payload }) + "\n";
      return new Promise<string | undefined>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`Tobii service command timed out: ${command}`));
        }, timeoutMs);
        this.pending.set(id, { resolve, reject, timer });
        this.socket?.write(message, (error) => {
          if (!error) return;
          this.pending.delete(id);
          clearTimeout(timer);
          reject(error);
        });
      });
    });
  }

  private writeSocketCommand (payload: Record<string, unknown>) {
    if (!this.socket || this.socket.destroyed || !this.socket.writable) return;
    this.socket.write(`${JSON.stringify(payload)}\n`);
  }

  private waitForHelperReady (timeoutMs: number) {
    if (this.helperReady) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.readyWaiters = this.readyWaiters.filter((waiter) => waiter.timer !== timer);
        reject(new Error("Tobii service is not ready. Check that Tobii service can start."));
      }, timeoutMs);
      this.readyWaiters.push({ resolve, reject, timer });
    });
  }

  private resolveReadyWaiters () {
    for (const waiter of this.readyWaiters) {
      clearTimeout(waiter.timer);
      waiter.resolve();
    }
    this.readyWaiters = [];
  }

  private rejectReadyWaiters (error: Error) {
    for (const waiter of this.readyWaiters) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.readyWaiters = [];
  }

  private rejectPending (error: Error) {
    for (const [, request] of this.pending) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.pending.clear();
  }

  private updateStatus (patch: Partial<TobiiStatus>) {
    this.status = {
      ...this.status,
      ...patch,
      mode: patch.mode || "socket-service",
      socketPath: this.socketPath,
      updatedAt: Date.now()
    };
    this.emit("status", this.status);
  }

  private stripMessageType (status: Partial<TobiiStatus> & { type?: string }) {
    const safeStatus = { ...status };
    delete safeStatus.type;
    return safeStatus;
  }

  private maybeAutoApplySavedCalibration () {
    if (this.observeOnly) return;
    const now = Date.now();
    if (now - this.lastAutoApplyAt < 10000) return;
    this.lastAutoApplyAt = now;
    void this.applySavedCalibration().catch((error) => console.warn("[tobiifree-helper] could not auto-apply saved calibration", error));
  }

  private onGaze (payload: string, timestamp = Number.NaN) {
    if (this.observeOnly && !Number.isFinite(timestamp)) {
      this.resetTarget();
      return;
    }
    const [x, y] = payload.split(",").map(Number);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      this.resetTarget();
      return;
    }

    const rawPoint = { x, y };
    if (!this.observeOnly) this.rememberRecentGazePoint(rawPoint);
    const calibratedPoint = this.applySoftwareCalibration(rawPoint);
    const normalizedPoint = {
      x: this.clamp01(calibratedPoint.x),
      y: this.clamp01(calibratedPoint.y)
    };
    const hitPoint = this.toScaledScreenPoint(normalizedPoint.x, normalizedPoint.y);
    const screenPoint = this.toDipPoint(hitPoint);
    this.emit("gaze", {
      x: screenPoint.x,
      y: screenPoint.y,
      valid: true,
      source: "tobii",
      timestamp: this.observeOnly ? timestamp : Date.now()
    });
    const index = this.bounds.findIndex((bound) => {
      return hitPoint.x >= bound.x && hitPoint.x <= bound.x + bound.width &&
        hitPoint.y >= bound.y && hitPoint.y <= bound.y + bound.height;
    });
    this.gazeSamples += 1;
    this.emitDebugState(rawPoint, normalizedPoint, screenPoint, index);
    if (this.debugEnabled && (this.gazeSamples === 1 || this.gazeSamples % 120 === 0)) {
      console.warn("[tobiifree-helper] gaze sample", {
        raw: rawPoint,
        normalized: normalizedPoint,
        screen: screenPoint,
        hit: hitPoint,
        bounds: this.bounds.length,
        index,
        softwareCalibration: this.softwareCalibration
      });
    }

    if (index < 0) {
      this.resetTarget();
      return;
    }

    this.enterTarget(index);
    this.clickIfReady(index);
  }

  private toScaledScreenPoint (x: number, y: number) {
    const display = screen.getPrimaryDisplay();
    if (this.debugEnabled && !this.displayLogged) {
      this.displayLogged = true;
      console.warn("[tobiifree-helper] display metrics", {
        bounds: display.bounds,
        workArea: display.workArea,
        scaleFactor: display.scaleFactor,
        screenRect: this.screenRect,
        extraOffset: { x: this.extraOffsetX, y: this.extraOffsetY }
      });
    }
    return {
      x: Math.round((this.screenRect.x + x * this.screenRect.width + this.extraOffsetX) * this.scaleFactor),
      y: Math.round((this.screenRect.y + y * this.screenRect.height + this.extraOffsetY) * this.scaleFactor)
    };
  }

  private toDipPoint (point: GazePoint) {
    const scaleFactor = this.scaleFactor || 1;
    return {
      x: point.x / scaleFactor,
      y: point.y / scaleFactor
    };
  }

  private emitDebugState (raw: GazePoint, normalized: GazePoint, point: GazePoint, hitIndex: number) {
    const now = Date.now();
    if (!this.debugEnabled || now - this.lastDebugAt < 250) return;
    this.lastDebugAt = now;
    this.emit("debug", {
      raw,
      normalized,
      screen: point,
      screenRect: this.screenRect,
      boundsCount: this.bounds.length,
      hitIndex,
      softwareCalibration: !!this.softwareCalibration,
      scaleFactor: this.scaleFactor
    });
  }

  private rememberRecentGazePoint (point: GazePoint) {
    this.recentGazePoints.push({ ...point, time: Date.now() });
    if (this.recentGazePoints.length > 90) this.recentGazePoints.shift();
  }

  private rememberSoftwareCalibrationPoint (target: GazePoint) {
    const now = Date.now();
    const samples = this.recentGazePoints.filter((point) => now - point.time < 1200);
    if (samples.length === 0) {
      if (this.debugEnabled) console.warn("[tobiifree-helper] no recent gaze samples for software calibration", { target });
      return;
    }
    const raw = samples.reduce((acc, point) => ({ x: acc.x + point.x, y: acc.y + point.y }), { x: 0, y: 0 });
    raw.x /= samples.length;
    raw.y /= samples.length;
    this.calibrationSamples.push({ raw, target });
    if (this.debugEnabled) console.warn("[tobiifree-helper] software calibration point", { raw, target, samples: samples.length });
  }

  private async saveSoftwareCalibration () {
    if (this.calibrationSamples.length < 2) {
      console.warn("[tobiifree-helper] not enough software calibration points", { count: this.calibrationSamples.length });
      return;
    }
    const calibration = this.fitSoftwareCalibration(this.calibrationSamples);
    this.softwareCalibration = calibration;
    await mkdir(this.calibrationDirectory, { recursive: true });
    await writeFile(this.softwareCalibrationPath, JSON.stringify(calibration, undefined, 2));
    if (this.debugEnabled) console.warn("[tobiifree-helper] software calibration saved", calibration);
  }

  private requireController () {
    if (this.observeOnly) throw new Error("Tobii observe-only mode does not allow calibration or service restart");
  }

  private watchSoftwareCalibration () {
    try {
      this.calibrationWatcher = watch(this.calibrationDirectory, { persistent: false }, (_event, filename) => {
        if (!this.destroyed && (!filename || filename.toString() === "tobiifree-software-calibration.json")) {
          void this.loadSoftwareCalibration();
        }
      });
      this.calibrationWatcher.on("error", () => {
        console.warn("[tobiifree-helper] software calibration watch failed");
      });
    } catch {
      // shortcut: the shared directory must exist at startup; recreate the observer if it is created later.
      console.warn("[tobiifree-helper] software calibration watch unavailable");
    }
  }

  private loadSoftwareCalibration (): Promise<void> {
    const loadId = ++this.calibrationLoadId;
    this.calibrationLoad = this.readSoftwareCalibration(loadId);
    return this.calibrationLoad;
  }

  private async readSoftwareCalibration (loadId: number): Promise<void> {
    try {
      const contents = await readFile(this.softwareCalibrationPath, "utf8");
      if (this.destroyed) return;
      if (loadId !== this.calibrationLoadId) return this.calibrationLoad;
      const calibration = JSON.parse(contents) as Partial<SoftwareCalibration>;
      if (this.observeOnly) {
        this.softwareCalibration = this.transformObserverCalibration(calibration);
        if (this.debugEnabled) console.warn("[tobiifree-helper] software calibration loaded", this.softwareCalibration);
        return;
      }
      if (calibration.version !== 2 || !calibration.x || !calibration.y || !calibration.samples) {
        if (this.debugEnabled) console.warn("[tobiifree-helper] ignoring old software calibration", calibration);
        this.softwareCalibration = undefined;
        return;
      }
      if (!calibration.context || !this.isCalibrationContextCompatible(calibration.context)) {
        if (this.debugEnabled) console.warn("[tobiifree-helper] ignoring software calibration for different display", {
          saved: calibration.context,
          current: this.createSoftwareCalibrationContext()
        });
        this.softwareCalibration = undefined;
        return;
      }
      this.softwareCalibration = calibration as SoftwareCalibration;
      if (this.debugEnabled) console.warn("[tobiifree-helper] software calibration loaded", this.softwareCalibration);
    } catch (error) {
      if (this.destroyed) return;
      if (loadId !== this.calibrationLoadId) return this.calibrationLoad;
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        this.softwareCalibration = undefined;
        console.warn("[tobiifree-helper] no software calibration found; using raw gaze mapping");
        return;
      }
      console.warn("[tobiifree-helper] could not load software calibration");
      if (this.debugEnabled) console.warn("[tobiifree-helper] software calibration load error", error);
      this.softwareCalibration = undefined;
    }
  }

  private transformObserverCalibration (calibration: Partial<SoftwareCalibration>): SoftwareCalibration | undefined {
    const current = this.createSoftwareCalibrationContext();
    const context = calibration.context;
    const validRect = (rect?: RectLike) => !!rect &&
      [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) && rect.width > 0 && rect.height > 0;
    if (calibration.version !== 2 || !calibration.x || !calibration.y ||
      ![calibration.x.a, calibration.x.b, calibration.y.a, calibration.y.b].every(Number.isFinite) ||
      !context?.display || !validRect(context.screenRect) || !validRect(current.screenRect) ||
      !validRect(context.display.bounds) || !validRect(context.display.workArea) ||
      !validRect(current.display.bounds) || !validRect(current.display.workArea) ||
      !Number.isFinite(context.display.scaleFactor) || context.display.scaleFactor <= 0 ||
      !Number.isFinite(current.display.scaleFactor) || current.display.scaleFactor <= 0 ||
      Math.abs(context.display.scaleFactor - current.display.scaleFactor) >= 0.001 ||
      !this.areRectsClose(context.display.bounds, current.display.bounds, 2) ||
      !this.areRectsClose(context.display.workArea, current.display.workArea, 2)) return undefined;
    const saved = context.screenRect;
    const rect = current.screenRect;
    const x = {
      a: calibration.x.a * saved.width / rect.width,
      b: (saved.x - rect.x + saved.width * calibration.x.b) / rect.width
    };
    const y = {
      a: calibration.y.a * saved.height / rect.height,
      b: (saved.y - rect.y + saved.height * calibration.y.b) / rect.height
    };
    if (![x.a, x.b, y.a, y.b].every(Number.isFinite)) return undefined;
    return { version: 2, x, y, samples: [], context: current };
  }

  private fitSoftwareCalibration (samples: SoftwareCalibrationSample[]): SoftwareCalibration {
    return {
      version: 2,
      x: this.fitAxis(samples.map((sample) => ({ raw: sample.raw.x, target: sample.target.x }))),
      y: this.fitAxis(samples.map((sample) => ({ raw: sample.raw.y, target: sample.target.y }))),
      samples,
      context: this.createSoftwareCalibrationContext()
    };
  }

  private createSoftwareCalibrationContext (): SoftwareCalibrationContext {
    const display = screen.getDisplayMatching(this.screenRect);
    return {
      display: {
        bounds: { ...display.bounds },
        workArea: { ...display.workArea },
        scaleFactor: display.scaleFactor
      },
      screenRect: { ...this.screenRect }
    };
  }

  private isCalibrationContextCompatible (context: SoftwareCalibrationContext) {
    const current = this.createSoftwareCalibrationContext();
    return Math.abs(context.display.scaleFactor - current.display.scaleFactor) < 0.001 &&
      this.areRectsClose(context.display.bounds, current.display.bounds, 2) &&
      this.areRectsClose(context.display.workArea, current.display.workArea, 2) &&
      this.areRectsClose(context.screenRect, current.screenRect, 8);
  }

  private areRectsClose (a: RectLike, b: RectLike, tolerance: number) {
    return Math.abs(a.x - b.x) <= tolerance &&
      Math.abs(a.y - b.y) <= tolerance &&
      Math.abs(a.width - b.width) <= tolerance &&
      Math.abs(a.height - b.height) <= tolerance;
  }

  private fitAxis (samples: Array<{ raw: number, target: number }>): SoftwareCalibrationAxis {
    const rawMean = samples.reduce((sum, sample) => sum + sample.raw, 0) / samples.length;
    const targetMean = samples.reduce((sum, sample) => sum + sample.target, 0) / samples.length;
    const variance = samples.reduce((sum, sample) => sum + Math.pow(sample.raw - rawMean, 2), 0);
    if (variance === 0) return { a: 1, b: 0 };
    const covariance = samples.reduce((sum, sample) => sum + (sample.raw - rawMean) * (sample.target - targetMean), 0);
    const a = covariance / variance;
    return { a, b: targetMean - a * rawMean };
  }

  private applySoftwareCalibration (point: GazePoint): GazePoint {
    if (!this.softwareCalibration) return point;
    return {
      x: this.softwareCalibration.x.a * point.x + this.softwareCalibration.x.b,
      y: this.softwareCalibration.y.a * point.y + this.softwareCalibration.y.b
    };
  }

  private clamp01 (value: number) {
    return Math.max(0, Math.min(1, value));
  }

  private enterTarget (index: number) {
    if (this.currentIndex === index) return;
    this.resetTarget();
    this.currentIndex = index;
    this.enteredAt = Date.now();
    this.clicked = false;
    console.warn("[tobiifree-helper] enter", { index });
    this.emit("enter", index);
  }

  private clickIfReady (index: number) {
    if (this.clicked) return;
    if (Date.now() - this.enteredAt < this.timeout) return;
    this.clicked = true;
    console.warn("[tobiifree-helper] click", { index });
    this.emit("click", index, 1);
  }

  private resetTarget (silent = false) {
    if (this.currentIndex === undefined) return;
    this.currentIndex = undefined;
    this.enteredAt = 0;
    this.clicked = false;
    if (!silent) this.emit("exit");
  }
}
