import type { RtsController } from "../game/rts";
import { AgentDriver } from "./exec";
import { AgentLink, loopbackUrl } from "./link";
import { AgentOverlay } from "./overlay";
import { DEFAULT_AGENT_URL } from "./protocol";

// The WC3 agent's way INTO a match (design.md) — OURS. Off unless asked for:
//
//   ?agent            attach the adjutant to every match this page plays; the player summons it
//   ?agent=auto       …and summon it the moment the match starts (testing: no altar needed)
//   ?agenturl=ws://127.0.0.1:8765   where the agent_engine listens (loopback only)
//
// or, where there is no address bar (the desktop app), the same two values kept in
// localStorage as `ow3.agent` ("on" | "auto") and `ow3.agent.url`.
//
// It attaches the way the replay re-enactment does (`MapViewerScene.devSeatDriver`): the
// execution engine is the match's seat driver, ticked beside the computers.

interface Scene {
  devSeatDriver<D extends { tick(dt: number): void }>(make: (rts: RtsController, leave: (seat: number) => void) => D): D;
}

interface Attached {
  scene: Scene;
  rts: RtsController;
  driver: AgentDriver;
  link: AgentLink;
  overlay: AgentOverlay;
}

function setting(): { mode: "on" | "auto"; url: string } | null {
  const q = new URLSearchParams(location.search);
  let mode: string | null = q.has("agent") ? q.get("agent") || "on" : null;
  let url: string | null = q.get("agenturl");
  try {
    mode ??= localStorage.getItem("ow3.agent");
    url ??= localStorage.getItem("ow3.agent.url");
  } catch {
    // no storage (a private window): the address bar is the only switch
  }
  if (!mode || mode === "off" || mode === "0") return null;
  const safe = loopbackUrl(url ?? DEFAULT_AGENT_URL);
  if (!safe) {
    console.warn(`[agent] ${url} is not a loopback ws:// address — the adjutant is not attached`);
    return null;
  }
  return { mode: mode === "auto" ? "auto" : "on", url: safe };
}

export function bootAgent(): void {
  const cfg = setting();
  if (!cfg) return;
  let at: Attached | null = null;
  const detach = (): void => {
    if (!at) return;
    at.link.close();
    at.overlay.remove();
    at.rts.agentGate = null;
    at.rts.agentHeard = null;
    at.rts.agentButton = null;
    at.rts.agentSummon = null;
    at = null;
  };
  const sceneNow = (): Scene | null =>
    (window as unknown as { openwar3?: { mapScene?: () => Scene | null } }).openwar3?.mapScene?.() ?? null;

  setInterval(() => {
    const scene = sceneNow();
    if (at && at.scene !== scene) detach();
    if (at) {
      at.overlay.setStatus(at.link.connected, at.driver.summoned);
      if (at.driver.summoned) at.overlay.setIntents(at.driver.summary());
      return;
    }
    if (!scene) return;
    try {
      let made: Attached | null = null;
      scene.devSeatDriver((rts) => {
        const parts = rts.agentParts();
        // No AI host: a replay, or a match with no computer seat — nothing to attach to.
        if (!parts.host) throw new Error("no AI host");
        const overlay = new AgentOverlay();
        const driver = new AgentDriver({
          host: parts.host, player: parts.localPlayer, starts: parts.starts, seed: parts.seed,
          show: (text) => overlay.say(text),
        });
        rts.agentGate = (cmd) => driver.gate(cmd);
        rts.agentHeard = (line) => driver.heard(line);
        rts.agentButton = (unitId) => driver.button(unitId);
        rts.agentSummon = () => void driver.summon();
        const race = parts.host.playerRace(parts.localPlayer) ?? "";
        const link = new AgentLink(cfg.url, driver, { map: document.title, player: parts.localPlayer, race }, () => {});
        made = { scene, rts, driver, link, overlay };
        if (cfg.mode === "auto") driver.summon(true);
        return driver;
      });
      at = made;
      console.info(`[agent] adjutant attached (${cfg.mode}), agent_engine at ${cfg.url}`);
    } catch {
      // "no match to drive": the scene is up, its controller not yet — next tick.
    }
  }, 500);
}
