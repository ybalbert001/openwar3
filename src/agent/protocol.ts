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
  | "hold";

export const VERBS: readonly Verb[] = ["follow", "attack", "move", "defend", "retreat", "harass", "hold"];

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

export interface Intents {
  /** The economy: `auto` builds and trains by itself, `hold` only harvests (saves the bank). */
  macro?: "auto" | "hold";
  /** "Have at least N of this type" — merged into the standing table; 0 takes a type out. */
  want?: Record<string, number>;
  /** Squad membership: move N units of a type into a squad, or everything (`all`), or send the
   *  squad's units back to squad 1 (`none`). */
  squads?: Array<{ squad: number; take: Record<string, number> | "all" | "none" }>;
  /** Squad orders. */
  orders?: Array<{ squad: number; verb: Verb; place?: string }>;
  /** Focus-fire rules, one per squad; `sel` null clears it. */
  focus?: Array<{ squad: number; sel: Selector | null }>;
  /** A line for the player, shown on screen. */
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
  /** Our fighting units — everything but the hero, the workers and the buildings. */
  army: Array<UnitView & { sq: number }>;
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
  /** `sentHome`: the execution engine pulled this squad home hurt from a harass; its standing
   *  order is that retreat until the player gives it another. */
  squads: Array<{ squad: number; n: number; verb: Verb; place: string; focus: Selector | null; sentHome: boolean }>;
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
  | { t: "ack"; id: number; applied: string[]; rejected: string[] };

/** Where the agent_engine listens unless the page is told otherwise. Loopback only. */
export const DEFAULT_AGENT_URL = "ws://127.0.0.1:8765";
