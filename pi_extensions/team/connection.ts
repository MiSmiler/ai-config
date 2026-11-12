import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";

export const MAX_TEXT_BYTES = 50 * 1024;
export const MAX_TEXT_LINES = 2000;
const MAX_FRAME_BYTES = 1024 * 1024;
const CONTROL_TIMEOUT_MS = 3000;

export interface Peer {
  id: string;
  name: string;
  cwd: string;
}

interface Endpoint {
  id: string;
  port: number;
  token: string;
}

export interface AvailableWorker extends Peer, Endpoint {}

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

function isEndpoint(value: unknown): value is Endpoint {
  if (!isObject(value)) return false;
  const validPort = Number.isInteger(value.port) && Number(value.port) > 0 && Number(value.port) <= 65535;
  return typeof value.id === "string" && typeof value.token === "string" && validPort;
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
  private token: string;
  private onRequest: (method: string, data: unknown) => unknown | Promise<unknown>;
  private onClose: (error: Error) => void;

  constructor(
    socket: Socket,
    token: string,
    onRequest: (method: string, data: unknown) => unknown | Promise<unknown>,
    onClose: (error: Error) => void,
  ) {
    this.socket = socket;
    this.token = token;
    this.onRequest = onRequest;
    this.onClose = onClose;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => this.receive(chunk));
    socket.on("error", (error) => this.close(error));
    socket.on("close", () => this.close());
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
      this.send({ type: "request", id, token: this.token, method, data });
    });
  }

  close(error = new Error("Team peer disconnected.")): void {
    if (this.closed) return;
    this.closed = true;
    this.socket.destroy();
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    this.onClose(error);
  }

  private send(message: object): void {
    if (!this.closed) this.socket.write(`${JSON.stringify(message)}\n`);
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
    if (!isObject(message) || typeof message.id !== "string") throw new Error("Invalid team frame.");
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
    if (!validRequest || message.token !== this.token) throw new Error("Invalid team request.");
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
  private token = randomUUID();
  private server?: Server;
  private channels = new Set<Channel>();
  private link?: Link;
  private connecting = false;
  private dispatching = false;
  private task?: { resolve(text: string): void; reject(error: Error): void; report?: string };

  private directory: string;
  private hooks: ConnectionHooks;

  constructor(directory: string, hooks: ConnectionHooks) {
    this.directory = directory;
    this.hooks = hooks;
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

  async start(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const server = createServer((socket) => this.createChannel(socket, this.token));
    this.server = server;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Could not open a local team port.");
      const endpoint: Endpoint = { id: this.id, token: this.token, port: address.port };
      await writeFile(this.registryPath(), JSON.stringify(endpoint), { encoding: "utf8", mode: 0o600 });
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  async discover(): Promise<AvailableWorker[]> {
    const files = await readdir(this.directory);
    const candidates = await Promise.all(files.filter((file) => file.endsWith(".json")).map(async (file) => {
      let channel: Channel | undefined;
      try {
        const endpoint: unknown = JSON.parse(await readFile(join(this.directory, file), "utf8"));
        if (!isEndpoint(endpoint) || endpoint.id === this.id) return undefined;
        channel = this.createChannel(createConnection({ host: "127.0.0.1", port: endpoint.port }), endpoint.token);
        const info = await channel.request("probe");
        if (!isPeer(info) || info.id !== endpoint.id) return undefined;
        if (!isObject(info) || info.available !== true) return undefined;
        return { ...endpoint, id: info.id, name: info.name, cwd: info.cwd };
      } catch {
        // Crashed sessions can leave registry files behind; only live endpoints are selectable.
        return undefined;
      } finally {
        channel?.close();
      }
    }));
    return candidates.filter((candidate): candidate is AvailableWorker => candidate !== undefined);
  }

  async connect(worker: AvailableWorker): Promise<void> {
    if (!this.available()) throw new Error("Only an idle, unconnected instance can select a worker.");
    this.connecting = true;
    const channel = this.createChannel(createConnection({ host: "127.0.0.1", port: worker.port }), worker.token);
    try {
      const peer = await channel.request("connect", this.info());
      if (!isPeer(peer) || peer.id !== worker.id || channel.closed) throw new Error("Invalid worker handshake.");
      this.link = { role: "leader", peer, channel };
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
    if (link?.role !== "leader") throw new Error("Connect to a worker with /team before dispatching a task.");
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

  async close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    for (const channel of this.channels) channel.close();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(this.registryPath(), { force: true });
  }

  private registryPath(): string {
    return join(this.directory, `${this.id}.json`);
  }

  private info(): Peer {
    const info = this.hooks.getInfo();
    return { id: this.id, name: info.name, cwd: info.cwd };
  }

  private available(): boolean {
    return !!this.server?.listening && !this.link && !this.connecting && this.hooks.getInfo().idle;
  }

  private createChannel(socket: Socket, token: string): Channel {
    const channel: Channel = new Channel(
      socket,
      token,
      (method, data) => this.handleRequest(channel, method, data),
      (error) => {
        this.channels.delete(channel);
        if (this.link?.channel !== channel) return;
        this.link = undefined;
        const task = this.task;
        this.task = undefined;
        task?.reject(error);
        this.hooks.onChange();
      },
    );
    this.channels.add(channel);
    return channel;
  }

  private handleRequest(channel: Channel, method: string, data: unknown): unknown | Promise<unknown> {
    if (method === "probe") return { ...this.info(), available: this.available() };
    if (method === "connect") {
      if (!this.available()) throw new Error("This instance is busy or already connected.");
      if (!isPeer(data) || data.id === this.id) throw new Error("Invalid leader handshake.");
      this.link = { role: "worker", peer: data, channel };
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
