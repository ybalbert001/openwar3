import type { RtsController } from "../game/rts";
import type { UnitDef } from "../data/units";
import { AgentDriver } from "./exec";
import { AgentLink, loopbackUrl } from "./link";
import { AgentOverlay } from "./overlay";
import { DEFAULT_AGENT_URL } from "./protocol";
import { AGENT_LOOK } from "./look";

// The WC3 agent's way INTO a match (design.md) — OURS. Off unless asked for:
//
//   ?agent            attach the adjutant to every match this page plays; the player summons it
//   ?agent=auto       …and summon it the moment the match starts (testing: no altar needed)
//   ?agenturl=ws://127.0.0.1:8765   where the agent_engine listens (loopback only)
//   ?agentunit=nw2w   which unit the adjutant's body is (a four-letter type id; ADJUTANT_UNIT)
//
// or, where there is no address bar (the desktop app), the same two values kept in
// localStorage as `ow3.agent` ("on" | "auto") and `ow3.agent.url`.
//
// It attaches the way the replay re-enactment does (`MapViewerScene.devSeatDriver`): the
// execution engine is the match's seat driver, ticked beside the computers.

interface Scene {
  devSeatDriver<D extends { tick(dt: number): void }>(make: (rts: RtsController, leave: (seat: number) => void) => D): D;
  agentSpawn(typeId: string, x: number, y: number, owner: number): Promise<number | null>;
  agentLook(typeId: string, look: Partial<UnitDef>): void;
}

/** The adjutant's body unless `?agentunit=` names another: the Orc Warlock, a neutral unit
 *  (`nw2w`, read off the player's own install like every other unit). Ours to choose — nothing
 *  in Warcraft III has an adjutant. */
const ADJUTANT_UNIT = "nw2w";

interface Attached {
  scene: Scene;
  rts: RtsController;
  driver: AgentDriver;
  link: AgentLink;
  overlay: AgentOverlay;
}

function setting(): { mode: "on" | "auto"; url: string; unit: string; look: boolean } | null {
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
  const unit = q.get("agentunit") ?? "";
  const named = /^[A-Za-z0-9]{4}$/.test(unit);
  // With no `?agentunit=`, the body is the Agent's own model on the stand-in type (agent/look.ts).
  return { mode: mode === "auto" ? "auto" : "on", url: safe, unit: named ? unit : ADJUTANT_UNIT, look: !named };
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
        const sim = parts.host.world;
        if (cfg.look) scene.agentLook(cfg.unit, AGENT_LOOK);
        // The entry box's words go where a line of chat goes (`AgentDriver.told`).
        const overlay: AgentOverlay = new AgentOverlay(() => sim.elapsed, (text) => driver.told(text));
        const driver: AgentDriver = new AgentDriver({
          host: parts.host, player: parts.localPlayer, starts: parts.starts, seed: parts.seed, melee: parts.melee,
          show: (text, who) => overlay.say(text, who),
          food: () => parts.food(parts.localPlayer),
          adjutantType: cfg.unit,
          spawn: (typeId, x, y, owner) => scene.agentSpawn(typeId, x, y, owner),
        });
        rts.agentGate = (cmd) => driver.gate(cmd);
        rts.agentHeard = (line) => driver.heard(line);
        rts.agentButton = (unitId) => driver.button(unitId);
        rts.agentSummon = () => void driver.summon();
        const race = parts.host.playerRace(parts.localPlayer) ?? "";
        const link = new AgentLink(cfg.url, driver, { map: document.title, player: parts.localPlayer, race }, () => {},
          (text, done) => overlay.think(text, done));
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
