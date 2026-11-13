import { randomUUID } from "node:crypto";
import { createConnection, createServer, type Server, type Socket } from "node:net";

export const MAX_TEXT_BYTES = 50 * 1024;
export const MAX_TEXT_LINES = 2000;
export const TEAM_PORT = 47631;
const PROTOCOL = "pi-team-v1";
const MAX_FRAME_BYTES = 1024 * 1024;
const CONTROL_TIMEOUT_MS = 3000;

export interface Peer {
  id: string;
  name: string;
  cwd: string;
}

interface ConnectionHooks {
  getInfo(): { name: string; cwd: string; idle: boolean };
  onTask(text: string): void;
  onChange(): void;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPeer(value: unknown): value is Peer {
  if (!isObject(value)) return false;
  return typeof value.id === "string" && typeof value.name === "string" && typeof value.cwd === "string";
}

function requireText(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("Team messages must contain non-empty text.");
  }
  const tooManyBytes = Buffer.byteLength(value, "utf8") > MAX_TEXT_BYTES;
  const tooManyLines = value.split("\n").length > MAX_TEXT_LINES;
  if (tooManyBytes || tooManyLines) {
    throw new Error("Team messages must fit within 50 KiB and 2000 lines. Send a shorter summary.");
  }
  return value;
}

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer?: ReturnType<typeof setTimeout>;
}

// A task request stays open until the worker reports and settles; control requests have short deadlines.
class Channel {
  private buffer = "";
  private pending = new Map<string, PendingRequest>();
  closed = false;
  private socket: Socket;
  private handshakeTimer: ReturnType<typeof setTimeout>;
  private onRequest: (method: string, data: unknown) => unknown | Promise<unknown>;
  private onClose: (error: Error) => void;

  constructor(
    socket: Socket,
    onRequest: (method: string, data: unknown) => unknown | Promise<unknown>,
    onClose: (error: Error) => void,
  ) {
    this.socket = socket;
    this.onRequest = onRequest;
    this.onClose = onClose;
    this.handshakeTimer = setTimeout(() => this.close(new Error("Team handshake timed out.")), CONTROL_TIMEOUT_MS);
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => this.receive(chunk));
    socket.on("error", (error) => this.close(error));
    socket.on("close", () => this.close());
  }

  activate(): void {
    clearTimeout(this.handshakeTimer);
  }

  request(method: string, data?: unknown, timeout = CONTROL_TIMEOUT_MS): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error("Team connection is closed."));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const pending: PendingRequest = { resolve, reject };
      if (timeout > 0) {
        pending.timer = setTimeout(() => this.close(new Error("Team request timed out.")), timeout);
      }
      this.pending.set(id, pending);
      this.send({ type: "request", id, method, data });
    });
  }

  close(error = new Error("Team peer disconnected.")): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.handshakeTimer);
    this.socket.destroy();
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    this.onClose(error);
  }

  private send(message: object): void {
    if (!this.closed) this.socket.write(`${JSON.stringify({ protocol: PROTOCOL, ...message })}\n`);
  }

  private receive(chunk: string): void {
    this.buffer += chunk;
    try {
      let newline: number;
      while (!this.closed && (newline = this.buffer.indexOf("\n")) !== -1) {
        const line = this.buffer.slice(0, newline);
        this.buffer = this.buffer.slice(newline + 1);
        if (Buffer.byteLength(line, "utf8") > MAX_FRAME_BYTES) throw new Error("Team frame is too large.");
        this.handle(JSON.parse(line));
      }
      if (Buffer.byteLength(this.buffer, "utf8") > MAX_FRAME_BYTES) throw new Error("Team frame is too large.");
    } catch {
      this.close(new Error("Invalid team message."));
    }
  }

  private handle(message: unknown): void {
    if (!isObject(message) || message.protocol !== PROTOCOL || typeof message.id !== "string") throw new Error("Invalid team frame.");
    if (message.type === "response") {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.ok === true) pending.resolve(message.data);
      else pending.reject(new Error(typeof message.error === "string" ? message.error : "Team request failed."));
      return;
    }
    const validRequest = message.type === "request" && typeof message.method === "string";
    if (!validRequest) throw new Error("Invalid team request.");
    void this.respond(message.id, message.method as string, message.data);
  }

  private async respond(id: string, method: string, data: unknown): Promise<void> {
    try {
      const result = await this.onRequest(method, data);
      this.send({ type: "response", id, ok: true, data: result });
    } catch (error) {
      const text = error instanceof Error ? error.message : "Team request failed.";
      this.send({ type: "response", id, ok: false, error: text });
    }
  }
}

interface Link {
  role: "leader" | "worker";
  peer: Peer;
  channel: Channel;
}

/** One session-scoped endpoint, with at most one peer and one in-flight task. */
export class TeamConnection {
  private id = randomUUID();
  private server?: Server;
  private listening?: Promise<void>;
  private closing?: Promise<void>;
  private channels = new Set<Channel>();
  private link?: Link;
  private connecting = false;
  private dispatching = false;
  private task?: { resolve(text: string): void; reject(error: Error): void; report?: string };

  private hooks: ConnectionHooks;
  private configuredPort: number;

  constructor(hooks: ConnectionHooks, port = TEAM_PORT) {
    this.hooks = hooks;
    this.configuredPort = port;
  }

  get role(): Link["role"] | undefined {
    return this.link?.role;
  }

  get peer(): Peer | undefined {
    return this.link?.peer;
  }

  get hasTask(): boolean {
    return this.task !== undefined;
  }

  get waiting(): boolean {
    return !!this.server?.listening && !this.link;
  }

  get port(): number {
    const address = this.server?.address();
    return address && typeof address !== "string" ? address.port : this.configuredPort;
  }

  async startLeader(): Promise<void> {
    this.requireUnconnectedIdle();
    const server = createServer((socket) => {
      if (this.server !== server) socket.destroy();
      else this.createChannel(socket);
    });
    this.server = server;
    server.on("error", (error) => {
      if (server.listening && this.server === server) void this.close(error);
    });
    this.listening = new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.configuredPort, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    try {
      await this.listening;
      if (this.server !== server) throw new Error("Team listener was cancelled.");
      this.configuredPort = this.port;
      this.hooks.onChange();
    } catch (error) {
      if (this.server === server) await this.close();
      else await this.closing;
      if (isObject(error) && error.code === "EADDRINUSE") {
        throw new Error(`Team port ${this.configuredPort} is already in use.`);
      }
      throw error;
    }
  }

  async connectWorker(): Promise<void> {
    this.requireUnconnectedIdle();
    this.connecting = true;
    const channel = this.createChannel(createConnection({ host: "127.0.0.1", port: this.configuredPort }));
    try {
      const peer = await channel.request("connect", this.info());
      if (!isPeer(peer) || peer.id === this.id || channel.closed) throw new Error("Invalid leader handshake.");
      if (!this.hooks.getInfo().idle) throw new Error("This instance became busy before pairing completed.");
      this.link = { role: "worker", peer, channel };
      channel.activate();
      this.hooks.onChange();
    } catch (error) {
      channel.close();
      throw error;
    } finally {
      this.connecting = false;
    }
  }

  async dispatch(text: string, signal?: AbortSignal): Promise<string> {
    const link = this.link;
    if (link?.role !== "leader") throw new Error("Pair using /team:leader and /team:worker before dispatching a task.");
    if (this.dispatching) throw new Error("A team task is already in progress.");
    requireText(text);
    signal?.throwIfAborted();
    const cancel = () => link.channel.close(new Error("Team dispatch cancelled. The worker may still be running."));
    signal?.addEventListener("abort", cancel, { once: true });
    this.dispatching = true;
    try {
      const report = await link.channel.request("task", text, 0);
      return requireText(report);
    } finally {
      signal?.removeEventListener("abort", cancel);
      this.dispatching = false;
    }
  }

  report(text: string): void {
    if (this.link?.role !== "worker" || !this.task) throw new Error("There is no leader task awaiting a report.");
    if (this.task.report !== undefined) throw new Error("A report is already prepared for this task.");
    this.task.report = requireText(text);
  }

  // A report is only delivered once Pi settles, so the next dispatch cannot race worker cleanup.
  finishTask(error?: Error): void {
    const task = this.task;
    if (!task) return;
    if (error) {
      this.task = undefined;
      task.reject(error);
      return;
    }
    if (task.report === undefined) return;
    this.task = undefined;
    task.resolve(task.report);
  }

  async close(error = new Error("Team peer disconnected.")): Promise<void> {
    if (this.closing) return this.closing;
    const server = this.server;
    const listening = this.listening;
    this.server = undefined;
    this.listening = undefined;
    this.link = undefined;
    const task = this.task;
    this.task = undefined;
    task?.reject(error);
    for (const channel of this.channels) channel.close(error);
    this.closing = (async () => {
      // A disconnect can arrive before listen() completes; release that port before allowing another start.
      await listening?.catch(() => {});
      if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    })();
    try {
      await this.closing;
    } finally {
      this.closing = undefined;
      this.hooks.onChange();
    }
  }

  private info(): Peer {
    const info = this.hooks.getInfo();
    return { id: this.id, name: info.name, cwd: info.cwd };
  }

  private requireUnconnectedIdle(): void {
    const hasConnection = this.server || this.link || this.connecting || this.closing;
    if (hasConnection) throw new Error("Already waiting, connecting, or connected. Use /team:disconnect first.");
    if (!this.hooks.getInfo().idle) throw new Error("Wait for this instance to become idle before connecting.");
  }

  private createChannel(socket: Socket): Channel {
    const channel: Channel = new Channel(
      socket,
      (method, data) => this.handleRequest(channel, method, data),
      (error) => {
        this.channels.delete(channel);
        if (this.link?.channel !== channel) return;
        void this.close(error);
      },
    );
    this.channels.add(channel);
    return channel;
  }

  private handleRequest(channel: Channel, method: string, data: unknown): unknown | Promise<unknown> {
    if (method === "connect") {
      if (!this.server?.listening || this.link) throw new Error("The leader is already connected or no longer waiting.");
      if (!this.hooks.getInfo().idle) throw new Error("The leader is busy. Try /team:worker again when it is idle.");
      if (!isPeer(data) || data.id === this.id) throw new Error("Invalid worker handshake.");
      this.link = { role: "leader", peer: data, channel };
      channel.activate();
      this.hooks.onChange();
      return this.info();
    }
    if (method !== "task") throw new Error("Unknown team request.");
    const validLeader = this.link?.role === "worker" && this.link.channel === channel;
    if (!validLeader) throw new Error("Only the connected leader can dispatch tasks.");
    if (this.task || !this.hooks.getInfo().idle) throw new Error("The worker is busy.");
    const text = requireText(data);
    return new Promise<string>((resolve, reject) => {
      this.task = { resolve, reject };
      try {
        this.hooks.onTask(text);
      } catch (error) {
        this.task = undefined;
        reject(error);
      }
    });
  }
}
