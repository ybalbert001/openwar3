import type { UnitDef } from "../data/units";

// How the Agent looks: our own model (a CC0 robot, tools/agent-model/convert.mjs → src/agent/art.ts,
// served by src/vfs/agentArt.ts) on its stand-in type's numbers. The paths are the ones the
// converter writes; kept here so this module does not pull the model's bytes in.

export const AGENT_NAME = "Agent";

export const AGENT_LOOK: Partial<UnitDef> = {
  name: AGENT_NAME,
  model: "Units\\OpenWar3\\Agent\\Agent.mdx",
  modelScale: 1,
  icon: "ReplaceableTextures\\CommandButtons\\BTNOW3Agent.blp",
  // A robot has no Warlock's voice; no sound set is no click sounds and no voice in the bust.
  soundSet: "",
};
