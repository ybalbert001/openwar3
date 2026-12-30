// The Agent's body: a CC0 glTF robot → a Warcraft III MDX (version 800) + its BLP texture.
//
//   node tools/agent-model/convert.mjs        RobotExpressive.glb → src/agent/art.ts
//
// Source: RobotExpressive.glb by Tomás Laulhé (Quaternius), modifications by Don McCurdy, CC0 1.0,
// as shipped in three.js (examples/models/gltf/RobotExpressive). Nothing of Blizzard's is in it.
//
// How the conversion works:
//   • Everything is put in MODEL space at the bind pose first: each glTF node's world matrix is
//     composed down the hierarchy, and each vertex is moved by its mesh node's world matrix (rigid
//     parts) or by its skin's bind (the two hands).
//   • One MDX bone per glTF joint, parented to its nearest joint ancestor. A rigid part rides the
//     joint above its mesh node; a skinned vertex rides its HEAVIEST joint — MDX 800 has no weights.
//   • A bone's animation is SAMPLED (30 fps) as the matrix MDX wants, L(t) = Mparent(t)⁻¹ · M(t)
//     with M(t) = W(t) · Wbind⁻¹, and decomposed around the bone's pivot (its bind position):
//     L(x) = R·(x − P) + P + T. That is exact for joints that do not animate scale (this rig's don't).
//   • glTF is Y-up, +Z forward, metres-ish; WC3 is Z-up, +X forward. (x, y, z)gl → (z, x, y)wc3 is a
//     cyclic permutation, so handedness is kept. Uniform scale to HEIGHT game units.
//   • No textures in the source, only three flat colours. They become cells of one small palette
//     texture; the "Main" (orange) parts wear the TEAM COLOUR (replaceable texture 1 under a
//     transparent cell), so the robot is the owner's colour like every WC3 unit's trim.
//   • glTF morph targets (the face) have no MDX counterpart and are dropped: the rest face stays.

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { inflateSync } from "node:zlib";
import { createRequire } from "node:module";
import { commonjsBuild } from "../commonjs-build.cjs";
import { dress, TEXTURES } from "./look.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SRC = join(REPO, "tools", "agent-model", "RobotExpressive.glb");
const OUT = join(REPO, "src", "agent", "art.ts");
const require = createRequire(import.meta.url);

export const MODEL_PATH = "Units\\OpenWar3\\Agent\\Agent.mdx";
// The command-card icon: tools/agent-model/BTNAgent.png, a 64×64 crop of this model's own bust as the
// game draws it (so ours too); the DIS twin is it desaturated and darkened.
export const ICON_PATH = "ReplaceableTextures\\CommandButtons\\BTNOW3Agent.blp";
export const DISICON_PATH = "ReplaceableTextures\\CommandButtonsDisabled\\DISBTNOW3Agent.blp";
const ICON_PNG = join(REPO, "tools", "agent-model", "BTNAgent.png");
const HEIGHT = 125; // game units, crown of the head; a Grunt stands ~120
const FPS = 30;

// ---------------------------------------------------------------------------------------------
// tiny mat4 (column-major, as glTF) + quaternions

const I = () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
function mul(a, b) {
  const o = new Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    let s = 0;
    for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
    o[c * 4 + r] = s;
  }
  return o;
}
function inv(m) {
  const [a00, a01, a02, a03, a10, a11, a12, a13, a20, a21, a22, a23, a30, a31, a32, a33] = m;
  const b00 = a00 * a11 - a01 * a10, b01 = a00 * a12 - a02 * a10, b02 = a00 * a13 - a03 * a10;
  const b03 = a01 * a12 - a02 * a11, b04 = a01 * a13 - a03 * a11, b05 = a02 * a13 - a03 * a12;
  const b06 = a20 * a31 - a21 * a30, b07 = a20 * a32 - a22 * a30, b08 = a20 * a33 - a23 * a30;
  const b09 = a21 * a32 - a22 * a31, b10 = a21 * a33 - a23 * a31, b11 = a22 * a33 - a23 * a32;
  const det = 1 / (b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06);
  return [
    (a11 * b11 - a12 * b10 + a13 * b09) * det, (a02 * b10 - a01 * b11 - a03 * b09) * det,
    (a31 * b05 - a32 * b04 + a33 * b03) * det, (a22 * b04 - a21 * b05 - a23 * b03) * det,
    (a12 * b08 - a10 * b11 - a13 * b07) * det, (a00 * b11 - a02 * b08 + a03 * b07) * det,
    (a32 * b02 - a30 * b05 - a33 * b01) * det, (a20 * b05 - a22 * b02 + a23 * b01) * det,
    (a10 * b10 - a11 * b08 + a13 * b06) * det, (a01 * b08 - a00 * b10 - a03 * b06) * det,
    (a30 * b04 - a31 * b02 + a33 * b00) * det, (a21 * b02 - a20 * b04 - a23 * b00) * det,
    (a11 * b07 - a10 * b09 - a12 * b06) * det, (a00 * b09 - a01 * b07 + a02 * b06) * det,
    (a31 * b01 - a30 * b03 - a32 * b00) * det, (a20 * b03 - a21 * b01 + a22 * b00) * det,
  ];
}
function trs(t = [0, 0, 0], q = [0, 0, 0, 1], s = [1, 1, 1]) {
  const [x, y, z, w] = q;
  const xx = x * x, yy = y * y, zz = z * z, xy = x * y, xz = x * z, yz = y * z, wx = w * x, wy = w * y, wz = w * z;
  return [
    (1 - 2 * (yy + zz)) * s[0], 2 * (xy + wz) * s[0], 2 * (xz - wy) * s[0], 0,
    2 * (xy - wz) * s[1], (1 - 2 * (xx + zz)) * s[1], 2 * (yz + wx) * s[1], 0,
    2 * (xz + wy) * s[2], 2 * (yz - wx) * s[2], (1 - 2 * (xx + yy)) * s[2], 0,
    t[0], t[1], t[2], 1,
  ];
}
const apply = (m, v) => [
  m[0] * v[0] + m[4] * v[1] + m[8] * v[2] + m[12],
  m[1] * v[0] + m[5] * v[1] + m[9] * v[2] + m[13],
  m[2] * v[0] + m[6] * v[1] + m[10] * v[2] + m[14],
];
const applyDir = (m, v) => [
  m[0] * v[0] + m[4] * v[1] + m[8] * v[2],
  m[1] * v[0] + m[5] * v[1] + m[9] * v[2],
  m[2] * v[0] + m[6] * v[1] + m[10] * v[2],
];
const norm = (v) => {
  const l = Math.hypot(...v) || 1;
  return v.map((x) => x / l);
};
function slerp(a, b, t) {
  let [ax, ay, az, aw] = a;
  let [bx, by, bz, bw] = b;
  let cos = ax * bx + ay * by + az * bz + aw * bw;
  if (cos < 0) { cos = -cos; bx = -bx; by = -by; bz = -bz; bw = -bw; }
  let k0 = 1 - t, k1 = t;
  if (cos < 0.9995) {
    const o = Math.acos(cos), so = Math.sin(o);
    k0 = Math.sin((1 - t) * o) / so;
    k1 = Math.sin(t * o) / so;
  }
  return norm([ax * k0 + bx * k1, ay * k0 + by * k1, az * k0 + bz * k1, aw * k0 + bw * k1]);
}
/** Rotation matrix (upper 3×3 of `m`, scale divided out) → quaternion [x, y, z, w]. */
function quatOf(m) {
  const sx = Math.hypot(m[0], m[1], m[2]), sy = Math.hypot(m[4], m[5], m[6]), sz = Math.hypot(m[8], m[9], m[10]);
  const r00 = m[0] / sx, r10 = m[1] / sx, r20 = m[2] / sx;
  const r01 = m[4] / sy, r11 = m[5] / sy, r21 = m[6] / sy;
  const r02 = m[8] / sz, r12 = m[9] / sz, r22 = m[10] / sz;
  const tr = r00 + r11 + r22;
  let q;
  if (tr > 0) {
    const s = Math.sqrt(tr + 1) * 2;
    q = [(r21 - r12) / s, (r02 - r20) / s, (r10 - r01) / s, 0.25 * s];
  } else if (r00 > r11 && r00 > r22) {
    const s = Math.sqrt(1 + r00 - r11 - r22) * 2;
    q = [0.25 * s, (r01 + r10) / s, (r02 + r20) / s, (r21 - r12) / s];
  } else if (r11 > r22) {
    const s = Math.sqrt(1 + r11 - r00 - r22) * 2;
    q = [(r01 + r10) / s, 0.25 * s, (r12 + r21) / s, (r02 - r20) / s];
  } else {
    const s = Math.sqrt(1 + r22 - r00 - r11) * 2;
    q = [(r02 + r20) / s, (r12 + r21) / s, 0.25 * s, (r10 - r01) / s];
  }
  return { q: norm(q), s: [sx, sy, sz] };
}

// ---------------------------------------------------------------------------------------------
// GLB

const glb = readFileSync(SRC);
const jsonLen = glb.readUInt32LE(12);
const gltf = JSON.parse(glb.subarray(20, 20 + jsonLen).toString("utf8"));
const binStart = 20 + jsonLen + 8;
const COMPONENTS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
const ARRAYS = { 5120: Int8Array, 5121: Uint8Array, 5122: Int16Array, 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array };
function accessor(i) {
  const a = gltf.accessors[i];
  const view = gltf.bufferViews[a.bufferView];
  const Arr = ARRAYS[a.componentType];
  const n = COMPONENTS[a.type];
  const stride = view.byteStride ?? n * Arr.BYTES_PER_ELEMENT;
  const base = binStart + (view.byteOffset ?? 0) + (a.byteOffset ?? 0);
  const out = [];
  for (let k = 0; k < a.count; k++) {
    const at = base + k * stride;
    const el = new Arr(glb.buffer.slice(glb.byteOffset + at, glb.byteOffset + at + n * Arr.BYTES_PER_ELEMENT));
    out.push(Array.from(el));
  }
  return out;
}

const nodes = gltf.nodes;
const parent = new Array(nodes.length).fill(-1);
nodes.forEach((n, i) => (n.children ?? []).forEach((c) => (parent[c] = i)));
const localRest = nodes.map((n) => (n.matrix ? n.matrix.slice() : trs(n.translation, n.rotation, n.scale)));

/** World matrices with `local` per node (rest, or a pose). */
function worlds(local) {
  const w = new Array(nodes.length);
  const get = (i) => w[i] ?? (w[i] = parent[i] < 0 ? local[i] : mul(get(parent[i]), local[i]));
  nodes.forEach((_, i) => get(i));
  return w;
}
const restW = worlds(localRest);

// Bones: every joint of every skin (the two skins share one rig).
const jointNodes = [...new Set(gltf.skins.flatMap((s) => s.joints))];
const boneOf = new Map(jointNodes.map((n, b) => [n, b]));
const nearestJoint = (i) => {
  for (let p = i; p >= 0; p = parent[p]) if (boneOf.has(p)) return boneOf.get(p);
  return -1;
};
const boneParent = jointNodes.map((n) => nearestJoint(parent[n]));

// Coordinate change: (x, y, z)gl → (z, x, y)wc3, then a uniform scale.
const perm = (v) => [v[2], v[0], v[1]];

// ---------------------------------------------------------------------------------------------
// Geometry (bind pose, glTF world space for now)

const MATS = gltf.materials.map((m) => m.name); // Grey, Main, Black
const byMat = MATS.map(() => ({ pos: [], nrm: [], bone: [], idx: [] }));
nodes.forEach((n, ni) => {
  if (n.mesh === undefined) return;
  const mesh = gltf.meshes[n.mesh];
  const skin = n.skin !== undefined ? gltf.skins[n.skin] : null;
  const ibm = skin ? accessor(skin.inverseBindMatrices) : null;
  const rigidBone = nearestJoint(ni);
  for (const prim of mesh.primitives) {
    const g = byMat[prim.material];
    const P = accessor(prim.attributes.POSITION), N = accessor(prim.attributes.NORMAL);
    const J = skin ? accessor(prim.attributes.JOINTS_0) : null, Wt = skin ? accessor(prim.attributes.WEIGHTS_0) : null;
    const first = g.pos.length;
    for (let k = 0; k < P.length; k++) {
      let m = restW[ni];
      let bone = rigidBone;
      if (skin) {
        let best = 0;
        for (let c = 1; c < 4; c++) if (Wt[k][c] > Wt[k][best]) best = c;
        const jn = skin.joints[J[k][best]];
        bone = boneOf.get(jn);
        m = mul(restW[jn], ibm[J[k][best]]);
      }
      g.pos.push(apply(m, P[k]));
      g.nrm.push(norm(applyDir(m, N[k])));
      g.bone.push(bone);
    }
    for (const i of accessor(prim.indices)) g.idx.push(first + i[0]);
  }
});

// Scale: feet on z = 0, crown at HEIGHT.
let minUp = Infinity, maxUp = -Infinity;
for (const g of byMat) for (const p of g.pos) { minUp = Math.min(minUp, p[1]); maxUp = Math.max(maxUp, p[1]); }
const S = HEIGHT / (maxUp - minUp);
const toWc3 = (p) => perm(p).map((x) => x * S);

// ---------------------------------------------------------------------------------------------
// Animation sampling → per-bone L(t), in WC3 space

function sampleLocal(anim, t) {
  const local = localRest.map((m) => m);
  const parts = new Map();
  for (const ch of anim.channels) {
    if (ch.target.path === "weights") continue;
    const s = anim.samplers[ch.sampler];
    const times = accessor(s.input).map((x) => x[0]);
    const vals = accessor(s.output);
    let k = 0;
    while (k < times.length - 2 && times[k + 1] <= t) k++;
    const span = times[k + 1] - times[k] || 1;
    const u = Math.min(1, Math.max(0, (t - times[k]) / span));
    const a = vals[k], b = vals[Math.min(k + 1, vals.length - 1)];
    const v = ch.target.path === "rotation" ? slerp(a, b, u) : a.map((x, i) => x + (b[i] - x) * u);
    const node = ch.target.node;
    const n = nodes[node];
    const cur = parts.get(node) ?? { t: n.translation, r: n.rotation, s: n.scale };
    cur[ch.target.path[0]] = v;
    parts.set(node, cur);
  }
  for (const [node, p] of parts) local[node] = trs(p.t, p.r, p.s);
  return local;
}

const pivots = jointNodes.map((n) => toWc3(apply(restW[n], [0, 0, 0])));
const restInv = jointNodes.map((n) => inv(restW[n]));
// Change of basis as a matrix: C = scale · perm (column-major).
const C = [0, 0, S, 0, S, 0, 0, 0, 0, S, 0, 0, 0, 0, 0, 1];
const Ci = inv(C);

function boneLocals(anim, t) {
  const w = worlds(sampleLocal(anim, t));
  const M = jointNodes.map((n, b) => mul(C, mul(mul(w[n], restInv[b]), Ci)));
  return M.map((m, b) => {
    const L = boneParent[b] < 0 ? m : mul(inv(M[boneParent[b]]), m);
    const { q, s } = quatOf(L);
    const P = pivots[b];
    const lp = apply(L, P);
    return { q, s, t: [lp[0] - P[0], lp[1] - P[1], lp[2] - P[2]] };
  });
}

// WC3 sequence names ← the robot's clips. "Stand - 2" is a rarer idle the game rolls between Stands.
const SEQUENCES = [
  { name: "Stand", clip: "Idle", rarity: 0 },
  { name: "Stand - 2", clip: "Wave", rarity: 6 },
  { name: "Stand - 3", clip: "Yes", rarity: 8 },
  { name: "Walk", clip: "Walking", moveSpeed: 270 },
  { name: "Attack", clip: "Punch" },
  { name: "Spell", clip: "ThumbsUp" },
  { name: "Stand Victory", clip: "Dance" },
  { name: "Death", clip: "Death", nonLooping: true },
  { name: "Portrait", clip: "Idle" },
  { name: "Portrait Talk", clip: "Yes" },
];

// ---------------------------------------------------------------------------------------------
// Build the MDX

const mdlx = require(join(REPO, "node_modules", "mdx-m3-viewer", "dist", "cjs", "parsers", "mdlx")).default;
const { Model, Sequence, Texture, Material, Layer, Geoset, Bone, Attachment, CollisionShape, Camera, Extent } = {
  Model: mdlx.Model, Sequence: mdlx.Sequence, Texture: mdlx.Texture, Material: mdlx.Material, Layer: mdlx.Layer,
  Geoset: mdlx.Geoset, Bone: mdlx.Bone, Attachment: mdlx.Attachment, CollisionShape: mdlx.CollisionShape,
  Camera: mdlx.Camera,
  Extent: require(join(REPO, "node_modules", "mdx-m3-viewer", "dist", "cjs", "parsers", "mdlx", "extent")).default,
};
const { Vector3Animation, Vector4Animation, FloatAnimation } = require(join(REPO, "node_modules", "mdx-m3-viewer", "dist", "cjs", "parsers", "mdlx", "animations"));

const model = new Model();
model.version = 800;
model.name = "Agent";
model.blendTime = 150;

// Extent of the bind pose; sequences get a padded one (the clips swing arms and dance).
const all = byMat.flatMap((g) => g.pos.map(toWc3));
const lo = [0, 1, 2].map((i) => Math.min(...all.map((p) => p[i])));
const hi = [0, 1, 2].map((i) => Math.max(...all.map((p) => p[i])));
const extentOf = (pad) => {
  const e = new Extent();
  e.min = new Float32Array(lo.map((x, i) => x - pad * (i === 2 ? 0 : 1)));
  e.max = new Float32Array(hi.map((x) => x + pad));
  e.boundsRadius = Math.hypot(...hi.map((x, i) => Math.max(Math.abs(x), Math.abs(lo[i])) + pad));
  return e;
};
model.extent = extentOf(0);

let cursor = 0;
const seqTimes = [];
for (const s of SEQUENCES) {
  const anim = gltf.animations.find((a) => a.name === s.clip);
  const dur = Math.max(...anim.samplers.map((sm) => gltf.accessors[sm.input].max[0]));
  const seq = new Sequence();
  seq.name = s.name;
  const start = cursor + 333;
  const end = start + Math.round(dur * 1000);
  seq.interval = new Uint32Array([start, end]);
  seq.moveSpeed = s.moveSpeed ?? 0;
  seq.nonLooping = s.nonLooping ? 1 : 0;
  seq.rarity = s.rarity ?? 0;
  seq.extent = extentOf(40);
  model.sequences.push(seq);
  seqTimes.push({ anim, dur, start });
  cursor = end;
}

// Textures, UVs, materials and geosets, plus the parts the source lacks (tools/agent-model/look.mjs).
const parts = MATS.map((name, m) => ({
  name,
  pos: byMat[m].pos.map(toWc3),
  nrm: byMat[m].nrm.map((n) => norm(perm(n))),
  bone: byMat[m].bone,
  idx: byMat[m].idx,
}));
const boneNamed = (name) => jointNodes.findIndex((n) => nodes[n].name === name);
const { images, extraBones } = dress({
  model, parts, mdlx, Vector3Animation, Vector4Animation, FloatAnimation, extentOf, pivots, boneNamed, bones: jointNodes.length,
});

// Bones with their sampled tracks.
const frames = jointNodes.map(() => ({ t: [], r: [], s: [] }));
for (const { anim, dur, start } of seqTimes) {
  const n = Math.max(1, Math.round(dur * FPS));
  for (let k = 0; k <= n; k++) {
    const t = (dur * k) / n;
    const ms = start + Math.round(t * 1000);
    boneLocals(anim, t).forEach((l, b) => {
      frames[b].t.push([ms, l.t]);
      frames[b].r.push([ms, l.q]);
      frames[b].s.push([ms, l.s]);
    });
  }
}
const nearly = (a, b, e) => a.every((x, i) => Math.abs(x - b[i]) < e);
function track(Kind, tag, keys, rest, eps) {
  if (keys.every(([, v]) => nearly(v, rest, eps))) return null;
  // Drop a key that its two neighbours already describe (same value on both sides).
  const kept = keys.filter((k, i) => i === 0 || i === keys.length - 1 || !(nearly(k[1], keys[i - 1][1], eps) && nearly(k[1], keys[i + 1][1], eps)));
  const a = new Kind();
  a.name = tag;
  a.interpolationType = 1; // Linear
  a.globalSequenceId = -1;
  a.frames = kept.map(([f]) => f);
  a.values = kept.map(([, v]) => new Float32Array(v));
  a.inTans = [];
  a.outTans = [];
  return a;
}
jointNodes.forEach((n, b) => {
  const bone = new Bone();
  bone.name = nodes[n].name;
  bone.objectId = b;
  bone.parentId = boneParent[b];
  bone.geosetId = -1;
  bone.geosetAnimationId = -1;
  for (const a of [
    track(Vector3Animation, "KGTR", frames[b].t, [0, 0, 0], 0.01),
    track(Vector4Animation, "KGRT", frames[b].r.map(([f, q]) => [f, q[3] < 0 ? q.map((x) => -x) : q]), [0, 0, 0, 1], 1e-4),
    track(Vector3Animation, "KGSC", frames[b].s, [1, 1, 1], 1e-3),
  ]) if (a) bone.animations.push(a);
  model.bones.push(bone);
  model.pivotPoints.push(new Float32Array(pivots[b]));
});
for (const { bone, pivot } of extraBones) {
  model.bones.push(bone);
  model.pivotPoints.push(new Float32Array(pivot));
}

// Attachment points the engine hangs effects and the selection's overhead on.
const head = pivots[boneNamed("Head")];
const ATTACH = [
  { name: "Origin Ref", parent: boneNamed("Bone"), at: [0, 0, 0] },
  { name: "Chest Ref", parent: boneNamed("Torso"), at: pivots[boneNamed("Torso")] },
  { name: "Head Ref", parent: boneNamed("Head"), at: [head[0], head[1], head[2] + 20] },
  { name: "Overhead Ref", parent: boneNamed("Head"), at: [head[0], head[1], HEIGHT + 15] },
  { name: "Hand Right Ref", parent: boneNamed("LowerArm.R"), at: pivots[boneNamed("LowerArm.R")] },
  { name: "Hand Left Ref", parent: boneNamed("LowerArm.L"), at: pivots[boneNamed("LowerArm.L")] },
];
let objectId = model.bones.length;
ATTACH.forEach((a, i) => {
  const at = new Attachment();
  at.name = a.name;
  at.objectId = objectId++;
  at.parentId = a.parent;
  at.attachmentId = i;
  at.path = "";
  model.attachments.push(at);
  model.pivotPoints.push(new Float32Array(a.at));
});

// What a click hits: one box around the body.
const box = new CollisionShape();
box.name = "Collision Box01";
box.objectId = objectId++;
box.parentId = -1;
box.type = 0;
box.vertices = [new Float32Array(lo), new Float32Array(hi)];
box.boundsRadius = 0;
model.collisionShapes.push(box);
model.pivotPoints.push(new Float32Array([0, 0, 0]));

// The bust's camera: in front of the face, looking at it.
const cam = new Camera();
cam.name = "Portrait";
// The head's pivot is its NECK; the face (the "Black" visor) sits ~20 above it, in front (+X).
// Aimed at the face as the Idle clip holds it (the whole body sways ~13 units to its right).
cam.position = new Float32Array([head[0] + 200, head[1] - 16, head[2] + 22]);
cam.targetPosition = new Float32Array([head[0] + 15, head[1] - 16, head[2] + 12]);
cam.fieldOfView = 0.6;
cam.nearClippingPlane = 8;
cam.farClippingPlane = 1000;
model.cameras.push(cam);

// Self-check: the skeleton as the VIEWER composes it (fromRotationTranslationScaleOrigin around each
// pivot, parent × local) must put every bone where glTF's own pose puts it, at a moment inside
// each clip. Fails the build past 0.5 game units.
{
  const { mat4 } = require(join(REPO, "node_modules", "gl-matrix"));
  let worst = 0;
  for (const { anim, dur } of seqTimes) {
    const t = dur * 0.37;
    const want = (() => {
      const w = worlds(sampleLocal(anim, t));
      return jointNodes.map((n, b) => mul(C, mul(mul(w[n], restInv[b]), Ci)));
    })();
    const got = [];
    boneLocals(anim, t).forEach((l, b) => {
      const L = mat4.create();
      mat4.fromRotationTranslationScaleOrigin(L, l.q, l.t, l.s, pivots[b]);
      got[b] = boneParent[b] < 0 ? L : mat4.multiply(mat4.create(), got[boneParent[b]], L);
    });
    jointNodes.forEach((_, b) => {
      for (const p of [pivots[b], [pivots[b][0] + 30, pivots[b][1] + 20, pivots[b][2] + 10]]) {
        const a = apply(want[b], p), g = apply(Array.from(got[b]), p);
        worst = Math.max(worst, Math.hypot(a[0] - g[0], a[1] - g[1], a[2] - g[2]));
      }
    });
  }
  if (worst > 0.5) throw new Error(`skeleton check: off by ${worst.toFixed(3)} game units`);
  console.log(`skeleton check: worst ${worst.toFixed(4)} game units`);
}

const mdx = model.saveMdx();

// Round-trip check: what we wrote parses back with the same counts.
const back = new Model();
back.loadMdx(mdx);
if (back.geosets.length !== model.geosets.length || back.bones.length !== model.bones.length || back.sequences.length !== model.sequences.length) {
  throw new Error("MDX round trip lost objects");
}

// ---------------------------------------------------------------------------------------------
// BLP (the game's own encoder, as tools/patch-art.mjs uses it)

const BUILD = join(REPO, ".sim-build");
if (!existsSync(join(BUILD, "src", "assets", "blpEncode.js"))) {
  execFileSync("npx", ["tsc", "-p", "tools/tsconfig.sim.json"], { cwd: REPO, stdio: "inherit" });
}
commonjsBuild(BUILD);
const { encodeBlp } = require(join(BUILD, "src", "assets", "blpEncode.js"));
const textureBlps = Object.entries(TEXTURES).map(([k, path]) => [path, Buffer.from(encodeBlp(images[k]))]);

/** An 8-bit RGBA, non-interlaced PNG (what ffmpeg writes with format=rgba) → its pixels. */
function decodeRgbaPng(bytes) {
  let at = 8, width = 0, height = 0;
  const idat = [];
  while (at < bytes.length) {
    const len = bytes.readUInt32BE(at);
    const kind = bytes.toString("latin1", at + 4, at + 8);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (kind === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      if (data[8] !== 8 || data[9] !== 6 || data[12] !== 0) throw new Error("icon must be 8-bit RGBA, non-interlaced");
    } else if (kind === "IDAT") idat.push(data);
    at += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const px = new Uint8Array(height * stride);
  const paeth = (a, b, c) => {
    const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const v = raw[y * (stride + 1) + 1 + x];
      const a = x >= 4 ? px[y * stride + x - 4] : 0;
      const b = y > 0 ? px[(y - 1) * stride + x] : 0;
      const c = x >= 4 && y > 0 ? px[(y - 1) * stride + x - 4] : 0;
      px[y * stride + x] = (v + [0, a, b, (a + b) >> 1, paeth(a, b, c)][filter]) & 255;
    }
  }
  return { width, height, data: px };
}
const icon = decodeRgbaPng(readFileSync(ICON_PNG));
const dis = { ...icon, data: new Uint8Array(icon.data) };
for (let i = 0; i < dis.data.length; i += 4) {
  const g = Math.round((dis.data[i] * 0.3 + dis.data[i + 1] * 0.59 + dis.data[i + 2] * 0.11) * 0.55);
  dis.data.set([g, g, g], i);
}
const iconBlp = Buffer.from(encodeBlp(icon));
const disBlp = Buffer.from(encodeBlp(dis));

const b64 = (bytes) => Buffer.from(bytes).toString("base64");
writeFileSync(OUT, `// GENERATED by tools/agent-model/convert.mjs — do not edit.
// The Agent's body: RobotExpressive by Tomás Laulhé (Quaternius), modified by Don McCurdy, CC0 1.0.

export const AGENT_MODEL_PATH = ${JSON.stringify(MODEL_PATH)};
export const AGENT_ICON_PATH = ${JSON.stringify(ICON_PATH)};

/** WC3 path → base64 bytes. */
export const AGENT_ART: Record<string, string> = {
  ${JSON.stringify(MODEL_PATH)}: ${JSON.stringify(b64(mdx))},
${textureBlps.map(([path, bytes]) => `  ${JSON.stringify(path)}: ${JSON.stringify(b64(bytes))},`).join("\n")}
  ${JSON.stringify(ICON_PATH)}: ${JSON.stringify(b64(iconBlp))},
  ${JSON.stringify(DISICON_PATH)}: ${JSON.stringify(b64(disBlp))},
};
`);
console.log(`agent model: ${model.geosets.length} geosets, ${all.length} vertices, ${model.bones.length} bones, ${model.sequences.length} sequences, mdx ${mdx.length} B, ${textureBlps.length} textures → ${OUT}`);
