import type { Command } from "../game/commands";
import type { ChatLine } from "../game/chat";
import type { UnitDef } from "../data/units";
import type { PlayableRace } from "../data/races";
import { isOffField, type SimUnit } from "../sim/world";
import { AiPlayer, hostileToPlayer } from "../ai/aiPlayer";
import { MELEE_INSANE, MELEE_NORMAL } from "../ai/ids";
import { lumberCrew, type PlusHost } from "../ai/plus";
import { buildPlan, harvestPlan, type PlusCtx } from "../ai/plus/plan";
import { PLUS_RACES, rollStrategy, rollTransition, tableForDifficulty, type PlusRaceTable, type PlusStrategy } from "../ai/plus/races";
import { liveProfile, plusProfile, type PlusProfile } from "../ai/plus/profile";
import type { EnemyRead } from "../ai/plus/counter";
import {
  CLASSES, PICKS, VERBS,
  type AgentState, type CatalogEntry, type Intents, type Place, type Selector, type UnitClass, type UnitView, type Verb,
} from "./protocol";
import { buildPlaces } from "./places";

// The WC3 agent's EXECUTION ENGINE (design.md §2) — OURS, nothing here is Warcraft III's.
//
// It is a seat driver (`RtsController.seatDriver`): ticked in the AI phase beside the computers,
// and every order it gives leaves through `RtsController.execute` for the local player's seat —
// judged by the authority and recorded in a replay exactly as a computer's are. It never calls
// the model. What it holds is a set of STANDING intents the agent_engine sent:
//
//   the economy   `macro` and `want` — carried out by Computer+'s own plan (src/ai/plus/plan.ts:
//                 the harvest split, the build ladder, placement) on an `AiPlayer` seated on the
//                 PLAYER's seat, with the hero rows out of it. What the player asked for goes
//                 into the ladder right under the altar (`PlusCtx.agentRows`).
//   the army      one order per squad (`Verb` + a named place), re-issued only when a unit has
//                 fallen off it.
//   squads        which unit is in which squad.
//   focus         a selector per squad; the TARGET is computed here, every pass, from what the
//                 player can see (design.md §5: the model names the condition, the engine finds
//                 the unit — measured at 19–20 % when a 30B model is asked to find it itself).
//
// The hero is the player's (design.md §1): nothing here ever orders it, the build ladder never
// asks for one, and once the adjutant is summoned `gate` refuses the player's own orders to
// anything else.

/** How often the economy is re-planned, in game seconds. */
const MACRO_PERIOD = 1.0;
/** How often the squads are looked at. */
const ARMY_PERIOD = 0.5;
/** A unit this far from the hero is told to catch up. World units. */
const FOLLOW_DIST = 400;
/** The hero's fight: a hostile unit within this of the hero is the squad's business. */
const ENGAGE_RANGE = 900;
/** How far from its own middle a squad looks for a focus target or a worker to harass. */
const SQUAD_SIGHT = 1100;
/** A unit told to go somewhere and found idle further away than this is told again. */
const ARRIVE_DIST = 500;
/** A harassing squad comes home when it is down to this fraction of its life. */
const HARASS_RETREAT = 0.35;
/** A unit holding an order is not re-ordered inside this many game seconds. */
const REISSUE_SECS = 3;
/** How far from a hall of ours a unit still counts as "at the base" — the radius the AI reads
 *  a town as (`TOWN_RADIUS`, ai/aiPlayer.ts). World units. */
const BASE_RADIUS = 1600;
/** The base counts as safe again this long after the last enemy was seen in it. */
const THREAT_CLEAR_SECS = 8;
// What happens to an intent — refused, cut short, a squad pulled home hurt — is told to the
// PLAYER, on the panel, and never to the model: the model's context holds the state of the match
// and the player's words, not the execution engine's commentary (design.md §3, §4). Where such
// a thing is a FACT about the standing intents (a request waiting on its requirements, a squad
// this engine sent home) it is part of the state the model reads.

interface SquadOrder {
  verb: Verb;
  place: string;
}

export interface DriverParts {
  host: PlusHost;
  player: number;
  starts: ReadonlyArray<{ player: number; x: number; y: number }>;
  seed: number;
  /** A line for the player (the overlay): the adjutant's own, or the player's echoed back. */
  show(text: string, who?: "agent" | "player"): void;
  /** The food line as the player's resource bar shows it. Not `AiPlayer.foodUsed`, which also
   *  counts every job waiting in a queue — the build plan's own reservation: a state read off
   *  it said 13/11 and the model told the player they were over their food. */
  food(): { used: number; made: number };
  /** The adjutant's BODY: which unit type it wears, and how one is put on the map. */
  adjutantType: string;
  spawn(typeId: string, x: number, y: number, owner: number): Promise<number | null>;
}

/** How far from the altar the adjutant stands, toward the hall. World units. */
const ADJUTANT_STANDOFF = 300;

export class AgentDriver {
  /** design.md §1: nothing is driven until the player summons the adjutant. */
  summoned = false;
  macro: "auto" | "hold" = "auto";
  readonly want = new Map<string, number>();
  private readonly squadOf = new Map<number, number>();
  private readonly orders = new Map<number, SquadOrder>();
  private readonly focus = new Map<number, Selector>();
  /** Squads this engine pulled home hurt from a harass, until they are given another order. */
  private readonly sentHome = new Set<number>();
  private said: Array<{ t: number; text: string }> = [];
  private readonly issued = new Map<number, { key: string; t: number }>();
  private readonly ai: AiPlayer;
  private readonly table: PlusRaceTable;
  private readonly strategy: PlusStrategy;
  private readonly profile: PlusProfile;
  private readonly enemyRead: EnemyRead = { seen: 0, air: 0, armor: {}, pierce: 0 };
  places: Place[];
  private placesFinal = false;
  private macroT = 0;
  private armyT = 0;
  private chops: boolean | null = null;
  private threatNoted = -Infinity;
  private threatSeen = -Infinity;
  private underAttack = false;
  private heroDown = false;
  /** Type ids the agent_engine has been told the name of. */
  private readonly named = new Set<string>();

  constructor(private readonly p: DriverParts) {
    const { host, player } = p;
    const race = (host.playerRace(player) ?? "orc") as PlayableRace;
    const start = p.starts.find((s) => s.player === player) ?? { x: 0, y: 0 };
    // Seated at Normal so nothing reads it as a fog-cheating Insane seat; the PLAN is Insane's
    // (no army ceiling, every tier), with one hero — the player's own.
    this.ai = new AiPlayer(player, race, MELEE_NORMAL, host, start.x, start.y, p.seed);
    this.ai.bypassFog = false;
    this.ai.peonsRepair = true;
    this.table = tableForDifficulty(PLUS_RACES[race], false);
    this.profile = { ...plusProfile(MELEE_INSANE), heroes: 1 };
    const roll = (lo: number, hi: number): number => this.ai.randomInt(lo, hi);
    this.strategy = rollTransition(rollStrategy(this.table, this.profile.techTier, roll, false), roll);
    this.places = buildPlaces(host, player, p.starts);
  }

  private get world() {
    return this.p.host.world;
  }
  private get clock(): number {
    return this.world.elapsed;
  }
  private def(id: string): UnitDef | undefined {
    return this.p.host.registry.get(id);
  }

  // ======================================================================================
  //  The seat driver's turn
  // ======================================================================================

  /** The match is stepping and the places are named — the agent_engine may be greeted. The
   *  creep camps are clustered by the controller's first scan, a moment after the world starts,
   *  so the table is rebuilt until they are in it. */
  ready(): boolean {
    if (this.clock <= 0) return false;
    if (!this.placesFinal) {
      this.places = buildPlaces(this.p.host, this.p.player, this.p.starts);
      this.placesFinal = this.p.host.creepCamps().length > 0 || this.clock > 5;
    }
    // design.md §1: one hero only. The engine already has the rule a melee game caps its
    // heroes with (`TechState.heroLimit`, three in Blizzard.j) — the altar's card greys the
    // other heroes under it and the authority refuses them — so the cap is simply set to one.
    // Re-asserted, because the map's own melee init writes three after the match starts.
    const tech = this.world.tech;
    if (tech && tech.heroLimit(this.p.player) !== 1) tech.setMaxAllowed(this.p.player, "HERO", 1);
    return this.placesFinal;
  }

  tick(dt: number): void {
    this.ready();
    if (!this.summoned) return;
    this.macroT += dt;
    this.armyT += dt;
    if (this.macroT >= MACRO_PERIOD) {
      this.macroT = 0;
      this.macroPass();
    }
    if (this.armyT >= ARMY_PERIOD) {
      this.armyT = 0;
      this.armyPass();
    }
  }

  /** The player's hero — the one unit that is not ours to order. The first one, by id. */
  hero(): SimUnit | null {
    let best: SimUnit | null = null;
    for (const u of this.world.units.values()) {
      if (u.owner !== this.p.player || !u.isHero || u.isIllusion) continue;
      if (!best || u.id < best.id) best = u;
    }
    return best;
  }

  /** Has this seat a hero already — standing, fallen, or in an altar's queue? (design.md §1:
   *  one hero only.) */
  private hasHero(): boolean {
    for (const u of this.world.units.values()) {
      if (u.owner !== this.p.player) continue;
      if (u.isHero && !u.isIllusion) return true;
      for (const job of u.building?.queue ?? []) if (job.kind === "unit" && this.def(job.unitId)?.isHero) return true;
    }
    return this.heroDown;
  }

  // ======================================================================================
  //  The economy
  // ======================================================================================

  private macroPass(): void {
    const { ai } = this;
    const hero = this.hero();
    // The plan's hero rows read `heroId`: empty, it asks for none; the player's own type, it
    // sees the hero as had and — a fallen one — revives it at the altar (`reviveFirst`).
    ai.heroId = hero?.typeId ?? ai.heroId;
    this.heroDown = !!ai.heroId && !hero;
    ai.refresh();
    ai.applyRepairs();
    ai.resumeOrphans();
    const ctx = this.ctx();
    harvestPlan(ctx);
    ai.applyHarvest();
    ai.workIdleWorkers();
    ai.kickStalledMines(this.clock);
    if (this.macro === "auto") buildPlan(ctx);
    else {
      // `hold`: the bank is saved — only what the player asked for is made.
      ai.initBuildArray();
      this.agentRows(ai);
    }
    ai.runBuildLoop();
    // The base under attack, and the all-clear, said to the PLAYER: with no order of theirs the
    // adjutant does not pull the army home (design.md §1), so they have to be told. The model
    // is not told this conclusion; it reads the enemies at the base in the state.
    const threat = this.baseAttacker();
    if (threat) {
      if (!this.underAttack || this.clock - this.threatNoted > 20) {
        this.threatNoted = this.clock;
        this.p.show(`⚠ 基地遭到攻击（${this.def(threat.typeId)?.name ?? threat.typeId}）`);
      }
      this.underAttack = true;
      this.threatSeen = this.clock;
    } else if (this.underAttack && this.clock - this.threatSeen > THREAT_CLEAR_SECS) {
      this.underAttack = false;
      this.p.show("基地威胁解除");
    }
  }

  /**
   * Is the base BEING ATTACKED — and by whom? A hostile unit that has one of our units or
   * buildings as its target, where that target stands inside the radius of one of our halls.
   *
   * Not `AiPlayer.townThreat`, which answers a different question ("is anything hostile near a
   * town?") and was wrong for this one three ways, each seen in a match on Echo Isles: a
   * Footman walking past the edge of the radius with no target was "an attack"; so was the creep
   * camp asleep at the natural expansion, for the rest of the match, from the moment the build
   * plan named that mine a town; and so was our own army clearing that camp. What the player is
   * told, and what the model is allowed to pull the army home for, has to be an attack.
   */
  private baseAttacker(): SimUnit | null {
    const halls = this.halls();
    let best: SimUnit | null = null;
    for (const u of this.world.units.values()) {
      if (u.hp <= 0 || u.owner === this.p.player || u.building) continue;
      if (!hostileToPlayer(this.p.host, this.p.player, u)) continue;
      const t = this.attackTarget(u);
      if (!t || t.owner !== this.p.player) continue;
      if (!halls.some((h) => Math.hypot(t.x - h.x, t.y - h.y) <= BASE_RADIUS)) continue;
      if (!best || u.id < best.id) best = u;
    }
    return best;
  }

  private ctx(): PlusCtx {
    const { ai } = this;
    const [t1, t2, t3] = this.table.halls;
    const tier = ai.countDone(t3) > 0 ? 3 : ai.countDone(t2) > 0 ? 2 : ai.countDone(t1) > 0 ? 1 : 0;
    return {
      ai,
      profile: liveProfile(this.profile, this.clock),
      table: this.table,
      strategy: this.strategy,
      enemy: this.enemyRead,
      clock: this.clock,
      armyFood: this.armyFood(),
      tier,
      threatened: ai.townThreatened(),
      workerChops: this.workerChops(),
      lumberCrew: this.lumberCrew(),
      foodOf: (id) => this.def(id)?.foodUsed ?? 0,
      defOf: (id) => this.def(id),
      agentRows: (a) => this.agentRows(a),
    };
  }

  /** What the player asked for, as ladder rows. A row that cannot be legal is left out: it
   *  would reserve its gold off every row under it and buy nothing (`AiPlayer.techMeets`). */
  private agentRows(ai: AiPlayer): void {
    for (const [id, n] of this.want) {
      const def = this.def(id);
      if (!def || n <= 0) continue;
      if (def.isHero) continue;
      // Waiting on its requirements: it starts by itself when they are met (`state().wantBlocked`).
      if (!ai.makeable(id) || !ai.techMeets(id)) continue;
      ai.setBuildUnit(n, id);
    }
  }

  private armyFood(): number {
    let food = 0;
    for (const u of this.world.units.values()) {
      if (u.owner !== this.p.player || u.hp <= 0) continue;
      const def = this.def(u.typeId);
      if (!def) continue;
      if (!u.building && !u.isPeon && !u.isIllusion && !u.isSummon && !u.foodFree) food += def.foodUsed;
      for (const job of u.building?.queue ?? []) {
        if (job.kind !== "unit") continue;
        const made = this.def(job.unitId);
        if (made && !made.classification.includes("peon")) food += made.foodUsed;
      }
    }
    return food;
  }

  private workerChops(): boolean {
    if (this.chops !== null) return this.chops;
    for (const u of this.world.units.values()) {
      if (u.owner !== this.p.player || u.hp <= 0 || !u.worker || !u.isPeon) continue;
      this.chops = u.worker.lumber;
      return this.chops;
    }
    return true;
  }

  private lumberCrew(): number {
    let choppers = 0;
    for (const u of this.world.units.values()) {
      if (u.owner !== this.p.player || u.hp <= 0 || !u.worker?.lumber) continue;
      if (u.isPeon) return 0;
      choppers++;
    }
    return lumberCrew(this.ai.wood(), choppers, false);
  }

  // ======================================================================================
  //  The army
  // ======================================================================================

  /** Ours to order in a fight: alive, on the field, not the hero, not a worker, not a building. */
  private armyUnits(): SimUnit[] {
    const out: SimUnit[] = [];
    for (const u of this.world.units.values()) {
      if (u.owner !== this.p.player || u.hp <= 0 || u.building || u.isPeon || u.isHero) continue;
      if (isOffField(u) || u.ward || u.locust || this.isAdjutant(u)) continue;
      out.push(u);
    }
    return out;
  }

  private squad(u: SimUnit): number {
    return this.squadOf.get(u.id) ?? 1;
  }

  private orderOf(squad: number): SquadOrder {
    return this.orders.get(squad) ?? (squad === 1 ? { verb: "follow", place: "" } : { verb: "defend", place: "home" });
  }

  /** The enemies this player can see right now: other players' units, and creeps. */
  private seen(creeps: boolean): SimUnit[] {
    const out: SimUnit[] = [];
    for (const u of this.world.units.values()) {
      if (u.hp <= 0 || u.owner === this.p.player || u.neutralPassive || isOffField(u) || u.locust) continue;
      if (!hostileToPlayer(this.p.host, this.p.player, u)) continue;
      if (!creeps && (u.owner < 0 || u.isCreep)) continue;
      if (!this.ai.knows(u)) continue;
      out.push(u);
    }
    return out;
  }

  classOf(u: SimUnit): UnitClass {
    if (u.isHero) return "hero";
    if (u.building) return u.weapon ? "tower" : "building";
    if (u.isPeon) return "worker";
    if (u.flying) return "air";
    if (u.maxMana > 0) return "caster";
    return (u.weapon?.range ?? 0) > 250 ? "ranged" : "melee";
  }

  private matches(u: SimUnit, kind: string): boolean {
    if (kind === "any") return true;
    if ((CLASSES as readonly string[]).includes(kind)) {
      if (kind === "building") return !!u.building;
      return this.classOf(u) === kind;
    }
    return u.typeId === kind;
  }

  /** The ONE unit a selector means, out of `pool`, near (cx, cy). The arithmetic the model is
   *  not asked to do. */
  private pick(sel: Selector, pool: readonly SimUnit[], cx: number, cy: number, range: number): SimUnit | null {
    let best: SimUnit | null = null;
    let bestScore = Infinity;
    for (const u of pool) {
      if (!this.matches(u, sel.kind)) continue;
      const d = Math.hypot(u.x - cx, u.y - cy);
      if (d > range) continue;
      const score = sel.pick === "lowest_hp" ? u.hp
        : sel.pick === "lowest_hp_pct" ? u.hp / Math.max(1, u.maxHp)
          : sel.pick === "highest_hp" ? -u.hp
            : d;
      if (score < bestScore || (score === bestScore && best && u.id < best.id)) {
        best = u;
        bestScore = score;
      }
    }
    return best;
  }

  private place(id: string): Place | null {
    return this.places.find((p) => p.id === id) ?? null;
  }

  /** Give `u` an order unless it already holds this one. `key` names the order; an idle unit
   *  holding the key is told again (`stale`), and nobody is told twice inside `REISSUE_SECS`. */
  private issue(u: SimUnit, key: string, cmd: Command, stale: boolean): void {
    const last = this.issued.get(u.id);
    if (last && last.key === key && (!stale || this.clock - last.t < REISSUE_SECS)) return;
    this.issued.set(u.id, { key, t: this.clock });
    this.p.host.execute(this.p.player, cmd);
  }

  private armyPass(): void {
    const units = this.armyUnits();
    const live = new Set(units.map((u) => u.id));
    for (const id of this.issued.keys()) if (!live.has(id)) this.issued.delete(id);
    for (const id of this.squadOf.keys()) if (!live.has(id)) this.squadOf.delete(id);
    const bySquad = new Map<number, SimUnit[]>();
    for (const u of units) {
      const s = this.squad(u);
      (bySquad.get(s) ?? bySquad.set(s, []).get(s)!).push(u);
    }
    const hero = this.hero();
    const seenAll = this.seen(true);
    const seenPlayers = seenAll.filter((u) => u.owner >= 0 && !u.isCreep);
    for (const [squad, members] of bySquad) this.driveSquad(squad, members, hero, seenAll, seenPlayers);
  }

  private driveSquad(squad: number, members: SimUnit[], hero: SimUnit | null, seenAll: SimUnit[], seenPlayers: SimUnit[]): void {
    let order = this.orderOf(squad);
    const cx = members.reduce((s, u) => s + u.x, 0) / members.length;
    const cy = members.reduce((s, u) => s + u.y, 0) / members.length;
    const home = this.place("home")!;

    if (order.verb === "follow" && (!hero || hero.hp <= 0)) order = { verb: "defend", place: "home" };

    if (order.verb === "harass") {
      const hp = members.reduce((s, u) => s + u.hp, 0) / Math.max(1, members.reduce((s, u) => s + u.maxHp, 0));
      if (hp < HARASS_RETREAT) {
        order = { verb: "retreat", place: "home" };
        this.orders.set(squad, order);
        this.sentHome.add(squad);
        this.p.show(`${squad}队骚扰时残血，已撤回基地`);
      }
    }

    // A focus rule outranks the squad's own order, except when it is told to walk away.
    const sel = this.focus.get(squad);
    if (sel && order.verb !== "retreat" && order.verb !== "move") {
      const target = this.pick(sel, seenAll, cx, cy, SQUAD_SIGHT);
      if (target) {
        for (const u of members) {
          this.issue(u, `atk:${target.id}`, { c: "order", unitId: u.id, order: { kind: "attack", targetId: target.id }, queued: false }, u.order === "idle");
        }
        return;
      }
    }

    switch (order.verb) {
      case "follow": {
        const h = hero!;
        // The hero's fight is the squad's: a player's unit near it always; a creep only when the
        // hero itself is fighting (walking past a sleeping camp must not wake it).
        const heroFighting = h.order === "attack" || h.order === "attackmove" || h.inCombat;
        const threat = this.pick({ kind: "any", pick: "nearest" }, heroFighting ? seenAll : seenPlayers, h.x, h.y, ENGAGE_RANGE);
        for (const u of members) {
          if (threat) {
            this.issue(u, `eng:${threat.id}`, { c: "order", unitId: u.id, order: { kind: "attackmove", x: threat.x, y: threat.y }, queued: false }, u.order === "idle");
          } else if (Math.hypot(u.x - h.x, u.y - h.y) > FOLLOW_DIST || this.issued.get(u.id)?.key !== "follow") {
            this.issue(u, "follow", { c: "order", unitId: u.id, order: { kind: "follow", targetId: h.id }, queued: false }, u.order !== "follow");
          }
        }
        return;
      }
      case "harass": {
        const p = this.place(order.place) ?? home;
        const worker = this.pick({ kind: "worker", pick: "nearest" }, seenPlayers, cx, cy, SQUAD_SIGHT);
        for (const u of members) {
          if (worker) this.issue(u, `atk:${worker.id}`, { c: "order", unitId: u.id, order: { kind: "attack", targetId: worker.id }, queued: false }, u.order === "idle");
          else this.goTo(u, p, "attackmove", `har:${p.id}`);
        }
        return;
      }
      case "attack":
      case "defend": {
        const p = this.place(order.place) ?? home;
        for (const u of members) this.goTo(u, p, "attackmove", `am:${p.id}`);
        return;
      }
      case "move":
      case "retreat": {
        const p = order.verb === "retreat" ? home : this.place(order.place) ?? home;
        for (const u of members) this.goTo(u, p, "move", `mv:${p.id}`);
        return;
      }
      case "hold":
        for (const u of members) this.issue(u, "hold", { c: "order", unitId: u.id, order: { kind: "hold" }, queued: false }, false);
        return;
    }
  }

  private goTo(u: SimUnit, p: Place, kind: "attackmove" | "move", key: string): void {
    const far = Math.hypot(u.x - p.x, u.y - p.y) > ARRIVE_DIST;
    this.issue(u, key, { c: "order", unitId: u.id, order: { kind, x: p.x, y: p.y }, queued: false }, far && u.order === "idle");
  }

  // ======================================================================================
  //  Intents in
  // ======================================================================================

  /** Take the agent_engine's intents. Each part is checked on its own: what cannot be carried
   *  out is refused with a reason, which is shown to the PLAYER and handed back in the `ack`
   *  for the log — the execution engine's half of "the target does not exist" (design.md §2,
   *  §5). The model is not told: it is not asked again about an instruction it got wrong. */
  apply(intents: Intents): { applied: string[]; rejected: string[] } {
    const applied: string[] = [];
    const rejected: string[] = [];
    const bad = (what: string, why: string): void => {
      rejected.push(`${what}: ${why}`);
      this.p.show(`没做成 ${what}：${why}`);
    };

    if (intents.macro !== undefined) {
      if (intents.macro === "auto" || intents.macro === "hold") {
        this.macro = intents.macro;
        applied.push(`M ${intents.macro}`);
      } else bad(`M ${String(intents.macro)}`, "只能是 auto 或 hold");
    }

    for (const [id, n] of Object.entries(intents.want ?? {})) {
      const def = this.def(id);
      if (!def) bad(`W ${id}`, "没有这个类型");
      else if (def.isHero) bad(`W ${id}`, "英雄归玩家，不能造");
      else if (!Number.isFinite(n) || n < 0) bad(`W ${id} ${n}`, "数量不对");
      else if (!this.ai.makeable(id)) bad(`W ${id}`, "我方种族造不了");
      else {
        if (n === 0) this.want.delete(id);
        else this.want.set(id, Math.floor(n));
        applied.push(`W ${id} ${n}`);
      }
    }

    for (const s of intents.squads ?? []) {
      if (!Number.isInteger(s.squad) || s.squad < 1 || s.squad > 9) {
        bad(`S ${s.squad}`, "队号只能是 1 到 9");
        continue;
      }
      const army = this.armyUnits();
      if (s.take === "none") {
        for (const u of army) if (this.squad(u) === s.squad) this.squadOf.delete(u.id);
        this.orders.delete(s.squad);
        this.focus.delete(s.squad);
        applied.push(`S ${s.squad} none`);
      } else if (s.take === "all") {
        for (const u of army) this.squadOf.set(u.id, s.squad);
        // Everybody is in this squad now: the others' orders have nobody left to carry them out.
        for (const other of [...this.orders.keys()]) if (other !== s.squad) this.orders.delete(other);
        for (const other of [...this.focus.keys()]) if (other !== s.squad) this.focus.delete(other);
        applied.push(`S ${s.squad} all`);
      } else {
        for (const [type, n] of Object.entries(s.take)) {
          // Already in the squad counts; the rest come out of squad 1, the nearest to the
          // squad's own middle first so a harass party is not assembled from across the map.
          const inSquad = army.filter((u) => u.typeId === type && this.squad(u) === s.squad);
          const free = army.filter((u) => u.typeId === type && this.squad(u) === 1);
          const need = Math.floor(n) - inSquad.length;
          if (need <= 0) {
            applied.push(`S ${s.squad} ${type} ${n}`);
            continue;
          }
          if (free.length === 0) {
            bad(`S ${s.squad} ${type} ${n}`, `1 队里没有 ${type}`);
            continue;
          }
          const anchor = inSquad[0] ?? free[0];
          free.sort((a, b) => Math.hypot(a.x - anchor.x, a.y - anchor.y) - Math.hypot(b.x - anchor.x, b.y - anchor.y) || a.id - b.id);
          const taken = free.slice(0, need);
          for (const u of taken) this.squadOf.set(u.id, s.squad);
          if (taken.length < need) this.p.show(`${s.squad}队：${this.def(type)?.name ?? type}只有 ${inSquad.length + taken.length} 个，不够 ${n} 个`);
          applied.push(`S ${s.squad} ${type} ${inSquad.length + taken.length}`);
        }
      }
    }

    // A squad given an order, dissolved or merged is no longer "sent home by this engine".
    for (const s of intents.squads ?? []) if (s.take === "none" || s.take === "all") this.sentHome.clear();
    for (const o of intents.orders ?? []) this.sentHome.delete(o.squad);

    for (const o of intents.orders ?? []) {
      const what = `A ${o.squad} ${o.verb}${o.place ? ` ${o.place}` : ""}`;
      if (!Number.isInteger(o.squad) || o.squad < 1 || o.squad > 9) bad(what, "队号只能是 1 到 9");
      else if (!VERBS.includes(o.verb)) bad(what, "没有这个动作");
      else if (o.verb === "follow" || o.verb === "retreat" || o.verb === "hold") {
        this.orders.set(o.squad, { verb: o.verb, place: o.verb === "retreat" ? "home" : "" });
        applied.push(what);
      } else if (!o.place && o.verb === "defend") {
        this.orders.set(o.squad, { verb: "defend", place: "home" });
        applied.push(what);
      } else if (!o.place || !this.place(o.place)) bad(what, "没有这个地点");
      else {
        this.orders.set(o.squad, { verb: o.verb, place: o.place });
        applied.push(what);
      }
    }

    for (const f of intents.focus ?? []) {
      const what = `F ${f.squad} ${f.sel ? `${f.sel.pick} ${f.sel.kind}` : "-"}`;
      if (!Number.isInteger(f.squad) || f.squad < 1 || f.squad > 9) bad(what, "队号只能是 1 到 9");
      else if (!f.sel) {
        this.focus.delete(f.squad);
        applied.push(what);
      } else if (!PICKS.includes(f.sel.pick)) bad(what, "没有这个条件");
      else if (!(CLASSES as readonly string[]).includes(f.sel.kind) && !this.def(f.sel.kind)) bad(what, "没有这个类型或类别");
      else {
        this.focus.set(f.squad, { kind: f.sel.kind, pick: f.sel.pick });
        applied.push(what);
      }
    }

    if (intents.say) {
      this.p.show(String(intents.say).slice(0, 200));
      applied.push("say");
    }
    // An order changed: every unit is looked at afresh on the next pass.
    if (applied.length) this.issued.clear();
    return { applied, rejected };
  }

  /** The standing intents in one line, for the overlay. */
  summary(): string {
    const parts = [`运营 ${this.macro}`];
    const squads = new Set<number>([1, ...this.orders.keys(), ...this.squadOf.values()]);
    for (const s of [...squads].sort((a, b) => a - b)) {
      const o = this.orderOf(s);
      const f = this.focus.get(s);
      parts.push(`${s}队 ${o.verb}${o.place ? ` ${o.place}` : ""}${f ? ` 集火(${f.pick} ${f.kind})` : ""}`);
    }
    if (this.want.size) parts.push(`需求 ${[...this.want].map(([id, n]) => `${this.def(id)?.name ?? id}×${n}`).join(" ")}`);
    return parts.join(" · ");
  }

  // ======================================================================================
  //  The player's side: the summons, the typed line, the gate
  // ======================================================================================

  /** The player summons the adjutant (design.md §1). From then on every unit but the hero is
   *  the adjutant's. `force` skips the altar (a dev boot's `agent=auto`). */
  summon(force = false): boolean {
    if (this.summoned) return true;
    if (!force && this.ai.countDone(this.table.altar) < 1) {
      this.p.show("副官要在祭坛召唤：先造好祭坛。");
      return false;
    }
    this.summoned = true;
    this.macroT = MACRO_PERIOD;
    this.armyT = ARMY_PERIOD;
    this.p.show("副官已就位：除英雄外的单位由我指挥。");
    void this.embody();
    return true;
  }

  /** The adjutant's body, or 0 before it stands. */
  adjutantId = 0;
  private embodying = false;

  private isAdjutant(u: SimUnit): boolean {
    return u.id === this.adjutantId || (this.embodying && u.typeId === this.p.adjutantType);
  }

  /**
   * Give the adjutant a BODY: one unit of `adjutantType`, set down beside the altar on the
   * hall's side, where it stays. It is a figure, not a soldier — it takes no food, cannot be
   * hurt or targeted, and its weapons are off — so summoning it is worth nothing in a fight and
   * losing it is not a way to lose the adjutant. Nobody orders it: the squads leave it out, and
   * the player's own orders to anything but the hero are refused (`gate`).
   */
  private async embody(): Promise<void> {
    if (this.adjutantId || this.embodying) return;
    const def = this.def(this.p.adjutantType);
    if (!def) {
      console.warn(`[agent] no unit type ${this.p.adjutantType} in this install — the adjutant has no body`);
      return;
    }
    const home = this.place("home") ?? { x: 0, y: 0 };
    let altar: SimUnit | null = null;
    for (const u of this.world.units.values()) {
      if (u.owner === this.p.player && u.hp > 0 && u.typeId === this.table.altar && (u.building?.constructionLeft ?? 0) <= 0) altar = u;
    }
    // Beside the altar, toward the hall; with no altar (a dev boot's `agent=auto`), beside the hall.
    const from = altar ?? home;
    const mine = this.world.nearestMine(home.x, home.y, 3000);
    const to = altar ? home : mine ? { x: 2 * home.x - mine.x, y: 2 * home.y - mine.y } : { x: home.x, y: home.y - 1 };
    const d = Math.hypot(to.x - from.x, to.y - from.y) || 1;
    const x = from.x + ((to.x - from.x) / d) * ADJUTANT_STANDOFF;
    const y = from.y + ((to.y - from.y) / d) * ADJUTANT_STANDOFF;
    this.embodying = true;
    try {
      const id = await this.p.spawn(def.id, x, y, this.p.player);
      const u = id === null ? undefined : this.world.units.get(id);
      if (!u) return;
      this.adjutantId = u.id;
      u.foodFree = true;
      u.nameOverride = "副官";
      this.world.setInvulnerable(u.id, true);
      for (const w of u.weapons) this.world.setUnitField(u.id, "weaponAttacksEnabled", 0, w.slot);
    } finally {
      this.embodying = false;
    }
  }

  /** The summons as the altar's card shows it (`RtsController.agentButton`): on a finished
   *  altar of ours, until the adjutant is there. The icon is a unit's own, read off the install. */
  button(unitId: number): { name: string; hotkey: string; desc: string; icon: string; disabled: boolean } | null {
    if (this.summoned) return null;
    const u = this.world.units.get(unitId);
    if (!u || u.owner !== this.p.player || u.typeId !== this.table.altar) return null;
    // The button wears the face of the unit that will stand there.
    const icon = (this.def(this.p.adjutantType) ?? this.def(this.table.worker))?.icon ?? "";
    return {
      name: "召唤副官", hotkey: "G", icon,
      desc: "召唤副官：除英雄以外的所有单位交给副官指挥，你只操作英雄。不消耗资源，没有冷却。",
      disabled: (u.building?.constructionLeft ?? 0) > 0,
    };
  }

  /** A chat line the authority delivered. The player's own lines are instructions once the
   *  adjutant is there; "/agent" (or "召唤副官") is the summons until the altar has a button. */
  heard(line: ChatLine): void {
    if (line.from === this.p.player) this.told(line.text);
  }

  /** The player's words to the adjutant — a line of chat, or the adjutant's own entry box
   *  (overlay.ts). Read by the agent_engine at its next fire. */
  told(raw: string): void {
    const text = raw.trim();
    if (!text) return;
    if (/^(\/agent|召唤副官|召唤)$/i.test(text)) {
      this.summon();
      return;
    }
    if (!this.summoned) {
      this.p.show("副官还没有召唤：选中造好的祭坛，点「召唤副官」。");
      return;
    }
    this.p.show(text, "player");
    this.said.push({ t: Math.round(this.clock), text });
  }

  /**
   * May the PLAYER give this command with their own hands? (`RtsController.agentGate`.)
   *
   * Two rules from design.md §1. One hero only: a second hero is refused whether or not the
   * adjutant is there. And once it is summoned, the player's hands reach the hero alone —
   * its orders, its spells, its pockets, its shopping, its revival.
   */
  gate(cmd: Command): boolean {
    if (cmd.c === "train") {
      if (this.def(cmd.unitId)?.isHero) return !this.hasHero();
      return !this.summoned;
    }
    if (!this.summoned) return true;
    switch (cmd.c) {
      case "select":
      case "buyitem":
      case "neutralcast":
      case "revive":
        return true;
      case "shopbuyer":
        return cmd.unitId === 0 || this.isHero(cmd.unitId);
      case "order":
      case "cast":
      case "garrison":
      case "drink":
      case "getitem":
      case "useitem":
      case "dropitem":
      case "sellitem":
      case "giveitem":
      case "autocast":
      case "swapitem":
      case "learnskill":
        return this.isHero(cmd.unitId);
      default:
        return false;
    }
  }

  private isHero(id: number): boolean {
    const u = this.world.units.get(id);
    return !!u && u.owner === this.p.player && u.isHero;
  }

  // ======================================================================================
  //  State out
  // ======================================================================================

  private view(u: SimUnit): UnitView {
    const v: UnitView = { id: u.id, type: u.typeId, hp: Math.round(u.hp), maxHp: Math.round(u.maxHp), x: Math.round(u.x), y: Math.round(u.y) };
    const t = this.attackTarget(u);
    if (t) v.tgt = { id: t.id, type: t.typeId, ours: t.owner === this.p.player };
    return v;
  }

  /**
   * What a unit is attacking right now, or null. The sim keeps ONE `targetId` for every order
   * that has a unit as its object — a unit told to FOLLOW the hero has the hero there — so it
   * is an attack target only under an attack order (`issueAttack`, which an acquired target
   * also goes through) or an attack-move that has picked somebody up (`tickAttackMove`).
   * Found by reading a real state: every unit following the hero was listed as attacking it.
   */
  private attackTarget(u: SimUnit): SimUnit | null {
    if (u.targetId === null || (u.order !== "attack" && u.order !== "attackmove")) return null;
    const t = this.world.units.get(u.targetId);
    return t && t.hp > 0 ? t : null;
  }

  /** Our finished halls — what "at the base" is measured from (`BASE_RADIUS`). */
  private halls(): SimUnit[] {
    const out: SimUnit[] = [];
    for (const u of this.world.units.values()) {
      if (u.owner === this.p.player && u.hp > 0 && u.building && u.depotGold) out.push(u);
    }
    return out;
  }

  /** The names of the types `ids` holds that the agent_engine has not been told yet. */
  private newNames(ids: Iterable<string>): Record<string, CatalogEntry> | undefined {
    let out: Record<string, CatalogEntry> | undefined;
    for (const id of ids) {
      if (this.named.has(id)) continue;
      this.named.add(id);
      const e = this.catalogEntry(id);
      if (e) (out ??= {})[id] = e;
    }
    return out;
  }

  private catalogEntry(id: string): CatalogEntry | null {
    const d = this.def(id);
    if (!d) return null;
    const kind = d.isHero ? "hero" : d.isBuilding ? "building" : d.classification.includes("peon") ? "worker" : "unit";
    return { name: d.name, kind, food: d.foodUsed, gold: d.goldCost, lumber: d.lumberCost };
  }

  /** Everything this race makes — what `want` may name. Asked for once per connection, so it
   *  also forgets which other names were sent: an agent_engine that was restarted mid-match
   *  has to be told the enemy's unit names again. */
  catalog(): Record<string, CatalogEntry> {
    this.named.clear();
    const out: Record<string, CatalogEntry> = {};
    const race = this.ai.race;
    for (const d of this.p.host.registry.byRace(race)) {
      if (!this.ai.makeable(d.id)) continue;
      const e = this.catalogEntry(d.id);
      if (!e) continue;
      out[d.id] = e;
      this.named.add(d.id);
    }
    return out;
  }

  /**
   * The state the model reads (design.md §3): the whole of what THIS PLAYER can see. Our own
   * side in full; the enemy's only where the fog is lifted right now (`AiPlayer.knows`, the
   * same question a computer's eyes are asked) — the adjutant sees no more than the player.
   */
  state(): AgentState & { names?: Record<string, CatalogEntry> } {
    const { ai } = this;
    const player = this.p.player;
    ai.refresh();
    const hero = this.hero();
    const army: AgentState["army"] = [];
    const peons = { total: 0, gold: 0, wood: 0, build: 0, idle: 0 };
    const bld = new Map<string, { n: number; done: number }>();
    const making = new Map<string, number>();
    const types = new Set<string>();
    const hurt: UnitView[] = [];
    for (const u of this.world.units.values()) {
      if (u.owner !== player || u.hp <= 0 || u.isIllusion) continue;
      if (u.building) {
        const b = bld.get(u.typeId) ?? bld.set(u.typeId, { n: 0, done: 0 }).get(u.typeId)!;
        b.n++;
        if (u.building.constructionLeft <= 0) {
          b.done++;
          // Damaged: below its full life once built (one going up is not damage), by the whole
          // numbers the state shows — a finished building may sit a fraction under its maximum.
          if (Math.round(u.hp) < Math.round(u.maxHp)) hurt.push(this.view(u));
        }
        for (const job of u.building.queue) making.set(job.unitId, (making.get(job.unitId) ?? 0) + 1);
        types.add(u.typeId);
      } else if (u.isPeon) {
        peons.total++;
        if (u.constructing !== 0 || u.buildPending || u.order === "repair") peons.build++;
        else if (u.resKind === "gold" || u.inMine) peons.gold++;
        else if (u.resKind === "lumber") peons.wood++;
        else peons.idle++;
      } else if (!u.isHero && !isOffField(u) && !u.ward && !u.locust && !this.isAdjutant(u)) {
        army.push({ ...this.view(u), sq: this.squad(u) });
        types.add(u.typeId);
      }
    }
    const enemy: AgentState["enemy"] = [];
    const creeps: UnitView[] = [];
    const halls = this.halls();
    for (const u of this.seen(true)) {
      types.add(u.typeId);
      if (u.owner < 0 || u.isCreep) creeps.push(this.view(u));
      else {
        const base = halls.some((h) => Math.hypot(u.x - h.x, u.y - h.y) <= BASE_RADIUS);
        enemy.push({ ...this.view(u), cls: this.classOf(u), base });
      }
    }
    for (const id of making.keys()) types.add(id);
    for (const v of [...army, ...enemy]) if (v.tgt) types.add(v.tgt.type);
    // What the player asked for that cannot be started yet, and what each of those requires.
    const wantBlocked: Record<string, string[]> = {};
    for (const id of this.want.keys()) {
      if (ai.makeable(id) && ai.techMeets(id)) continue;
      wantBlocked[id] = this.p.host.tech.requirements(id).map((r) => r.tech);
      for (const r of wantBlocked[id]) types.add(r);
    }
    const squads = new Map<number, number>();
    for (const a of army) squads.set(a.sq, (squads.get(a.sq) ?? 0) + 1);
    for (const s of this.orders.keys()) if (!squads.has(s)) squads.set(s, 0);
    if (!squads.has(1)) squads.set(1, 0);
    const food = this.p.food();
    const state: AgentState & { names?: Record<string, CatalogEntry> } = {
      t: Math.round(this.clock),
      summoned: this.summoned,
      gold: Math.floor(ai.gold()),
      wood: Math.floor(ai.wood()),
      food: [food.used, food.made],
      hero: hero
        ? {
          ...this.view(hero), lvl: hero.level, mp: Math.round(hero.mana), maxMp: Math.round(hero.maxMana),
          alive: hero.hp > 0,
        }
        // Fallen: the body is gone from the world until the altar brings it back.
        : this.heroDown
          ? { id: 0, type: ai.heroId, hp: 0, maxHp: 0, x: 0, y: 0, lvl: 0, mp: 0, maxMp: 0, alive: false }
          : null,
      army,
      peons,
      bld: [...bld].map(([type, b]) => ({ type, ...b })),
      making: [...making].map(([type, n]) => ({ type, n })),
      enemy,
      creeps,
      macro: this.macro,
      want: Object.fromEntries(this.want),
      wantBlocked,
      squads: [...squads].sort((a, b) => a[0] - b[0]).map(([squad, n]) => {
        const o = this.orderOf(squad);
        return { squad, n, verb: o.verb, place: o.place, focus: this.focus.get(squad) ?? null, sentHome: this.sentHome.has(squad) };
      }),
      hurt,
      mineGold: Math.floor(ai.goldOwned()),
      said: this.said,
    };
    if (hero) types.add(hero.typeId);
    const names = this.newNames(types);
    if (names) state.names = names;
    this.said = [];
    return state;
  }
}
