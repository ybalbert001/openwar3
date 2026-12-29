import type { AgentDriver } from "./exec";
import type { Hello, ToEngine, ToPage } from "./protocol";

// The page's end of the wire to the agent_engine (protocol.ts). The page DIALS — a page cannot
// listen — and only ever a loopback address (`loopbackUrl`): the agent_engine is a process on
// the player's own machine. It answers what it is asked (`get` → `state`, `intents` → `ack`)
// and pushes nothing but its `hello`.

/** How long to wait before dialling again after the socket closed. */
const RETRY_MS = 2000;

/** The agent_engine's address, or null when it is not a loopback WebSocket. The state of the
 *  player's match is sent down this socket, so it is never opened to another machine. */
export function loopbackUrl(raw: string): string | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== "ws:") return null;
    if (u.hostname !== "127.0.0.1" && u.hostname !== "localhost" && u.hostname !== "[::1]") return null;
    return u.toString();
  } catch {
    return null;
  }
}

export class AgentLink {
  private ws: WebSocket | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private greeted = false;
  connected = false;

  constructor(
    private readonly url: string,
    private readonly driver: AgentDriver,
    private readonly match: { map: string; player: number; race: string },
    private readonly onStatus: (connected: boolean) => void,
    /** The model's thinking, for the screen (protocol.ts `think`). */
    private readonly onThink: (text: string, done: boolean) => void,
  ) {
    this.dial();
  }

  private dial(): void {
    if (this.closed) return;
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url);
    } catch {
      this.retry();
      return;
    }
    this.ws = ws;
    this.greeted = false;
    ws.onopen = () => {
      this.connected = true;
      this.onStatus(true);
      // The socket may open while the loading screen is still up: greet when the world steps.
      const iv = setInterval(() => {
        if (this.ws !== ws || this.greet()) clearInterval(iv);
      }, 300);
    };
    ws.onmessage = (ev) => this.take(ev.data);
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.connected) this.onStatus(false);
      this.connected = false;
      this.retry();
    };
    ws.onerror = () => ws.close();
  }

  private retry(): void {
    if (this.closed || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.dial();
    }, RETRY_MS);
  }

  private send(msg: ToEngine): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  /** `hello`, once the match is stepping and its places are named. */
  private greet(): boolean {
    if (this.greeted) return true;
    if (!this.driver.ready()) return false;
    const hello: Hello = {
      t: "hello", proto: 1, map: this.match.map, player: this.match.player, race: this.match.race,
      places: this.driver.places, catalog: this.driver.catalog(), foes: this.driver.foes(),
    };
    this.send(hello);
    this.greeted = true;
    return true;
  }

  private take(data: unknown): void {
    if (typeof data !== "string") return;
    let msg: ToPage;
    try {
      msg = JSON.parse(data) as ToPage;
    } catch {
      return;
    }
    // Asked before the world has stepped: the answer is the greeting, sent when there is one.
    if (!this.greet()) return;
    if (msg.t === "get") this.send({ t: "state", id: msg.id, state: this.driver.state() });
    else if (msg.t === "intents") this.send({ t: "ack", id: msg.id, ...this.driver.apply(msg.intents ?? {}) });
    else if (msg.t === "say") this.driver.apply({ say: String(msg.text ?? "") });
    else if (msg.t === "think") this.onThink(String(msg.text ?? "").slice(0, 200), msg.done === true);
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.ws?.close();
    this.ws = null;
  }
}
