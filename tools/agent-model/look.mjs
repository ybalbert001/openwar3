// How the Agent is DRESSED: textures drawn here by code, the UVs that put them on the robot, and
// the parts the source model does not have (glowing eyes, a chest core, a holographic ring at its
// feet). Called by convert.mjs once the bind-pose geometry and the sequences are known.
//
// The source robot has no UVs and three flat colours. Warcraft III's units are hand-painted, and
// flat colour under the game's plain lighting reads as plastic, so:
//   • every triangle is UNWELDED and gets a planar UV along its dominant axis (box mapping), so a
//     tiling panel texture runs over it at a fixed size in game units;
//   • "Main" (the orange shell) becomes pale steel PANELS: seams, bevels, rivets, a cyan pin-line;
//   • "Grey" (joints, bands, hands, feet) becomes TEAM-COLOUR trim with dark grooves — where a WC3
//     unit wears its owner's colour;
//   • "Black" on the face splits: the two lower discs are the EYES (dark glass + additive cyan glow
//     that pulses), the bars above them stay dark metal (brows);
//   • a hexagonal core on the chest, and two counter-rotating rings on the ground, additive and
//     unshaded, on their own global sequences so they run whatever the unit is doing.

export const TEXTURES = {
  panel: "Units\\OpenWar3\\Agent\\AgentPanel.blp",
  circuit: "Units\\OpenWar3\\Agent\\AgentCircuit.blp",
  helm: "Units\\OpenWar3\\Agent\\AgentHelm.blp",
  crest: "Units\\OpenWar3\\Agent\\AgentCrest.blp",
  trim: "Units\\OpenWar3\\Agent\\AgentTrim.blp",
  dark: "Units\\OpenWar3\\Agent\\AgentDark.blp",
  glow: "Units\\OpenWar3\\Agent\\AgentGlow.blp",
  ring: "Units\\OpenWar3\\Agent\\AgentRing.blp",
  lens: "Units\\OpenWar3\\Agent\\AgentLens.blp",
  lensGlow: "Units\\OpenWar3\\Agent\\AgentLensGlow.blp",
};

const CYAN = [70, 235, 255];
const PANEL_UNITS = 44; // game units per repeat of the panel texture

// ---------------------------------------------------------------------------------------------
// Textures (RGBA, row-major, top row first — v = 0 at the top)

function canvas(n) {
  return { width: n, height: n, data: new Uint8Array(n * n * 4) };
}
function put(img, x, y, c, a = 255) {
  const n = img.width;
  x = ((x % n) + n) % n;
  y = ((y % n) + n) % n;
  img.data.set([c[0], c[1], c[2], a], (y * n + x) * 4);
}
function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}
const mix = (a, b, t) => a.map((x, i) => Math.round(x + (b[i] - x) * t));

/** Gunmetal plates, 128 px = PANEL_UNITS. Seen from the RTS camera a unit is ~100 px tall, so
 *  every feature here is several game units wide or it averages away to flat grey: 2×2 plates
 *  with a dark groove and a bright bevel, a lighter inset plate in two of them, big rivets.
 *  Tiles seamlessly. */
function panel() {
  const n = 128, img = canvas(n), r = rng(7);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const g = 128 + (r() - 0.5) * 10 + Math.sin(y * 0.7) * 2;
    let c = [g - 10, g, g + 16];
    const px = x % 64, py = y % 64;
    if (px < 4 || py < 4) c = [26, 30, 40]; // groove
    else if (px < 7 || py < 7) c = [205, 214, 228]; // bevel catching light
    else if (px > 58 || py > 58) c = mix(c, [46, 52, 66], 0.6); // shadowed far edge
    const inset = (x < 64) !== (y < 64);
    if (inset && px > 16 && px < 52 && py > 16 && py < 52) {
      if (px < 19 || py < 19) c = [40, 46, 58];
      else if (px > 49 || py > 49) c = [190, 198, 212];
      else c = mix(c, [168, 178, 194], 0.55);
    }
    for (const [cx, cy] of [[12, 12], [54, 12], [12, 54], [54, 54]]) {
      const d = Math.hypot(px - cx, py - cy);
      if (d < 3.4) c = d < 1.8 ? [236, 242, 250] : [34, 38, 48];
    }
    put(img, x, y, c);
  }
  return img;
}

/** The emissive half of the panels, laid over them additively with the same UVs: circuit traces
 *  that run along the plates and turn corners, with pads at their ends. Black is nothing. */
function circuit() {
  const n = 128, img = canvas(n);
  const on = new Float32Array(n * n);
  const line = (x0, y0, x1, y1, w, k = 1) => {
    for (let y = Math.min(y0, y1) - w; y <= Math.max(y0, y1) + w; y++)
      for (let x = Math.min(x0, x1) - w; x <= Math.max(x0, x1) + w; x++) {
        const i = ((y + n) % n) * n + ((x + n) % n);
        on[i] = Math.max(on[i], k);
      }
  };
  const pad = (cx, cy, R) => {
    for (let y = -R; y <= R; y++) for (let x = -R; x <= R; x++) {
      const d = Math.hypot(x, y);
      if (d <= R) { const i = ((cy + y + n) % n) * n + ((cx + x + n) % n); on[i] = Math.max(on[i], d < R - 1.5 ? 0.35 : 1); }
    }
  };
  // a long trace across the lower plates, stepping down halfway
  line(0, 92, 40, 92, 1); line(40, 92, 52, 104, 1); line(52, 104, 128, 104, 1);
  // an L in the top-left plate, a short one in the top-right
  line(24, 30, 24, 44, 1); line(24, 44, 44, 44, 1); pad(44, 44, 4); pad(24, 26, 3);
  line(84, 22, 106, 22, 1, 0.8); line(106, 22, 106, 34, 1, 0.8); pad(106, 38, 3);
  pad(80, 92, 3);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const k = on[y * n + x];
    put(img, x, y, CYAN.map((v) => Math.round(v * k)));
  }
  return img;
}

/** The head's crown, projected from above across the whole head (u front→back, v side→side):
 *  darker gunmetal so the head stops reading as a white ball, with grooves either side of the
 *  crest and a ring of plates round the brim. */
function helm() {
  const n = 128, img = canvas(n), r = rng(11);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const g = 84 + (r() - 0.5) * 8;
    let c = [g - 8, g, g + 16];
    const dv = Math.abs(y + 0.5 - n / 2);
    if (dv < 9) c = [52, 58, 72]; // crest channel
    else if (dv < 12) c = [24, 28, 38];
    else if (dv < 15) c = [180, 190, 206];
    const rr = Math.hypot(x + 0.5 - n / 2, y + 0.5 - n / 2) / (n / 2);
    if (rr > 0.78 && rr < 0.82) c = [24, 28, 38];
    else if (rr > 0.82 && rr < 0.86) c = [170, 180, 196];
    put(img, x, y, c);
  }
  return img;
}

/** The crest's glow, additive over the helm: a bright line down the centre, a dimmer pair beside
 *  it, and dashes round the brim. */
function crest() {
  const n = 128, img = canvas(n);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const dv = Math.abs(y + 0.5 - n / 2);
    let k = 0;
    if (dv < 3) k = 1;
    else if (dv < 6) k = 0.35;
    else if (dv > 18 && dv < 20) k = 0.45;
    const dx = x + 0.5 - n / 2, dy = y + 0.5 - n / 2;
    const rr = Math.hypot(dx, dy) / (n / 2), ang = (Math.atan2(dy, dx) / Math.PI + 1) * 180;
    if (rr > 0.9 && rr < 0.95 && ang % 30 < 18) k = Math.max(k, 0.7);
    put(img, x, y, CYAN.map((v) => Math.round(v * k)));
  }
  return img;
}

/** Team-colour trim: transparent where the team colour shows, dark grooves every 16 px and a
 *  darker rim, so a band reads as machined metal in the owner's colour. Drawn over the team
 *  colour with Blend. */
function trim() {
  const n = 64, img = canvas(n);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const py = y % 16;
    let c = [255, 255, 255], a = 0;
    if (py < 2) { c = [20, 22, 28]; a = 230; }
    else if (py < 3) { c = [255, 255, 255]; a = 90; }
    else if (py > 12) { c = [10, 12, 18]; a = 60 + (py - 12) * 30; }
    else if ((x + y * 3) % 23 === 0) { c = [255, 255, 255]; a = 40; } // faint glints
    put(img, x, y, c, a);
  }
  return img;
}

/** Dark gunmetal with a fine grid — the brows, and the glass under the glow. */
function dark() {
  const n = 64, img = canvas(n), r = rng(3);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const g = 34 + (r() - 0.5) * 8;
    let c = [g, g + 4, g + 12];
    if (x % 16 === 0 || y % 16 === 0) c = [58, 66, 82];
    put(img, x, y, c);
  }
  return img;
}

/** Additive glow: cyan with scanlines, black (= nothing) between them. */
function glow() {
  const n = 64, img = canvas(n);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const k = y % 4 < 2 ? 1 : 0.55;
    put(img, x, y, CYAN.map((v) => Math.round(v * k)));
  }
  return img;
}

/** A camera lens, one per eye (0…1 across the eye): a gunmetal bezel, dark glass with a faint
 *  blue depth, an iris ring and a pupil. The opaque base under `lensGlow`. */
function lens() {
  const n = 64, img = canvas(n);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const d = Math.hypot(x + 0.5 - n / 2, y + 0.5 - n / 2) / (n / 2);
    let c;
    if (d > 0.86) c = [70, 76, 88]; // bezel
    else if (d > 0.8) c = [18, 20, 26]; // the bezel's inner shadow
    else {
      const k = 1 - d / 0.8; // glass: darker at the rim, a little deeper blue inside
      c = [8 + 10 * k, 14 + 22 * k, 26 + 40 * k];
    }
    put(img, x, y, c.map(Math.round));
  }
  return img;
}

/** The lens's light, additive: a bright iris ring with segment gaps, a hot pupil, a soft halo
 *  inside the glass and a specular glint at the upper left. Black is no light. */
function lensGlow() {
  const n = 64, img = canvas(n);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const dx = x + 0.5 - n / 2, dy = y + 0.5 - n / 2;
    const d = Math.hypot(dx, dy) / (n / 2);
    const ang = (Math.atan2(dy, dx) / Math.PI + 1) * 180;
    let k = 0;
    if (d < 0.8) k = 0.18 * (1 - d / 0.8); // halo in the glass
    if (d > 0.5 && d < 0.62 && ang % 45 < 38) k = 1; // iris ring, eight segments
    if (d < 0.2) k = Math.max(k, 1 - d / 0.4); // pupil
    let c = CYAN.map((v) => v * k);
    const g = Math.hypot(dx / (n / 2) + 0.32, dy / (n / 2) + 0.32); // the glint
    if (g < 0.12) c = c.map((v) => v + 255 * (1 - g / 0.12));
    put(img, x, y, c.map((v) => Math.min(255, Math.round(v))));
  }
  return img;
}

/** The holographic ring on the ground: an outer band with tick marks and gaps, an inner dashed
 *  ring, a faint fill. Additive, so black is empty. 128 px across = the ring's diameter. */
function ring() {
  const n = 128, img = canvas(n);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const dx = x + 0.5 - n / 2, dy = y + 0.5 - n / 2;
    const d = Math.hypot(dx, dy) / (n / 2); // 0 centre … 1 edge
    const ang = (Math.atan2(dy, dx) / Math.PI + 1) * 180; // 0…360
    let k = 0;
    if (d > 0.9 && d < 0.97) k = (ang % 60) < 52 ? 1 : 0; // outer band, six gaps
    if (d > 0.82 && d < 0.88 && (ang % 10) < 2.5) k = 0.9; // ticks
    if (d > 0.6 && d < 0.64 && (ang % 24) < 14) k = 0.75; // inner dashes
    if (d < 0.97) k = Math.max(k, 0.08 * (1 - d)); // faint fill
    if (d > 0.97 && d < 1) k = Math.max(k, 0.25); // soft rim
    put(img, x, y, CYAN.map((v) => Math.round(v * k)));
  }
  return img;
}

// ---------------------------------------------------------------------------------------------

/**
 * Dress `model`. `parts` are the bind-pose triangles per source material, in WC3 space:
 * `{ name, pos: [[x,y,z]…], nrm, bone: [b…], idx: [i…] }`.
 * `bones` is the number of joint bones already numbered 0…bones-1; the look adds its own after them
 * and returns them (`extraBones`) for convert.mjs to push with their pivots.
 */
export function dress({ model, parts, mdlx, Vector3Animation, Vector4Animation, FloatAnimation, extentOf, pivots, boneNamed, bones }) {
  const { Texture, Material, Layer, Geoset, Bone } = mdlx;
  const images = { panel: panel(), circuit: circuit(), helm: helm(), crest: crest(), trim: trim(), dark: dark(), glow: glow(), ring: ring(), lens: lens(), lensGlow: lensGlow() };

  // Textures: ours, then the team colour (replaceable 1).
  const texId = {};
  for (const [k, path] of Object.entries(TEXTURES)) {
    const t = new Texture();
    t.path = path;
    t.replaceableId = 0;
    t.wrapMode = 0; // repeat
    texId[k] = model.textures.length;
    model.textures.push(t);
  }
  const team = new Texture();
  team.path = "";
  team.replaceableId = 1;
  texId.team = model.textures.length;
  model.textures.push(team);

  // Global sequences: [0] pulse 2 s, [1] outer ring 9 s, [2] inner ring 6 s.
  model.globalSequences = [2000, 9000, 6000];
  const pulse = () => {
    const a = new FloatAnimation();
    a.name = "KMTA";
    a.interpolationType = 1;
    a.globalSequenceId = 0;
    a.frames = [0, 1000, 2000];
    a.values = [new Float32Array([1]), new Float32Array([0.55]), new Float32Array([1])];
    a.inTans = [];
    a.outTans = [];
    return a;
  };
  const layer = (tex, filter, flags = 0, animated = false) => {
    const l = new Layer();
    l.textureId = texId[tex];
    l.filterMode = filter; // 0 None, 2 Blend, 3 Additive
    l.flags = flags; // 1 Unshaded, 16 TwoSided, 32 Unfogged
    l.alpha = 1;
    if (animated) l.animations.push(pulse());
    return l;
  };
  const material = (...layers) => {
    const m = new Material();
    m.layers.push(...layers);
    model.materials.push(m);
    return model.materials.length - 1;
  };
  const MAT = {
    panel: material(layer("panel", 0), layer("circuit", 3, 1, true)),
    helm: material(layer("helm", 0), layer("crest", 3, 1, true)),
    trim: material(layer("team", 0), layer("trim", 2)),
    dark: material(layer("dark", 0)),
    eye: material(layer("lens", 0, 1), layer("lensGlow", 3, 1, true)),
    glow: material(layer("glow", 3, 1 | 16, true)),
    // No depth test: the ring lies on the ground and the terrain's depth hid half of it (the half
    // where the ground rises past z 5). Additive, so the legs show through it anyway.
    ring: material(layer("ring", 3, 1 | 16 | 32 | 64 | 128)),
  };

  // Box-mapped, unwelded geometry.
  const geosets = new Map(); // material id → { pos, nrm, bone, uv, idx }
  const into = (mat) => geosets.get(mat) ?? geosets.set(mat, { pos: [], nrm: [], bone: [], uv: [], idx: [] }).get(mat);
  const sub = (a, b) => a.map((x, i) => x - b[i]);
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const boxUv = (p, n, scale) => {
    const ax = n.map(Math.abs);
    if (ax[2] >= ax[0] && ax[2] >= ax[1]) return [p[0] / scale, p[1] / scale];
    if (ax[0] >= ax[1]) return [p[1] / scale, -p[2] / scale];
    return [p[0] / scale, -p[2] / scale];
  };
  const head = pivots[boneNamed("Head")];
  const headBone = boneNamed("Head");
  // The crown: every "Main" triangle on the head bone, projected from above over the head's span.
  const crown = { lo: [Infinity, Infinity], hi: [-Infinity, -Infinity] };
  for (const part of parts) if (part.name === "Main")
    for (let v = 0; v < part.pos.length; v++) if (part.bone[v] === headBone)
      for (const k of [0, 1]) { crown.lo[k] = Math.min(crown.lo[k], part.pos[v][k]); crown.hi[k] = Math.max(crown.hi[k], part.pos[v][k]); }
  const span = Math.max(crown.hi[0] - crown.lo[0], crown.hi[1] - crown.lo[1]);
  const crownUv = (p) => [(p[0] - (crown.lo[0] + crown.hi[0]) / 2) / span + 0.5, (p[1] - (crown.lo[1] + crown.hi[1]) / 2) / span + 0.5];
  // The eyes: each one its own lens, projected from the front (y, z) over that eye's bounds.
  const isEye = (part, P) => part.name !== "Main" && part.name !== "Grey" && (P[0][2] + P[1][2] + P[2][2]) / 3 < head[2] + 21.3;
  const eyeBox = { [-1]: { lo: [Infinity, Infinity], hi: [-Infinity, -Infinity] }, [1]: { lo: [Infinity, Infinity], hi: [-Infinity, -Infinity] } };
  const side = (P) => (P[0][1] + P[1][1] + P[2][1] >= 0 ? 1 : -1);
  for (const part of parts) for (let t = 0; t < part.idx.length; t += 3) {
    const P = [0, 1, 2].map((k) => part.pos[part.idx[t + k]]);
    if (!isEye(part, P)) continue;
    const b = eyeBox[side(P)];
    for (const p of P) for (const k of [0, 1]) { b.lo[k] = Math.min(b.lo[k], p[k + 1]); b.hi[k] = Math.max(b.hi[k], p[k + 1]); }
  }
  const eyeUv = (p, s) => {
    const b = eyeBox[s], r = Math.max(b.hi[0] - b.lo[0], b.hi[1] - b.lo[1]);
    return [(p[1] - (b.lo[0] + b.hi[0]) / 2) / r + 0.5, -(p[2] - (b.lo[1] + b.hi[1]) / 2) / r + 0.5];
  };
  for (const part of parts) {
    for (let t = 0; t < part.idx.length; t += 3) {
      const [a, b, c] = [part.idx[t], part.idx[t + 1], part.idx[t + 2]];
      const P = [part.pos[a], part.pos[b], part.pos[c]];
      const fn = cross(sub(P[1], P[0]), sub(P[2], P[0]));
      const zMid = (P[0][2] + P[1][2] + P[2][2]) / 3;
      let mat, scale = PANEL_UNITS;
      const onHead = [a, b, c].every((v) => part.bone[v] === headBone);
      if (part.name === "Main") mat = onHead ? MAT.helm : MAT.panel;
      else if (part.name === "Grey") { mat = MAT.trim; scale = 16; }
      else mat = zMid < head[2] + 21.3 ? MAT.eye : MAT.dark; // eyes below (z 89–104), brows above
      if (mat === MAT.dark) scale = 12;
      const g = into(mat);
      for (const v of [a, b, c]) {
        g.idx.push(g.pos.length);
        g.pos.push(part.pos[v]);
        g.nrm.push(part.nrm[v]);
        g.bone.push(part.bone[v]);
        g.uv.push(mat === MAT.helm ? crownUv(part.pos[v]) : mat === MAT.eye ? eyeUv(part.pos[v], side(P)) : boxUv(part.pos[v], fn, scale));
      }
    }
  }

  // The chest core: a hexagon just proud of the chest, facing forward, on the body bone.
  {
    const body = boneNamed("Body");
    const g = into(MAT.glow);
    const cx = 14.6, cy = 0, cz = 62, R = 5.5; // the chest's front is at x ≈ 13.8 there
    const base = g.pos.length;
    g.pos.push([cx, cy, cz]); g.nrm.push([1, 0, 0]); g.bone.push(body); g.uv.push([0.5, 0.5]);
    for (let k = 0; k < 6; k++) {
      const a = (k / 6) * Math.PI * 2;
      g.pos.push([cx, cy + Math.cos(a) * R, cz + Math.sin(a) * R]);
      g.nrm.push([1, 0, 0]);
      g.bone.push(body);
      g.uv.push([0.5 + Math.cos(a) * 0.5, 0.5 + Math.sin(a) * 0.5]);
    }
    for (let k = 0; k < 6; k++) g.idx.push(base, base + 1 + k, base + 1 + ((k + 1) % 6));
  }

  // The rings: their own bones at the origin, spun on global sequences, not following the body.
  const extraBones = [];
  const spinBone = (name, seq, dir) => {
    const bone = new Bone();
    bone.name = name;
    bone.objectId = bones + extraBones.length;
    bone.parentId = -1;
    bone.geosetId = -1;
    bone.geosetAnimationId = -1;
    const a = new Vector4Animation();
    a.name = "KGRT";
    a.interpolationType = 1;
    a.globalSequenceId = seq;
    const len = model.globalSequences[seq];
    a.frames = [0, 1, 2, 3, 4].map((k) => Math.round((k / 4) * len));
    a.values = [0, 1, 2, 3, 4].map((k) => {
      const h = (dir * k * Math.PI) / 4; // half-angle of k × 90°
      return new Float32Array([0, 0, Math.sin(h), Math.cos(h)]);
    });
    a.inTans = [];
    a.outTans = [];
    bone.animations.push(a);
    extraBones.push({ bone, pivot: [0, 0, 0] });
    return bone.objectId;
  };
  const quad = (bone, r, z) => {
    const g = into(MAT.ring);
    const base = g.pos.length;
    for (const [x, y, u, v] of [[-r, -r, 0, 1], [r, -r, 1, 1], [r, r, 1, 0], [-r, r, 0, 0]]) {
      g.pos.push([x, y, z]); g.nrm.push([0, 0, 1]); g.bone.push(bone); g.uv.push([u, v]);
    }
    g.idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  };
  quad(spinBone("Holo Ring Outer", 1, 1), 58, 5);
  quad(spinBone("Holo Ring Inner", 2, -1), 40, 6);

  // Geosets out, in a fixed order: opaque first, then the additive ones.
  for (const mat of [MAT.panel, MAT.helm, MAT.trim, MAT.dark, MAT.eye, MAT.glow, MAT.ring]) {
    const g = geosets.get(mat);
    if (!g) continue;
    const geo = new Geoset();
    geo.vertices = new Float32Array(g.pos.flat());
    geo.normals = new Float32Array(g.nrm.flat());
    geo.faceTypeGroups = new Uint32Array([4]);
    geo.faceGroups = new Uint32Array([g.idx.length]);
    geo.faces = new Uint16Array(g.idx);
    const used = [...new Set(g.bone)];
    const groupOf = new Map(used.map((b, i) => [b, i]));
    geo.vertexGroups = new Uint8Array(g.bone.map((b) => groupOf.get(b)));
    geo.matrixGroups = new Uint32Array(used.map(() => 1));
    geo.matrixIndices = new Uint32Array(used);
    geo.materialId = mat;
    geo.extent = extentOf(mat === MAT.ring ? 60 : 0);
    geo.sequenceExtents = model.sequences.map(() => extentOf(60));
    geo.uvSets = [new Float32Array(g.uv.flat())];
    model.geosets.push(geo);
  }

  return { images, extraBones };
}
