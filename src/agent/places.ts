import type { PlusHost } from "../ai/plus";
import type { Place } from "./protocol";

// SEMANTIC PLACES (design.md §2: "地点用语义地点") — OURS.
//
// The model never says a coordinate. It says `enemy_base`, and this table is what that means on
// the map being played. Nothing here is specific to Echo Isles: every name is read off the
// match — the start locations the lobby seated, the gold mines the map placed, the creep camps
// the minimap marks.

/** A gold mine this close to a start location is that base's own mine. World units. */
const OWN_MINE = 1600;

const dist = (ax: number, ay: number, bx: number, by: number): number => Math.hypot(ax - bx, ay - by);

export function buildPlaces(
  host: PlusHost,
  player: number,
  starts: ReadonlyArray<{ player: number; x: number; y: number }>,
): Place[] {
  const places: Place[] = [];
  const home = starts.find((s) => s.player === player) ?? { player, x: 0, y: 0 };
  places.push({ id: "home", note: "our main base", x: home.x, y: home.y });

  const foes = starts.filter((s) => s.player !== player && !host.coAllied(player, s.player));
  foes.forEach((s, i) => {
    places.push({ id: i === 0 ? "enemy_base" : `enemy_base${i + 1}`, note: "the enemy's main base", x: s.x, y: s.y });
  });

  // The mines that are nobody's start: the nearest to us is where WE would expand, the nearest
  // to the enemy where THEY would. On a two-player map those two are what "the expansion" means.
  const free = [...host.world.mines.values()].filter((m) => !starts.some((s) => dist(m.x, m.y, s.x, s.y) < OWN_MINE));
  const taken = new Set<number>();
  const nearestFree = (x: number, y: number) => {
    let best: (typeof free)[number] | null = null;
    for (const m of free) {
      if (taken.has(m.id)) continue;
      if (!best || dist(m.x, m.y, x, y) < dist(best.x, best.y, x, y)) best = m;
    }
    if (best) taken.add(best.id);
    return best;
  };
  const ourExp = nearestFree(home.x, home.y);
  if (ourExp) places.push({ id: "home_exp", note: "the gold mine nearest our base (our natural expansion)", x: ourExp.x, y: ourExp.y });
  if (foes[0]) {
    const theirExp = nearestFree(foes[0].x, foes[0].y);
    if (theirExp) places.push({ id: "enemy_exp", note: "the gold mine nearest the enemy base (their natural expansion)", x: theirExp.x, y: theirExp.y });
    places.push({ id: "mid", note: "halfway between the two bases", x: (home.x + foes[0].x) / 2, y: (home.y + foes[0].y) / 2 });
  }
  let n = 0;
  for (const m of free) {
    if (taken.has(m.id)) continue;
    places.push({ id: `mine${++n}`, note: "another gold mine", x: m.x, y: m.y });
  }

  // The creep camps, nearest to us first — where a hero goes to level.
  const camps = [...host.creepCamps()].sort((a, b) => dist(a.x, a.y, home.x, home.y) - dist(b.x, b.y, home.x, home.y));
  camps.forEach((c, i) => {
    places.push({ id: `camp${i + 1}`, note: `creep camp, level ${c.level}`, x: c.x, y: c.y });
  });
  return places.map((p) => ({ ...p, x: Math.round(p.x), y: Math.round(p.y) }));
}

/** The place a point is nearest to — how a position is said in words. */
export function nearestPlace(places: readonly Place[], x: number, y: number): Place {
  let best = places[0];
  for (const p of places) if (dist(p.x, p.y, x, y) < dist(best.x, best.y, x, y)) best = p;
  return best;
}
