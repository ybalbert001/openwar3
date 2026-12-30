import type { DataSource } from "./types";

// The Agent's body (src/agent/art.ts, made by tools/agent-model/convert.mjs from a CC0 robot):
// served at its own paths under `Units\OpenWar3\`, which no install has. Mounted only when the
// agent is switched on (`?agent`, or `ow3.agent` in localStorage — the same switches
// src/agent/boot.ts reads), so a plain game neither fetches nor lists it.

function key(path: string): string {
  return path.replace(/\//g, "\\").replace(/^\\+/, "").toLowerCase();
}

function agentOn(): boolean {
  if (typeof location === "undefined") return false;
  const q = new URLSearchParams(location.search);
  let mode: string | null = q.has("agent") ? q.get("agent") || "on" : null;
  try {
    mode ??= localStorage.getItem("ow3.agent");
  } catch {
    // no storage: the address bar is the only switch
  }
  return !!mode && mode !== "off" && mode !== "0";
}

function decodeBase64(text: string): Uint8Array {
  const bin = atob(text);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export class AgentArtDataSource implements DataSource {
  private art = new Map<string, Uint8Array>();
  private paths: string[] = [];

  private constructor(private base: DataSource) {}

  /** `base` with the Agent's files over it — or `base` itself when the agent is off. */
  static async over(base: DataSource): Promise<DataSource> {
    if (!agentOn()) return base;
    const { AGENT_ART } = await import("../agent/art");
    const source = new AgentArtDataSource(base);
    for (const [path, b64] of Object.entries(AGENT_ART)) {
      source.art.set(key(path), decodeBase64(b64));
      source.paths.push(path);
    }
    return source;
  }

  get label(): string {
    return `${this.base.label} + the Agent`;
  }

  exists(path: string): boolean {
    return this.art.has(key(path)) || this.base.exists(path);
  }

  async read(path: string): Promise<Uint8Array> {
    return this.art.get(key(path)) ?? this.base.read(path);
  }

  rawBytes(path: string): Uint8Array | null {
    return this.art.get(key(path)) ?? this.base.rawBytes(path);
  }

  list(): string[] {
    return [...this.base.list(), ...this.paths];
  }

  openArchive(path: string): DataSource | null {
    return this.base.openArchive?.(path) ?? null;
  }
}
