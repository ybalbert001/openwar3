// What the adjutant says, kept ON SCREEN (design.md §4: "agent 的动作以文字持续显示在屏幕上") — OURS.
//
// A panel of its own rather than chat lines: a line of chat expires after a few seconds and
// would shove the player's own chat about, and what the adjutant is doing has to stay readable.
// Plain DOM over the stage, pointer-events off so it never takes a click meant for the map.

const MAX_LINES = 6;

export class AgentOverlay {
  private readonly root: HTMLDivElement;
  private readonly status: HTMLDivElement;
  private readonly log: HTMLDivElement;
  private lines: string[] = [];

  constructor() {
    const root = document.createElement("div");
    root.id = "ow3-agent";
    root.style.cssText = [
      "position:fixed", "left:12px", "top:44px", "z-index:50", "max-width:360px", "pointer-events:none",
      "font:13px/1.45 system-ui,sans-serif", "color:#f3e6b0", "text-shadow:0 1px 2px #000,0 0 3px #000",
      "background:rgba(0,0,0,.35)", "padding:6px 10px", "border-left:2px solid #c9a94a",
    ].join(";");
    this.status = document.createElement("div");
    this.status.style.cssText = "color:#c9a94a;font-weight:600";
    this.log = document.createElement("div");
    root.append(this.status, this.log);
    document.body.append(root);
    this.root = root;
    this.setStatus(false, false);
  }

  setStatus(connected: boolean, summoned: boolean): void {
    this.status.textContent = !connected
      ? "副官：未连接 agent_engine"
      : summoned ? "副官：指挥中" : "副官：待命（选中造好的祭坛点「召唤副官」，或输入 /agent）";
  }

  /** The standing intents, one line, under the status. */
  setIntents(text: string): void {
    this.status.title = text;
    let el = this.root.querySelector<HTMLDivElement>("[data-intents]");
    if (!el) {
      el = document.createElement("div");
      el.dataset.intents = "1";
      el.style.cssText = "color:#bcd;font-size:12px";
      this.root.insertBefore(el, this.log);
    }
    el.textContent = text;
  }

  say(text: string): void {
    this.lines.push(text);
    if (this.lines.length > MAX_LINES) this.lines.shift();
    this.log.replaceChildren(...this.lines.map((l) => {
      const d = document.createElement("div");
      d.textContent = `› ${l}`;
      return d;
    }));
  }

  remove(): void {
    this.root.remove();
  }
}
