# The Agent's body

`RobotExpressive.glb` is a CC0 robot. It is turned into the Agent's Warcraft III model:

    node tools/agent-model/convert.mjs      → src/agent/art.ts (GENERATED, do not edit)

`convert.mjs` does geometry, skeleton and animation; `look.mjs` does the textures and the extra glowing parts.

- **Source:** RobotExpressive by Tomás Laulhé ([Quaternius](https://quaternius.com)), modifications by Don McCurdy, CC0 1.0. This is the copy shipped in three.js at `examples/models/gltf/RobotExpressive/` (sha256 `047f5e5f…f319`). It contains no Blizzard data.
- **What it writes:**
  - `Units\OpenWar3\Agent\Agent.mdx`: MDX 800 with 43 bones and 10 sequences (Stand, Stand - 2/3, Walk, Attack, Spell, Stand Victory, Death, Portrait, Portrait Talk), a portrait camera, attachment points and a collision box.
  - Textures drawn by code in `look.mjs` (the source has no UVs, only three flat colours): gunmetal plates with additive cyan circuit traces on the shell, a darker crown with a glowing crest on the head (the part the RTS camera sees most), team-colour trim on the joints, glowing pulsing eyes, a hex core on the chest and two counter-rotating holo rings at the feet. Every triangle is unwelded and box-mapped so the plates keep a fixed size in game units.
  - `BTNOW3Agent.blp` / `DISBTNOW3Agent.blp`: made from `BTNAgent.png`, a crop of this model's bust as the game draws it.
- **Served by** `src/vfs/agentArt.ts`, only when the agent is switched on.
- **Worn by** the stand-in unit type, through `src/agent/look.ts`.
- **Check:** the converter rebuilds the skeleton the way mdx-m3-viewer does and compares it with glTF's own pose inside every clip. It fails past 0.5 game units; the last run was 0.0003 off.
- **Lost in conversion:** MDX 800 has no vertex weights, so each vertex of the two skinned hands follows its heaviest joint. MDX also has no morph targets, so the face keeps its rest expression.
