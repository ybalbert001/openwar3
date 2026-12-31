import type { Command } from "../game/commands";
import type { ChatLine } from "../game/chat";
import type { UnitDef } from "../data/units";
import type { PlayableRace } from "../data/races";
import { isOffField, type SimUnit } from "../sim/world";
import { AiPlayer, hostileToPlayer } from "../ai/aiPlayer";
import { BUILD_EXPAND, BUILD_UNIT, MELEE_INSANE, MELEE_NORMAL } from "../ai/ids";
import { PlusCaster } from "../ai/plus/casting";
import { lumberCrew, type PlusHost } from "../ai/plus";
import { buildPlan, harvestPlan, type PlusCtx } from "../ai/plus/plan";
import { PLUS_RACES, rollStrategy, rollTransition, tableForDifficulty, type PlusRaceTable, type PlusStrategy } from "../ai/plus/races";
import { liveProfile, plusProfile, type PlusProfile } from "../ai/plus/profile";
import type { AbilityDef } from "../data/abilities";
import type { EnemyRead } from "../ai/plus/counter";
import {
  CLASSES, PICKS, VERBS,
  type AgentState, type CatalogEntry, type Econ, type Intents, type Place, type Selector, type UnitClass, type UnitView, type Verb,
} from "./protocol";
import { buildPlaces } from "./places";
import { AGENT_NAME } from "./look";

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
//   the army      one order per GROUP (`Verb` + a named place), re-issued only when a unit has
//                 fallen off it. WHO an order is for is a selection condition, as the target of
//                 a focus rule is (design.md §2): the main army, everybody, every unit of a
//                 type, N units of a type, the hurt ones. A real match showed why: the player
//                 says "the Raiders", "the Berserkers", "the hurt ones", and a model that had to
//                 write a squad number first got 1 of 14 such orders right.
//   groups        the main army ("1"); a TYPE group (its id is the type's — every unit of the
//                 type, those trained later too); a PARTY ("2".."9": the units picked for
//                 `type:n` or `hurt`, workers among them — a worker sent to scout is a party).
//   focus         a selector per group; the TARGET is computed here, every pass, from what the
//                 player can see (design.md §5: the model names the condition, the engine finds
//                 the unit — measured at 19–20 % when a 30B model is asked to find it itself).
//   spells        Computer+'s own caster (src/ai/plus/casting.ts) presses the army's spells in
//                 a fight (design.md §1: casting is the agent's), and a rule the player gave —
//                 "the Raiders net their Archmage" — is carried out here every pass.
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
/** "The hurt ones" (`A hurt …`): a unit under this fraction of its life. OURS. */
const HURT_PCT = 0.5;
/** How far from itself a unit looks for a target of a spell rule the player gave: about what
 *  it can see ("net him when you see him"), so it leaves its place to cast and comes back. */
const CAST_SIGHT = 1300;
/** One target is not given the same spell by a second unit inside this many game seconds. */
const CAST_CLAIM_SECS = 6;
/** A decision the player's intents do not cover — a second town, the next hall tier — is
 *  proposed on the panel and goes ahead this many game seconds later unless they say no
 *  (design.md §1: "the adjutant proposes; with no answer the default is taken"). */
const PROPOSE_SECS = 25;

const VERB_ZH: Record<Verb, string> = {
  follow: "跟随英雄", attack: "进攻", move: "移动到", defend: "防守", retreat: "撤回基地", harass: "骚扰", hold: "原地坚守", rejoin: "归队",
};
const PICK_ZH: Record<string, string> = { lowest_hp: "血最少的", lowest_hp_pct: "血量比例最低的", highest_hp: "血最多的", nearest: "最近的" };
const CLASS_ZH: Record<string, string> = {
  any: "敌人", hero: "英雄", worker: "农民", building: "建筑", tower: "塔", caster: "法师", ranged: "远程", melee: "近战", air: "空军",
};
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
  /** A melee map: the one-hero rule applies. A custom map (the tower-defence map) sets its own. */
  melee: boolean;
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
  /** The PARTIES: unit id → party number 2..9. Everything else is in its type's group when
   *  that type has an order or a focus rule of its own, and in the main army ("1") when not. */
  private readonly partyOf = new Map<number, number>();
  /** Standing orders by group id: "1", a party's number, or a type id. */
  private readonly orders = new Map<string, SquadOrder>();
  private readonly focus = new Map<string, Selector>();
  /** Groups this engine pulled home hurt from a harass, until they are given another order. */
  private readonly sentHome = new Set<string>();
  /** Types the player said never to make ("no more Grunts"). */
  private readonly ban = new Set<string>();
  /** The economy's switches (protocol.ts `Econ`). */
  private econ: Econ = { expand: "auto", tech: "auto", army: "on", mix: null };
  /** Decisions proposed to the player and the game second each was proposed at. */
  private readonly proposed = new Map<string, number>();
  /** The player's spell rules, by `type:code`. */
  private readonly casts = new Map<string, { type: string; code: string; sel: Selector | null }>();
  /** `code:targetId` → the game second until which nobody else casts that spell on that target
   *  (four Raiders were seen netting one Archmage inside five seconds). */
  private readonly castClaim = new Map<string, number>();
  private readonly caster: PlusCaster;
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
    // The army's spells in a fight are the agent's to press (design.md §1), and Computer+
    // already knows when each is worth pressing. Its orders are let through for the ARMY only:
    // the hero is the player's, and what a building or a worker does when the base is attacked
    // (the caster's town bell) is a defence nobody ordered.
    this.caster = new PlusCaster({
      world: host.world,
      player,
      def: (id) => host.abilities.get(id),
      hostile: (u) => hostileToPlayer(host, player, u),
      order: (cmd) => {
        if (cmd.c !== "cast" && cmd.c !== "autocast") return false;
        const u = host.world.units.get(cmd.unitId);
        if (!u || u.owner !== player || u.isHero || u.building || u.isPeon || this.isAdjutant(u)) return false;
        if (cmd.c === "cast" && cmd.targetId) {
          // One spell on one target at a time, the player's rules and the caster's own alike.
          const claim = `${cmd.code}:${cmd.targetId}`;
          if ((this.castClaim.get(claim) ?? 0) > this.clock) return false;
          if (!host.execute(player, cmd)) return false;
          this.castClaim.set(claim, this.clock + CAST_CLAIM_SECS);
          return true;
        }
        return host.execute(player, cmd);
      },
    }, this.profile, () => this.ai.randomInt(0, 9999) / 10000);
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
    // Melee maps only: a custom map's script sets its own hero rules (the tower-defence map lets
    // the player recruit a Blood Mage and an Archmage beside the Mountain King).
    const tech = this.world.tech;
    if (this.p.melee && tech && tech.heroLimit(this.p.player) !== 1) tech.setMaxAllowed(this.p.player, "HERO", 1);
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
    // A worker in a party (a scout) is spoken for: the harvest plan leaves it where it is.
    const held = new Set<number>();
    for (const id of this.partyOf.keys()) if (this.world.units.get(id)?.isPeon) held.add(id);
    ai.captainHeld = held;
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
    this.gateRows();
    ai.runBuildLoop();
    // "Expand now" is one town: once its hall is going up the switch falls back to the default,
    // under which the next one is proposed first.
    if (this.econ.expand === "now" && this.hallCount() > this.hallsAtNow) this.econ.expand = "auto";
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

  /**
   * Take out of the build ladder what the player has not agreed to, before it is paid for.
   *
   * A type they banned. And the two decisions design.md §1 names as theirs — a second town,
   * the next hall tier: the first time the plan asks for one it is PROPOSED on the panel, and
   * its row is held back for `PROPOSE_SECS`; said no to (`E expand off`, `E tech 1`), the plan
   * stops asking. A decision their own intent already covers (`E expand now`, a tier they
   * named) is not proposed.
   */
  private gateRows(): void {
    const { ai } = this;
    const [, t2, t3] = this.table.halls;
    ai.dropBuildRows((row) => {
      if (this.ban.has(row.item)) return true;
      const key = row.type === BUILD_EXPAND ? `expand${row.qty}`
        : row.type === BUILD_UNIT && row.item === t2 ? "tier2"
          : row.type === BUILD_UNIT && row.item === t3 ? "tier3" : "";
      if (!key) return false;
      if (row.type === BUILD_UNIT && ai.count(row.item) >= row.qty) return false;
      if (key.startsWith("expand") ? this.econ.expand === "now" : this.econ.tech !== "auto") return false;
      let at = this.proposed.get(key);
      if (at === undefined) {
        // Not before it could be started: the plan lists a tier-up long before it can pay for
        // one (seen proposed at the summons, 69 seconds in), and a proposal is a question about
        // now. Until then the row stands, as it would with no adjutant: the plan saves for it.
        // (Priced as the loop prices it: a tier-up costs the upgrade, not the whole hall.)
        const price = ai.priceOf(row.item);
        if (price && (ai.gold() < price.gold || ai.wood() < price.lumber)) return false;
        at = this.clock;
        this.proposed.set(key, at);
        const what = key === "tier2" ? "升二本" : key === "tier3" ? "升三本" : "开分矿";
        const no = key.startsWith("expand") ? "别开矿" : "别升本";
        this.p.show(`提议：${what}。不同意就说「${no}」，${PROPOSE_SECS} 秒内没有回应我就开始。`);
      }
      return this.clock - at < PROPOSE_SECS;
    });
  }

  /** The proposals still waiting for the player, and how many game seconds each has left. */
  private pending(): Array<{ key: string; left: number }> {
    const out: Array<{ key: string; left: number }> = [];
    for (const [key, at] of this.proposed) {
      const left = Math.ceil(PROPOSE_SECS - (this.clock - at));
      if (left > 0) out.push({ key: key.startsWith("expand") ? "expand" : key, left });
    }
    return out;
  }

  private ctx(): PlusCtx {
    const { ai, econ } = this;
    const [t1, t2, t3] = this.table.halls;
    const tier = ai.countDone(t3) > 0 ? 3 : ai.countDone(t2) > 0 ? 2 : ai.countDone(t1) > 0 ? 1 : 0;
    // The player's switches are laid over the plan's own numbers: how far it techs, whether it
    // takes a second town and when, whether it trains an army by itself, and of what.
    const base = liveProfile(this.profile, this.clock);
    const profile: PlusProfile = {
      ...base,
      techTier: econ.tech === "auto" ? base.techTier : Math.min(base.techTier, econ.tech),
      expansions: econ.expand === "off" ? 0 : base.expansions,
      expandDelay: econ.expand === "now" ? 0 : base.expandDelay,
      armyFood: econ.army === "off" ? 0 : base.armyFood,
    };
    let strategy: PlusStrategy = this.strategy;
    if (econ.mix) {
      const mix = Object.fromEntries(Object.entries(econ.mix).filter(([id]) => !this.ban.has(id)));
      // The player's own mix stays what they said: it does not grow into another build at the next tier.
      strategy = { ...strategy, mix, thenAt2: undefined, thenAt3: undefined };
    }
    if (econ.expand === "now") strategy = { ...strategy, expandAt: 0, expandAgainAt: 0 };
    return {
      ai,
      profile,
      table: this.table,
      strategy,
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

  /** The workers standing in a party — sent somewhere by the player's word (a scout). */
  private partyPeons(): SimUnit[] {
    const out: SimUnit[] = [];
    for (const id of this.partyOf.keys()) {
      const u = this.world.units.get(id);
      if (u && u.owner === this.p.player && u.hp > 0 && u.isPeon && !isOffField(u)) out.push(u);
    }
    return out;
  }

  /** Everything the army pass drives: the fighters, and the workers in a party. */
  private driven(): SimUnit[] {
    return [...this.armyUnits(), ...this.partyPeons()];
  }

  /** The group a unit is in: its party; else its type's group when the type has an order or a
   *  focus rule of its own; else the main army. */
  private groupOf(u: SimUnit): string {
    const party = this.partyOf.get(u.id);
    if (party !== undefined) return String(party);
    return this.orders.has(u.typeId) || this.focus.has(u.typeId) ? u.typeId : "1";
  }

  private static isParty(g: string): boolean {
    return /^[2-9]$/.test(g);
  }

  /** A group's standing order. A type group with a focus rule and no order of its own does what
   *  the main army does. */
  private orderOf(g: string): SquadOrder {
    const own = this.orders.get(g);
    if (own) return own;
    if (AgentDriver.isParty(g)) return { verb: "defend", place: "home" };
    return this.orders.get("1") ?? { verb: "follow", place: "" };
  }

  private focusOf(g: string): Selector | null {
    return this.focus.get(g) ?? (g !== "1" && !AgentDriver.isParty(g) ? this.focus.get("1") ?? null : null);
  }

  private nameOf(id: string): string {
    return this.def(id)?.name ?? id;
  }

  /** A group in the player's words. */
  private label(g: string, n?: number): string {
    const count = n === undefined ? "" : ` ${n} 个`;
    if (g === "1") return `主力${count}`;
    if (AgentDriver.isParty(g)) return `${g} 队${count}`;
    return `${this.nameOf(g)}${n === undefined ? "" : `×${n}`}`;
  }

  private placeZh(id: string): string {
    const fixed: Record<string, string> = { home: "我方基地", enemy_base: "敌方基地", home_exp: "我方分矿", enemy_exp: "敌方分矿", mid: "地图中间" };
    if (fixed[id]) return fixed[id];
    const camp = /^camp(\d+)$/.exec(id);
    if (camp) return `野怪点 ${camp[1]}`;
    const mine = /^mine(\d+)$/.exec(id);
    return mine ? `金矿 ${mine[1]}` : id;
  }

  private selZh(sel: Selector): string {
    const kind = CLASS_ZH[sel.kind] ?? this.nameOf(sel.kind);
    return sel.pick === "nearest" ? kind : `${PICK_ZH[sel.pick]}${kind}`;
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
    const units = this.driven();
    const live = new Set(units.map((u) => u.id));
    for (const id of this.issued.keys()) if (!live.has(id)) this.issued.delete(id);
    for (const id of this.partyOf.keys()) if (!live.has(id)) this.partyOf.delete(id);
    this.tidyGroups(units);
    const byGroup = new Map<string, SimUnit[]>();
    for (const u of units) {
      const g = this.groupOf(u);
      (byGroup.get(g) ?? byGroup.set(g, []).get(g)!).push(u);
    }
    const hero = this.hero();
    const seenAll = this.seen(true);
    const seenPlayers = seenAll.filter((u) => u.owner >= 0 && !u.isCreep);
    // Spells first: a unit that is casting is left to finish (`driveGroup` skips it).
    this.castPass(units, seenAll);
    this.caster.pass(this.clock, { holdsPortal: () => false, home: this.place("home") ?? { x: 0, y: 0 } });
    for (const [g, members] of byGroup) this.driveGroup(g, members, hero, seenAll, seenPlayers);
  }

  /** Forget what stands on a group nobody is in any more: a party whose units fell, a type the
   *  army no longer has. */
  private tidyGroups(units: readonly SimUnit[]): void {
    const used = new Set<string>(["1"]);
    for (const u of units) {
      const party = this.partyOf.get(u.id);
      used.add(party !== undefined ? String(party) : u.typeId);
    }
    for (const g of [...this.orders.keys()]) if (!used.has(g)) this.orders.delete(g);
    for (const g of [...this.focus.keys()]) if (!used.has(g)) this.focus.delete(g);
    for (const g of [...this.sentHome]) if (!used.has(g)) this.sentHome.delete(g);
  }

  /**
   * The player's spell rules ("the Raiders net their Archmage"): every unit of the type that
   * can cast it right now (`SimWorld.castError`: mana, cooldown, the research it needs, Targets
   * Allowed) casts it on the target the rule's selector picks near that unit. One unit per
   * target at a time. A rule with no target is pressed by a unit that is fighting.
   */
  private castPass(units: readonly SimUnit[], seenAll: readonly SimUnit[]): void {
    for (const [id, until] of this.castClaim) if (until <= this.clock) this.castClaim.delete(id);
    for (const rule of this.casts.values()) {
      for (const u of units) {
        if (u.typeId !== rule.type || u.order === "cast") continue;
        if (!rule.sel) {
          if (!this.attackTarget(u) || this.world.castError(u.id, rule.code, 0, u.x, u.y) !== null) continue;
          this.p.host.execute(this.p.player, { c: "cast", unitId: u.id, code: rule.code, targetId: 0, x: u.x, y: u.y, queued: false });
          continue;
        }
        const pool = seenAll.filter((f) => !this.castClaim.has(`${rule.code}:${f.id}`) && this.world.castError(u.id, rule.code, f.id) === null);
        const target = this.pick(rule.sel, pool, u.x, u.y, CAST_SIGHT);
        if (!target) continue;
        if (this.p.host.execute(this.p.player, { c: "cast", unitId: u.id, code: rule.code, targetId: target.id, x: 0, y: 0, queued: false })) {
          this.castClaim.set(`${rule.code}:${target.id}`, this.clock + CAST_CLAIM_SECS);
          this.issued.delete(u.id);
        }
      }
    }
  }

  private driveGroup(g: string, all: SimUnit[], hero: SimUnit | null, seenAll: SimUnit[], seenPlayers: SimUnit[]): void {
    // A unit in the middle of a spell is left to finish it.
    const members = all.filter((u) => u.order !== "cast");
    if (members.length === 0) return;
    let order = this.orderOf(g);
    const cx = members.reduce((s, u) => s + u.x, 0) / members.length;
    const cy = members.reduce((s, u) => s + u.y, 0) / members.length;
    const home = this.place("home")!;

    if (order.verb === "follow" && (!hero || hero.hp <= 0)) order = { verb: "defend", place: "home" };

    if (order.verb === "harass") {
      const hp = members.reduce((s, u) => s + u.hp, 0) / Math.max(1, members.reduce((s, u) => s + u.maxHp, 0));
      if (hp < HARASS_RETREAT) {
        order = { verb: "retreat", place: "home" };
        this.orders.set(g, order);
        this.sentHome.add(g);
        this.p.show(`${this.label(g)}骚扰时残血，已撤回基地`);
      }
    }

    // A focus rule outranks the group's own order, except when it is told to walk away.
    const sel = this.focusOf(g);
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
        // The hero's fight is the group's: a player's unit near it always; a creep only when the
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
      case "rejoin":
        return; // never stands: `apply` dissolves the group instead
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
   *  out is refused with a reason — the execution engine's half of "the target does not exist"
   *  (design.md §2, §5).
   *
   *  What the player is TOLD is written here, from what was done (`told`), and not by the
   *  model: in a real match the model's own line said "the catapults are attacking their base"
   *  while the order had gone to five Berserkers — 22 of 31 failed instructions were reported
   *  to the player as done. The model's `say` is shown only when it changed nothing (an answer,
   *  a question back). The model is not told any of this: it is not asked again about an
   *  instruction it got wrong. */
  apply(intents: Intents): { applied: string[]; rejected: string[]; told: string[] } {
    const applied: string[] = [];
    const rejected: string[] = [];
    const told: string[] = [];
    const ok = (what: string, text: string): void => {
      applied.push(what);
      told.push(`✓ ${text}`);
    };
    const bad = (what: string, why: string): void => {
      rejected.push(`${what}: ${why}`);
      told.push(`✗ ${why}`);
    };
    const selError = (sel: Selector): string | null =>
      !PICKS.includes(sel.pick) ? `没有「${sel.pick}」这个条件`
        : !(CLASSES as readonly string[]).includes(sel.kind) && !this.def(sel.kind) ? `没有「${sel.kind}」这个类型或类别` : null;

    if (intents.macro !== undefined) {
      if (intents.macro === "auto" || intents.macro === "hold") {
        this.macro = intents.macro;
        ok(`M ${intents.macro}`, intents.macro === "auto" ? "运营恢复自动" : "运营暂停花钱：只采集，你点名要的仍会造");
      } else bad(`M ${String(intents.macro)}`, "运营模式只能是 auto 或 hold");
    }

    for (const [id, n] of Object.entries(intents.want ?? {})) {
      const def = this.def(id);
      const what = `W ${id} ${n === "auto" ? "-" : n}`;
      if (!def) bad(what, `没有「${id}」这个类型`);
      else if (def.isHero) bad(what, "英雄归你，我不能造");
      else if (!this.isOurs(id)) bad(what, `${def.name}不是我方能造的`);
      else if (n === "auto") {
        this.want.delete(id);
        this.ban.delete(id);
        ok(what, `${def.name}恢复默认`);
      } else if (!Number.isFinite(n) || n < 0) bad(what, "数量不对");
      else if (n === 0) {
        this.want.delete(id);
        this.ban.add(id);
        const k = this.cancelMaking(id);
        ok(what, `不再造${def.name}${k ? `，取消了在建或排队的 ${k} 个` : ""}`);
      } else {
        this.ban.delete(id);
        this.want.set(id, Math.floor(n));
        ok(what, `${def.name}至少 ${Math.floor(n)} 个${this.ai.techMeets(id) ? "" : "（前置还没满足，满足后开造）"}`);
      }
    }

    const e = intents.econ;
    if (e?.expand !== undefined) {
      if (e.expand === "off") {
        this.econ.expand = "off";
        ok("E expand off", `不开分矿${this.cancelExpansion() ? "，在建的分基地已取消" : ""}`);
      } else if (e.expand === "now") {
        this.econ.expand = "now";
        this.hallsAtNow = this.hallCount();
        ok("E expand now", "开分矿：钱够、矿点没有敌人时动工");
      } else if (e.expand === "auto") {
        this.econ.expand = "auto";
        for (const k of [...this.proposed.keys()]) if (k.startsWith("expand")) this.proposed.delete(k);
        ok("E expand auto", "开分矿按默认时机，动工前我会先提议");
      } else bad(`E expand ${String(e.expand)}`, "开分矿只能是 now、off 或 auto");
    }
    if (e?.tech !== undefined) {
      if (e.tech === "auto") {
        this.econ.tech = "auto";
        ok("E tech auto", "升本按默认时机，升之前我会先提议");
      } else if (e.tech === 1 || e.tech === 2 || e.tech === 3) {
        this.econ.tech = e.tech;
        ok(`E tech ${e.tech}`, e.tech === 1 ? "不升本" : `科技升到 ${e.tech} 本为止`);
      } else bad(`E tech ${String(e.tech)}`, "科技只能是 1、2、3 或 auto");
    }
    if (e?.army !== undefined) {
      if (e.army === "on" || e.army === "off") {
        this.econ.army = e.army;
        ok(`E army ${e.army}`, e.army === "on" ? "恢复自动造兵" : "停止自动造兵（你点名要的仍会造）");
      } else bad(`E army ${String(e.army)}`, "自动造兵只能是 on 或 off");
    }
    if (e?.mix !== undefined) {
      if (e.mix === "auto") {
        this.econ.mix = null;
        ok("E mix auto", "自动造兵恢复默认配比");
      } else {
        const wrong = Object.entries(e.mix).find(([id, w]) => {
          const d = this.def(id);
          return !d || !this.isOurs(id) || d.isHero || d.isBuilding || id === this.table.worker || !(w > 0);
        });
        if (wrong || Object.keys(e.mix).length === 0) bad("E mix", wrong ? `「${wrong[0]}」不能放进造兵配比` : "配比是空的");
        else {
          this.econ.mix = { ...e.mix };
          for (const id of Object.keys(e.mix)) this.ban.delete(id);
          ok(`E mix ${Object.entries(e.mix).map(([id, w]) => `${id} ${w}`).join(" ")}`,
            `自动造兵按 ${Object.entries(e.mix).map(([id, w]) => `${this.nameOf(id)} ${w}`).join("、")} 的比例出`);
        }
      }
    }

    for (const o of intents.orders ?? []) {
      const what = `A ${o.who} ${o.verb}${o.place ? ` ${o.place}` : ""}`;
      if (!VERBS.includes(o.verb)) {
        bad(what, `没有「${o.verb}」这个动作`);
        continue;
      }
      const needsPlace = o.verb === "attack" || o.verb === "move" || o.verb === "harass";
      if ((needsPlace || (o.place && o.verb === "defend")) && !(o.place && this.place(o.place))) {
        bad(what, o.place ? `没有「${o.place}」这个地点` : `${VERB_ZH[o.verb]}要说去哪`);
        continue;
      }
      const who = this.resolveWho(o.who, "order");
      if ("err" in who) {
        bad(what, who.err);
        continue;
      }
      if (o.verb === "rejoin") {
        if (who.g === "1") ok(what, o.who === "all" ? "所有分队归队，并回主力" : "主力没有变化");
        else {
          this.dissolve(who.g);
          ok(what, `${who.label}归队`);
        }
        continue;
      }
      const place = o.verb === "retreat" ? "home" : o.verb === "defend" ? o.place || "home" : needsPlace ? o.place! : "";
      this.orders.set(who.g, { verb: o.verb, place });
      this.sentHome.delete(who.g);
      ok(what, `${who.label} → ${VERB_ZH[o.verb]}${place && o.verb !== "retreat" ? ` ${this.placeZh(place)}` : ""}`);
    }

    for (const f of intents.focus ?? []) {
      const what = `F ${f.who} ${f.sel ? `${f.sel.pick} ${f.sel.kind}` : "-"}`;
      const wrong = f.sel ? selError(f.sel) : null;
      if (wrong) {
        bad(what, wrong);
        continue;
      }
      let groups: string[];
      let label: string;
      if (f.who === "all") {
        // Everybody: the main army (which the type groups follow) and every party.
        for (const g of [...this.focus.keys()]) this.focus.delete(g);
        groups = ["1", ...new Set([...this.partyOf.values()].map(String))];
        label = "全军";
      } else {
        const who = this.resolveWho(f.who, "focus");
        if ("err" in who) {
          bad(what, who.err);
          continue;
        }
        groups = [who.g];
        label = who.label;
      }
      for (const g of groups) {
        if (f.sel) this.focus.set(g, { kind: f.sel.kind, pick: f.sel.pick });
        else this.focus.delete(g);
      }
      ok(what, f.sel ? `${label}集火${this.selZh(f.sel)}` : `${label}取消集火`);
    }

    for (const c of intents.cast ?? []) {
      const def = this.def(c.type);
      const what = `C ${c.type} ${c.code}${c.off ? " -" : c.sel ? ` ${c.sel.pick} ${c.sel.kind}` : ""}`;
      if (!def || !this.isOurs(c.type) || def.isHero || def.isBuilding) {
        bad(what, def?.isHero ? "英雄的技能由你自己放" : `「${c.type}」不是我方的兵种`);
        continue;
      }
      const ab = this.spellsOf(def).find((a) => a.code === c.code || a.id === c.code || a.name === c.code);
      if (!ab) {
        bad(what, `${def.name}没有「${c.code}」这个技能`);
        continue;
      }
      const key = `${c.type}:${ab.code}`;
      if (c.off) {
        this.casts.delete(key);
        ok(what, `${def.name}不再按你的要求放${ab.name}`);
        continue;
      }
      if (ab.target === "point") {
        bad(what, `${ab.name}要指定地点，我还不会放`);
        continue;
      }
      if (ab.target === "unit" && !c.sel) {
        bad(what, `${ab.name}要说对谁放`);
        continue;
      }
      const wrong = ab.target === "unit" && c.sel ? selError(c.sel) : null;
      if (wrong) {
        bad(what, wrong);
        continue;
      }
      const sel = ab.target === "unit" ? c.sel : null;
      this.casts.set(key, { type: c.type, code: ab.code, sel });
      const have = this.armyUnits().filter((u) => u.typeId === c.type);
      // The sim refuses SILENTLY ("") a spell whose button is not on the card yet — the research
      // it needs. Every other refusal (no target, no mana, cooling down) passes by itself.
      const able = have.some((u) => this.world.castError(u.id, ab.code, 0, u.x, u.y) !== "");
      const note = !have.length ? `（现在还没有${def.name}）` : able ? "" : `（现在还放不了，多半是${ab.name}还没研究；能放之后自动生效）`;
      ok(what, `${def.name}${sel ? `看到${this.selZh(sel)}就放${ab.name}` : `交战时放${ab.name}`}${note}`);
    }

    // The outcome is the adjutant's reply. The model's own line only when it changed nothing.
    if (told.length) this.p.show(told.join("；").slice(0, 400));
    else if (intents.say) {
      this.p.show(String(intents.say).slice(0, 200));
      applied.push("say");
    }
    // An order changed: every unit is looked at afresh on the next pass.
    if (applied.length) this.issued.clear();
    return { applied, rejected, told };
  }

  private oursSet: Set<string> | null = null;
  /** Is this a type our race makes? */
  private isOurs(id: string): boolean {
    this.oursSet ??= new Set(this.p.host.registry.byRace(this.ai.race).map((d) => d.id));
    return this.oursSet.has(id) && this.ai.makeable(id);
  }

  /** The spells a unit type can be TOLD to cast: on its sheet, not passive, with a button. */
  private spellsOf(def: UnitDef): AbilityDef[] {
    const out: AbilityDef[] = [];
    for (const id of def.abilities) {
      const a = this.p.host.abilities.get(id);
      if (a && a.target !== "passive" && !a.buttonHidden && !a.isItem && a.name) out.push(a);
    }
    return out;
  }

  /**
   * WHO an order or a focus rule is for → the group it stands on.
   *
   *   1 | main      the main army: every unit with no group of its own
   *   all           everybody: every party and type group is dissolved into the main army
   *   2..9          a party that exists
   *   <type>        every unit of the type, now and later (taken out of any party)
   *   <type>:<n>    n units of the type, made a party; a worker type may only be named this way
   *   hurt          the units under `HURT_PCT` of their life right now, made a party
   *
   * A focus rule makes no party and takes nobody out of one.
   */
  private resolveWho(who: string, why: "order" | "focus"): { g: string; label: string } | { err: string } {
    const army = this.armyUnits();
    if (who === "1" || who === "main") return { g: "1", label: this.label("1", army.filter((u) => this.groupOf(u) === "1").length) };
    if (who === "all") {
      this.partyOf.clear();
      for (const g of [...this.orders.keys()]) if (g !== "1") this.orders.delete(g);
      for (const g of [...this.focus.keys()]) if (g !== "1") this.focus.delete(g);
      this.sentHome.clear();
      return { g: "1", label: `全军 ${army.length} 个` };
    }
    if (AgentDriver.isParty(who)) {
      const n = [...this.partyOf.values()].filter((p) => String(p) === who).length;
      return n ? { g: who, label: this.label(who, n) } : { err: `没有 ${who} 队` };
    }
    const full = "分队已经用满了（2 到 9 队），先让一些归队";
    if (who === "hurt") {
      if (why === "focus") return { err: "集火要下给主力、已有的分队或某个兵种" };
      const hurt = army.filter((u) => u.hp / Math.max(1, u.maxHp) < HURT_PCT);
      if (!hurt.length) return { err: "现在没有残血的单位（血量低于一半）" };
      const party = this.newParty(hurt);
      return party ? { g: String(party), label: `残血的 ${hurt.length} 个单位（编为 ${party} 队）` } : { err: full };
    }
    const [type, count] = who.split(":");
    const def = this.def(type);
    if (!def || !this.isOurs(type) || def.isHero || def.isBuilding) {
      return { err: def?.isHero ? "英雄归你自己操作" : `「${who}」不是我方的兵种、分队，也不是 all、hurt` };
    }
    const worker = type === this.table.worker;
    if (count === undefined) {
      if (worker) return { err: `${def.name}要说几个，比如 ${type}:1` };
      const mine = army.filter((u) => u.typeId === type && (why === "order" || !this.partyOf.has(u.id)));
      if (!mine.length) return { err: `现在没有${def.name}` };
      if (why === "order") for (const u of mine) this.partyOf.delete(u.id);
      return { g: type, label: this.label(type, mine.length) };
    }
    const n = Number(count);
    if (why === "focus" || !Number.isInteger(n) || n < 1) return { err: why === "focus" ? "集火要下给主力、已有的分队或某个兵种" : `「${who}」的数量不对` };
    const free = worker ? this.freePeons() : army.filter((u) => u.typeId === type && !this.partyOf.has(u.id));
    if (!free.length) return { err: `现在没有可以抽调的${def.name}` };
    // The nearest to one another, so a party is not assembled from across the map.
    const anchor = free[0];
    if (!worker) free.sort((a, b) => Math.hypot(a.x - anchor.x, a.y - anchor.y) - Math.hypot(b.x - anchor.x, b.y - anchor.y) || a.id - b.id);
    const taken = free.slice(0, n);
    const party = this.newParty(taken);
    if (!party) return { err: full };
    return { g: String(party), label: `${def.name}×${taken.length}（编为 ${party} 队${taken.length < n ? "，只有这么多" : ""}）` };
  }

  /** The workers free to be sent somewhere: not building, not inside a mine, not already sent.
   *  A lumber worker first — taking one off the gold costs more. */
  private freePeons(): SimUnit[] {
    const out: SimUnit[] = [];
    for (const u of this.world.units.values()) {
      if (u.owner !== this.p.player || u.hp <= 0 || !u.isPeon || isOffField(u) || this.partyOf.has(u.id)) continue;
      if (u.constructing !== 0 || u.buildPending || u.inMine) continue;
      out.push(u);
    }
    const rank = (u: SimUnit): number => (u.resKind === "lumber" ? 0 : u.resKind === "gold" ? 2 : 1);
    return out.sort((a, b) => rank(a) - rank(b) || a.id - b.id);
  }

  /** Make `units` a party under the lowest free number; 0 when 2..9 are all in use. */
  private newParty(units: readonly SimUnit[]): number {
    const used = new Set(this.partyOf.values());
    for (let p = 2; p <= 9; p++) {
      if (used.has(p)) continue;
      for (const u of units) this.partyOf.set(u.id, p);
      this.orders.delete(String(p));
      this.focus.delete(String(p));
      return p;
    }
    return 0;
  }

  /** A group goes back into the main army (a worker party back to work). */
  private dissolve(g: string): void {
    if (AgentDriver.isParty(g)) for (const [id, p] of [...this.partyOf]) if (String(p) === g) this.partyOf.delete(id);
    this.orders.delete(g);
    this.focus.delete(g);
    this.sentHome.delete(g);
  }

  /** Cancel what is being built or trained of a type; how many. */
  private cancelMaking(type: string): number {
    let n = 0;
    for (const u of [...this.world.units.values()]) {
      if (u.owner !== this.p.player || u.hp <= 0 || !u.building) continue;
      if (u.typeId === type && u.building.constructionLeft > 0) {
        if (this.p.host.execute(this.p.player, { c: "cancelbuild", buildingId: u.id })) n++;
        continue;
      }
      for (let i = u.building.queue.length - 1; i >= 0; i--) {
        if (u.building.queue[i].unitId !== type) continue;
        if (this.p.host.execute(this.p.player, { c: "canceltrain", buildingId: u.id, index: i })) n++;
      }
    }
    return n;
  }

  private hallsAtNow = 0;
  private hallCount(): number {
    let n = 0;
    for (const u of this.world.units.values()) {
      if (u.owner === this.p.player && u.hp > 0 && u.building && (this.table.halls as readonly string[]).includes(u.typeId)) n++;
    }
    return n;
  }

  /** `E expand off`: a hall still going up beside a second mine is cancelled. */
  private cancelExpansion(): number {
    const [t1] = this.table.halls;
    if (this.halls().length < 1) return 0;
    let n = 0;
    for (const u of [...this.world.units.values()]) {
      if (u.owner !== this.p.player || u.hp <= 0 || u.typeId !== t1 || !u.building || u.building.constructionLeft <= 0) continue;
      if (this.p.host.execute(this.p.player, { c: "cancelbuild", buildingId: u.id })) n++;
    }
    return n;
  }

  /** The standing intents in one line, for the overlay. */
  summary(): string {
    const parts = [`运营 ${this.macro === "auto" ? "自动" : "暂停花钱"}`];
    if (this.econ.expand !== "auto") parts.push(this.econ.expand === "off" ? "不开矿" : "开分矿");
    if (this.econ.tech !== "auto") parts.push(`最高 ${this.econ.tech} 本`);
    if (this.econ.army === "off") parts.push("不自动造兵");
    if (this.econ.mix) parts.push(`配比 ${Object.entries(this.econ.mix).map(([id, w]) => `${this.nameOf(id)}${w}`).join(" ")}`);
    const groups = new Set<string>(["1", ...this.orders.keys(), ...this.focus.keys(), ...[...this.partyOf.values()].map(String)]);
    for (const g of [...groups].sort()) {
      const o = this.orderOf(g);
      const f = this.focusOf(g);
      parts.push(`${this.label(g)} ${VERB_ZH[o.verb]}${o.place && o.verb !== "retreat" ? ` ${this.placeZh(o.place)}` : ""}${f ? ` 集火${this.selZh(f)}` : ""}`);
    }
    for (const c of this.casts.values()) parts.push(`${this.nameOf(c.type)}放${this.p.host.abilities.get(c.code)?.name ?? c.code}`);
    if (this.want.size) parts.push(`需求 ${[...this.want].map(([id, n]) => `${this.nameOf(id)}×${n}`).join(" ")}`);
    if (this.ban.size) parts.push(`不造 ${[...this.ban].map((id) => this.nameOf(id)).join(" ")}`);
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
      this.p.show("Agent 要在祭坛召唤：先造好祭坛。");
      return false;
    }
    this.summoned = true;
    this.macroT = MACRO_PERIOD;
    this.armyT = ARMY_PERIOD;
    this.p.show("Agent 已就位：除英雄外的单位由我指挥。");
    // design.md §1: at the summons the adjutant asks how to play, with a recommendation; with
    // no answer the default opening is played.
    const mix = Object.entries(this.strategy.mix).sort((a, b) => b[1] - a[1]).map(([id]) => this.nameOf(id)).join("、");
    this.p.show(`这把怎么打？默认：主要出${mix}，升本和开分矿之前我会先提议。你可以直接说，比如「以猎头为主」「攀三本」「不开矿」「先别造兵」；不说就按默认。`);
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
      u.nameOverride = AGENT_NAME;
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
      name: "召唤 Agent", hotkey: "G", icon,
      desc: "召唤 Agent：除英雄以外的所有单位交给 Agent 指挥，你只操作英雄。不消耗资源，没有冷却。",
      disabled: (u.building?.constructionLeft ?? 0) > 0,
    };
  }

  /** A chat line the authority delivered. The player's own lines are instructions once the
   *  adjutant is there; "/agent" (or "召唤 Agent") is the summons until the altar has a button. */
  heard(line: ChatLine): void {
    if (line.from === this.p.player) this.told(line.text);
  }

  /** The player's words to the adjutant — a line of chat, or the adjutant's own entry box
   *  (overlay.ts). Read by the agent_engine at its next fire. */
  told(raw: string): void {
    const text = raw.trim();
    if (!text) return;
    if (/^(\/agent|召唤\s*agent|召唤副官|召唤)$/i.test(text)) {
      this.summon();
      return;
    }
    if (!this.summoned) {
      this.p.show("Agent 还没有召唤：选中造好的祭坛，点「召唤 Agent」。");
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
      // One hero only, on a melee map (see `ready`); a custom map's script caps its own.
      if (this.def(cmd.unitId)?.isHero) return !this.p.melee || !this.hasHero();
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
    const spells = kind === "unit" ? this.spellsOf(d).map((a) => ({ code: a.code, name: a.name, target: a.target === "unit" ? "unit" as const : a.target === "point" ? "point" as const : "none" as const })) : [];
    return { name: d.name, kind, food: d.foodUsed, gold: d.goldCost, lumber: d.lumberCost, ...(spells.length ? { spells } : {}) };
  }

  /** What the enemy's races make, by name: the player says "their Archmage" before one has been
   *  seen, and the lobby has told them the race. Names only — nothing here says what the enemy
   *  HAS. */
  foes(): Record<string, { name: string; kind: CatalogEntry["kind"] }> {
    const out: Record<string, { name: string; kind: CatalogEntry["kind"] }> = {};
    for (const s of this.p.starts) {
      if (s.player === this.p.player || this.p.host.coAllied(this.p.player, s.player)) continue;
      const race = this.p.host.playerRace(s.player);
      if (!race) continue;
      for (const d of this.p.host.registry.byRace(race)) {
        // What the race's tech tree makes, as for our own catalog: without this the list held
        // 108 names for the Human, campaign heroes among them, and the model wrote Antonidas's
        // code for "their Archmage".
        if (!this.ai.makeable(d.id)) continue;
        const e = this.catalogEntry(d.id);
        if (e && e.name) out[d.id] = { name: e.name, kind: e.kind };
      }
    }
    return out;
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
      } else if (u.isPeon && this.partyOf.has(u.id)) {
        // A worker the player sent somewhere: listed with the party it is, not with the economy.
        army.push({ ...this.view(u), g: this.groupOf(u) });
        types.add(u.typeId);
      } else if (u.isPeon) {
        peons.total++;
        if (u.constructing !== 0 || u.buildPending || u.order === "repair") peons.build++;
        else if (u.resKind === "gold" || u.inMine) peons.gold++;
        else if (u.resKind === "lumber") peons.wood++;
        else peons.idle++;
      } else if (!u.isHero && !isOffField(u) && !u.ward && !u.locust && !this.isAdjutant(u)) {
        army.push({ ...this.view(u), g: this.groupOf(u) });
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
    const groups = new Map<string, number>([["1", 0]]);
    for (const a of army) groups.set(a.g, (groups.get(a.g) ?? 0) + 1);
    for (const c of this.casts.values()) types.add(c.type);
    for (const id of this.ban) types.add(id);
    for (const id of Object.keys(this.econ.mix ?? {})) types.add(id);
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
      groups: [...groups].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([id, n]) => {
        const o = this.orderOf(id);
        return { id, n, verb: o.verb, place: o.place, focus: this.focusOf(id), sentHome: this.sentHome.has(id) };
      }),
      econ: { ...this.econ, mix: this.econ.mix ? { ...this.econ.mix } : null },
      ban: [...this.ban].sort(),
      casts: [...this.casts.values()].map((c) => ({ ...c })),
      proposals: this.pending(),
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
