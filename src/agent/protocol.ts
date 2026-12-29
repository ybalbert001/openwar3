// The WC3 agent's wire (design.md §2) — OURS, nothing here is Warcraft III's.
//
// Three parts, as the design splits them:
//
//   agent_engine          a process OUTSIDE the page (../../agent_engine, Python). A timer fires,
//                         it asks the page for the state, calls the model, and sends back INTENTS.
//   the execution engine  src/agent/exec.ts, in the page. It keeps the intents standing and turns
//                         them into player commands every pass — which units, which coordinates.
//   the game engine       OpenWar3. Everything leaves through `RtsController.execute`.
//
// The page is the CLIENT of a WebSocket the agent_engine listens on (a page cannot listen). The
// agent_engine PULLS: it sends `get`, the page answers `state`. Nothing is pushed but `hello`.
// Everything is plain JSON with sim ids and four-letter type ids, never an object reference.

/** What a squad is told to do. Standing: it holds until another order replaces it. */
export type Verb =
  /** Stay with the hero; fight what comes near it. No place. */
  | "follow"
  /** Attack-move to a place and keep fighting there. */
  | "attack"
  /** Walk to a place without stopping to fight. */
  | "move"
  /** Attack-move to a place (home when none is named) and stand there. */
  | "defend"
  /** Walk home. */
  | "retreat"
  /** Attack-move to a place, go for the workers there, come home when the squad is badly hurt. */
  | "harass"
  /** Hold position. */
  | "hold"
  /** Not a standing order: the group is dissolved and its units go back to the main army (a
   *  worker back to work). */
  | "rejoin";

export const VERBS: readonly Verb[] = ["follow", "attack", "move", "defend", "retreat", "harass", "hold", "rejoin"];

/** How ONE target is picked out of what a squad can see. The model names the condition; the
 *  execution engine does the arithmetic (design.md §5: a 30B model cannot find a minimum). */
export type Pick = "lowest_hp" | "lowest_hp_pct" | "highest_hp" | "nearest";
export const PICKS: readonly Pick[] = ["lowest_hp", "lowest_hp_pct", "highest_hp", "nearest"];

/** A unit class a selector may name instead of a type id. */
export type UnitClass = "any" | "hero" | "worker" | "building" | "tower" | "caster" | "ranged" | "melee" | "air";
export const CLASSES: readonly UnitClass[] = ["any", "hero", "worker", "building", "tower", "caster", "ranged", "melee", "air"];

export interface Selector {
  /** A four-letter type id (`hfoo`) or a class. */
  kind: string;
  pick: Pick;
}

/** The economy's switches — what the player may decide about the default build
 *  (design.md §1: a second town and the next tier are theirs to refuse). */
export interface Econ {
  /** A second town: `auto` = at the build's own time, proposed first; `off` = never (one going
   *  up is cancelled); `now` = as soon as it can be afforded. */
  expand: "auto" | "off" | "now";
  /** The highest hall tier to go to; `auto` = the build's own, each step proposed first. */
  tech: 1 | 2 | 3 | "auto";
  /** Does the plan train an army by itself? (`off`: only what `want` names is made.) */
  army: "on" | "off";
  /** The army the plan trains, as shares by type; null = the build's own. */
  mix: Record<string, number> | null;
}

/**
 * WHO an order is for, as the model writes it — a selection condition, like a focus target
 * (design.md §2). `1` the main army; `all` everybody; `2`..`9` a party; a type id, every unit of
 * the type; `<type>:<n>`, n units of it (a new party — the only way a worker is named); `hurt`,
 * the units under half their life (a new party). See exec.ts `resolveWho`.
 */
export type Who = string;

export interface Intents {
  /** The economy: `auto` builds and trains by itself, `hold` only harvests (saves the bank). */
  macro?: "auto" | "hold";
  /** Per type: N ≥ 1 "have at least N"; 0 "never make this" (what is queued or going up is
   *  cancelled); `auto` drops both. */
  want?: Record<string, number | "auto">;
  econ?: { expand?: Econ["expand"]; tech?: Econ["tech"]; army?: Econ["army"]; mix?: Record<string, number> | "auto" };
  /** Orders. */
  orders?: Array<{ who: Who; verb: Verb; place?: string }>;
  /** Focus-fire rules; `sel` null clears it. */
  focus?: Array<{ who: Who; sel: Selector | null }>;
  /** Spell rules: every unit of `type` casts `code` on what `sel` picks, whenever it can
   *  (`sel` null for a spell with no target: pressed in a fight). `off` drops the rule. */
  cast?: Array<{ type: string; code: string; sel: Selector | null; off?: boolean }>;
  /** A line for the player. Shown only when the reply changes nothing: what was DONE is told
   *  by the execution engine (exec.ts `apply`). */
  say?: string;
}

/** A named spot on the map — what the model says instead of coordinates. */
export interface Place {
  id: string;
  /** What it is, for the prompt. */
  note: string;
  x: number;
  y: number;
}

export interface CatalogEntry {
  name: string;
  kind: "unit" | "building" | "hero" | "worker";
  food: number;
  gold: number;
  lumber: number;
  /** The spells a unit of this type can be told to cast (`Intents.cast`). */
  spells?: Array<{ code: string; name: string; target: "unit" | "point" | "none" }>;
}

export interface UnitView {
  id: number;
  type: string;
  hp: number;
  maxHp: number;
  x: number;
  y: number;
  /** What the unit is attacking right now, when it has a target: the sim's own `targetId`.
   *  `ours` says the target is one of the player's units or buildings. */
  tgt?: { id: number; type: string; ours: boolean };
}

export interface AgentState {
  /** Game seconds. */
  t: number;
  /** Has the player summoned the adjutant (design.md §1)? Before that the model is not asked. */
  summoned: boolean;
  gold: number;
  wood: number;
  food: [used: number, cap: number];
  hero: (UnitView & { lvl: number; mp: number; maxMp: number; alive: boolean }) | null;
  /** Our fighting units — everything but the hero, the workers and the buildings — and the
   *  workers the player sent somewhere. `g` is the group: "1", a party's number, or a type id. */
  army: Array<UnitView & { g: string }>;
  peons: { total: number; gold: number; wood: number; build: number; idle: number };
  /** Our buildings by type: how many stand, and how many of them are finished. */
  bld: Array<{ type: string; n: number; done: number }>;
  /** What is being trained or researched right now. */
  making: Array<{ type: string; n: number }>;
  /** Enemy PLAYER units and buildings this player can SEE right now (fog of war applies).
   *  `base`: it stands within 1600 of one of our halls (exec.ts `BASE_RADIUS`). */
  enemy: Array<UnitView & { cls: UnitClass; base: boolean }>;
  /** Our finished buildings that are below their full life. */
  hurt: UnitView[];
  /** Gold left in the mines our halls stand at. */
  mineGold: number;
  /** Creeps in sight. */
  creeps: UnitView[];
  /** The standing intents, as the execution engine holds them. */
  macro: "auto" | "hold";
  want: Record<string, number>;
  /** The requests in `want` that cannot be started yet, each with the type ids it requires. */
  wantBlocked: Record<string, string[]>;
  /** `sentHome`: the execution engine pulled this group home hurt from a harass; its standing
   *  order is that retreat until the player gives it another. */
  groups: Array<{ id: string; n: number; verb: Verb; place: string; focus: Selector | null; sentHome: boolean }>;
  econ: Econ;
  /** Types the player said never to make. */
  ban: string[];
  /** The player's spell rules. */
  casts: Array<{ type: string; code: string; sel: Selector | null }>;
  /** Decisions proposed to the player that go ahead in `left` game seconds unless refused. */
  proposals: Array<{ key: string; left: number }>;
  /** What the player typed since the last `state`. */
  said: Array<{ t: number; text: string }>;
}

export interface Hello {
  t: "hello";
  proto: 1;
  map: string;
  player: number;
  race: string;
  places: Place[];
  /** Every type id the state can mention, with its name in the install's language. */
  catalog: Record<string, CatalogEntry>;
  /** What the enemy's races make, by name (exec.ts `foes`). */
  foes?: Record<string, { name: string; kind: CatalogEntry["kind"] }>;
}

export type ToPage =
  | { t: "get"; id: number }
  | { t: "intents"; id: number; intents: Intents }
  | { t: "say"; text: string }
  /** What the model is thinking, as it is written: the line so far, then once more with `done`
   *  when the line is whole. Shown on screen and nothing else (design.md §4). */
  | { t: "think"; text: string; done: boolean };

export type ToEngine =
  | Hello
  | { t: "state"; id: number; state: AgentState }
  | { t: "ack"; id: number; applied: string[]; rejected: string[]; told: string[] };

/** Where the agent_engine listens unless the page is told otherwise. Loopback only. */
export const DEFAULT_AGENT_URL = "ws://127.0.0.1:8765";
