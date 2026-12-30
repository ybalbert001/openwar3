// The adjutant's panel, kept ON SCREEN (design.md §4) — OURS.
//
//   status     connected or not, summoned or not
//   intents    what is standing right now, one line
//   thinking   what the model is thinking, as it is written — the line grows while the reply
//              streams in, and the last few stay (the same thought twice running is counted,
//              not repeated)
//   talk       what the player told it and what it answered
//   entry      a text box for the player's words, opened with the ` key (ENTRY_KEY)
//
// A panel of its own rather than chat lines: a line of chat expires after a few seconds and
// would shove the player's own chat about, and what the adjutant is doing has to stay readable.
// Plain DOM over the stage, pointer-events off (but for the entry box) so it never takes a
// click meant for the map.

/** The key that opens the entry box: the one left of "1". Nothing in Warcraft III or OpenWar3
 *  is bound to it. `KeyboardEvent.code`, so it is the same key under any keyboard layout or
 *  input method. */
export const ENTRY_KEY = "Backquote";

/** The key that means "the player has let go of ` — send what the input method writes". Sent by
 *  the Karabiner rule (`~/.config/karabiner/assets/complex_modifications/wc3-agent.json`) when the
 *  ` key comes up; no keyboard has it, so it is never pressed by hand. */
export const SEND_KEY = "F18";
/** Send once the text has stood still this long (the input method writes the words in after the
 *  key is let go, and may correct them once more). */
const SETTLE_MS = 100;
/** Give up waiting for words after this long; the box stays open for Enter. */
const SEND_WAIT_MS = 8000;

const TALK_LINES = 5;
const THOUGHT_LINES = 4;

interface Thought {
  at: string;
  text: string;
  times: number;
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, css: string, text = ""): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  e.style.cssText = css;
  e.textContent = text;
  return e;
};

/** Is the keystroke going into a text field rather than at the game? (ui/hud.ts `isTyping`.) */
const typing = (target: EventTarget | null): boolean => {
  const t = target as HTMLElement | null;
  return !!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable);
};

export class AgentOverlay {
  private readonly root: HTMLDivElement;
  private readonly status: HTMLDivElement;
  private readonly intents: HTMLDivElement;
  private readonly thinking: HTMLDivElement;
  private readonly talk: HTMLDivElement;
  private readonly hint: HTMLDivElement;
  private readonly entry: HTMLInputElement;
  private lines: Array<{ text: string; who: "agent" | "player"; times: number }> = [];
  private thoughts: Thought[] = [];
  /** The thought being written right now, or null between replies. */
  private live: string | null = null;
  private readonly onKey: (e: KeyboardEvent) => void;
  /** The auto-send armed by SEND_KEY, or null. */
  private sendTimer: ReturnType<typeof setInterval> | null = null;
  private composing = false;
  private changedAt = 0;

  /**
   * `clock` is the match's game time in seconds (a thought is stamped with it); `submit` takes
   * what the player typed into the entry box.
   */
  constructor(private readonly clock: () => number, private readonly submit: (text: string) => void) {
    const root = el("div", [
      "position:fixed", "left:12px", "top:44px", "z-index:50", "width:380px", "pointer-events:none",
      "font:13px/1.45 system-ui,sans-serif", "color:#f3e6b0", "text-shadow:0 1px 2px #000,0 0 3px #000",
      "background:rgba(0,0,0,.42)", "padding:6px 10px", "border-left:2px solid #c9a94a",
    ].join(";"));
    root.id = "ow3-agent";
    this.status = el("div", "color:#c9a94a;font-weight:600");
    this.intents = el("div", "color:#bcd;font-size:12px");
    this.thinking = el("div", "color:#9fc3d8;font-size:12px;font-style:italic;margin-top:3px");
    this.talk = el("div", "margin-top:3px");
    this.hint = el("div", "color:#8a8a8a;font-size:11px;margin-top:3px", "按 ` 键（数字 1 左边）对 Agent 下令");
    this.entry = el("input", [
      "display:none", "pointer-events:auto", "box-sizing:border-box", "width:100%", "margin-top:4px", "padding:4px 6px",
      "font:13px system-ui,sans-serif", "color:#fff", "background:rgba(0,0,0,.75)", "border:1px solid #c9a94a", "outline:none",
    ].join(";"));
    this.entry.type = "text";
    this.entry.maxLength = 120;
    this.entry.placeholder = "对 Agent 下令：回车发送，Esc 取消";
    this.entry.autocomplete = "off";
    root.append(this.status, this.intents, this.thinking, this.talk, this.hint, this.entry);
    document.body.append(root);
    this.root = root;

    // The entry box's own keys. Nothing it is given may reach the game: the game's handlers
    // already pass over a keystroke aimed at a text field (`isTyping`), and it is stopped here
    // as well for any that listens further up.
    this.entry.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.code === SEND_KEY) {
        e.preventDefault();
        this.armSend();
        return;
      }
      // Enter that only confirms an input method's candidate is not a send.
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Enter") this.send();
      else if (e.key === "Escape") this.closeEntry();
    });
    this.entry.addEventListener("compositionstart", () => (this.composing = true));
    this.entry.addEventListener("compositionend", () => {
      this.composing = false;
      this.changedAt = Date.now();
    });
    this.entry.addEventListener("input", () => (this.changedAt = Date.now()));
    this.entry.addEventListener("keyup", (e) => e.stopPropagation());
    this.entry.addEventListener("keypress", (e) => e.stopPropagation());
    this.entry.addEventListener("blur", () => this.closeEntry());

    this.onKey = (e) => {
      if (e.code !== ENTRY_KEY || e.repeat || e.ctrlKey || e.altKey || e.metaKey || typing(e.target)) return;
      e.preventDefault();
      e.stopPropagation();
      this.openEntry();
    };
    window.addEventListener("keydown", this.onKey, true);
    this.setStatus(false, false);
  }

  openEntry(): void {
    this.entry.value = "";
    this.entry.style.display = "block";
    this.hint.style.display = "none";
    this.entry.focus();
    // An input method may still put the key's own character in after the focus moves.
    setTimeout(() => {
      if (/^[`·~～]$/.test(this.entry.value)) this.entry.value = "";
    }, 0);
  }

  private send(): void {
    const text = this.entry.value.trim();
    this.closeEntry();
    if (text) this.submit(text);
  }

  /** ` was let go: send as soon as the input method's words have stood still for SETTLE_MS. */
  private armSend(): void {
    this.stopSend();
    const armedAt = Date.now();
    this.changedAt = armedAt;
    this.sendTimer = setInterval(() => {
      const now = Date.now();
      if (!this.composing && this.entry.value.trim() && now - this.changedAt >= SETTLE_MS) this.send();
      else if (now - armedAt >= SEND_WAIT_MS) this.stopSend();
    }, 25);
  }

  private stopSend(): void {
    if (this.sendTimer !== null) clearInterval(this.sendTimer);
    this.sendTimer = null;
  }

  private closeEntry(): void {
    this.stopSend();
    if (this.entry.style.display === "none") return;
    this.entry.style.display = "none";
    this.hint.style.display = "block";
    this.entry.blur();
  }

  setStatus(connected: boolean, summoned: boolean): void {
    this.status.textContent = !connected
      ? "Agent：未连接 agent_engine"
      : summoned ? "Agent：指挥中" : "Agent：待命（选中造好的祭坛点「召唤 Agent」，或输入 /agent）";
  }

  /** The standing intents, one line, under the status. */
  setIntents(text: string): void {
    this.intents.textContent = text;
  }

  /** A line of talk: the adjutant's, or the player's own echoed back. */
  say(text: string, who: "agent" | "player" = "agent"): void {
    // The same line twice running is counted, not repeated: a long raid must not push what the
    // player said off the panel.
    const last = this.lines[this.lines.length - 1];
    if (last && last.text === text && last.who === who) last.times++;
    else this.lines.push({ text, who, times: 1 });
    if (this.lines.length > TALK_LINES) this.lines.shift();
    this.talk.replaceChildren(...this.lines.map((l) => {
      const body = `${l.who === "player" ? `你：${l.text}` : `› ${l.text}`}${l.times > 1 ? ` ×${l.times}` : ""}`;
      return el("div", l.who === "player" ? "color:#b9f0a8" : "", body);
    }));
  }

  /** The model's thinking: `text` is the line so far; `done` says it is whole. */
  think(text: string, done: boolean): void {
    text = text.trim();
    if (!done) {
      this.live = text;
    } else {
      this.live = null;
      const last = this.thoughts[this.thoughts.length - 1];
      if (text && last && last.text === text) last.times++;
      else if (text) {
        const t = Math.max(0, Math.floor(this.clock()));
        this.thoughts.push({ at: `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`, text, times: 1 });
        if (this.thoughts.length > THOUGHT_LINES) this.thoughts.shift();
      }
    }
    const rows = this.thoughts.map((t) => el("div", "", `${t.at} ${t.text}${t.times > 1 ? ` ×${t.times}` : ""}`));
    // The thought in progress, unless it is only the last one being written out again.
    const last = this.thoughts[this.thoughts.length - 1];
    if (this.live && !(last && last.text.startsWith(this.live))) rows.push(el("div", "color:#d6ecf7", `… ${this.live}`));
    this.thinking.replaceChildren(...rows);
  }

  remove(): void {
    window.removeEventListener("keydown", this.onKey, true);
    this.root.remove();
  }
}
