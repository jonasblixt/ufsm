// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * The link from `ufsm mcp` to a running editor: the shell's agent control channel (apps/editor/src-tauri/src/agents.rs).
 * The editor writes its port and a token made at every start to `control/current.port` and `control/token` in its
 * config folder while Settings › Agents is on. The link is one TCP connection to 127.0.0.1: a hello line with the
 * token, then JSON requests and replies, one per line, matched by id.
 */
import { readFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

/** The editor's config folder (Tauri's app_config_dir for se.blxt.ufsm); UFSM_CONFIG_DIR overrides it. */
export function editorConfigDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (env["UFSM_CONFIG_DIR"]) return env["UFSM_CONFIG_DIR"];
  const id = "se.blxt.ufsm";
  // an empty variable counts as unset (it would make the path relative to the working folder)
  if (platform === "win32") return join(env["APPDATA"] || join(homedir(), "AppData", "Roaming"), id);
  if (platform === "darwin") return join(homedir(), "Library", "Application Support", id);
  return join(env["XDG_CONFIG_HOME"] || join(homedir(), ".config"), id);
}

export interface Endpoint {
  port: number;
  token: string;
}

/**
 * Where a listening editor is: UFSM_CONTROL_PORT / UFSM_CONTROL_TOKEN, else the files in the config folder. undefined
 * when neither says (the editor is not running, or Settings › Agents is off).
 */
export function editorEndpoint(env: NodeJS.ProcessEnv = process.env, port?: number): Endpoint | undefined {
  const dir = join(editorConfigDir(env), "control");
  const read = (f: string): string | undefined => {
    try {
      return readFileSync(join(dir, f), "utf8").trim();
    } catch {
      return undefined;
    }
  };
  const p = port ?? Number(env["UFSM_CONTROL_PORT"] ?? read("current.port"));
  const token = env["UFSM_CONTROL_TOKEN"] ?? read("token");
  if (!Number.isInteger(p) || p <= 0 || !token) return undefined;
  return { port: p, token };
}

/** What a request to the editor failed with. */
export class LinkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LinkError";
  }
}

export class EditorLink {
  private nextId = 1;
  private readonly pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
  private ended = false;
  /** What the editor said about itself in its hello reply. */
  version = "";

  private constructor(private readonly socket: Socket) {}

  /** Connect and authenticate; rejects when nothing listens, the token is wrong or it takes longer than `timeoutMs`. */
  static connect(ep: Endpoint, timeoutMs = 2000): Promise<EditorLink> {
    return new Promise((resolve, reject) => {
      const socket = createConnection({ host: "127.0.0.1", port: ep.port });
      const link = new EditorLink(socket);
      const lines = createInterface({ input: socket, crlfDelay: Infinity });
      // the socket's own handler reports errors; readline re-emits them and must not crash the server
      lines.on("error", () => undefined);
      let greeted = false;
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new LinkError(`the uFSM editor at 127.0.0.1:${ep.port} did not answer`));
      }, timeoutMs);
      socket.on("error", (e) => {
        clearTimeout(timer);
        if (!greeted) reject(new LinkError(`no uFSM editor is listening at 127.0.0.1:${ep.port} (${e.message})`));
        link.fail(`the connection to the uFSM editor failed: ${e.message}`);
      });
      socket.on("close", () => {
        clearTimeout(timer);
        if (!greeted) reject(new LinkError("the uFSM editor closed the connection"));
        link.fail("the uFSM editor closed the connection (it may have quit, or Settings › Agents was turned off)");
      });
      lines.on("line", (line) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch {
          return;
        }
        if (!greeted) {
          greeted = true;
          clearTimeout(timer);
          if (msg["ok"] !== true) {
            socket.destroy();
            reject(
              new LinkError(`the uFSM editor refused the connection: ${String(msg["error"] ?? "unknown reason")}`),
            );
            return;
          }
          link.version = String(msg["version"] ?? "");
          resolve(link);
          return;
        }
        const id = Number(msg["id"]);
        const p = link.pending.get(id);
        if (!p) return;
        link.pending.delete(id);
        if (msg["error"] !== undefined) p.reject(new LinkError(String(msg["error"])));
        else p.resolve(msg["result"]);
      });
      socket.write(JSON.stringify({ hello: "ufsm-mcp", token: ep.token }) + "\n");
    });
  }

  get closed(): boolean {
    return this.ended;
  }

  /** One request; rejects with LinkError when the editor answers with an error or the connection goes away. */
  call(method: string, params: unknown): Promise<unknown> {
    if (this.ended) return Promise.reject(new LinkError("the connection to the uFSM editor is closed"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.write(JSON.stringify({ id, method, params }) + "\n");
    });
  }

  close(): void {
    // destroy, not end: nothing more is expected, and a half-open socket would keep the process alive
    this.socket.destroy();
    this.fail("closed");
  }

  private fail(message: string): void {
    this.ended = true;
    for (const p of this.pending.values()) p.reject(new LinkError(message));
    this.pending.clear();
  }
}
