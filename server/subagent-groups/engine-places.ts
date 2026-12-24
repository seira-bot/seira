import { WORKING_FOLDER_DIRS, WORKING_FOLDER_FILES } from "../lending-memory.ts";

const HTTP_ONLY: readonly string[] = [];

/** Where the engine of each built-in driver looks in a project for programs to start and for instructions to follow, from
 * its documentation or source (December 2026). A folder counts whole. An instruction file such as AGENTS.md is a part of
 * a project like any other, so none is named here. */
export const ENGINE_PLACES: Readonly<Record<string, readonly string[]>> = {
  claudeAgent: [...WORKING_FOLDER_FILES, ...WORKING_FOLDER_DIRS].map((path) => path.split("/")[0]!),
  codex: [".codex", ".agents"],
  antigravityAgent: [".agents", ".agent"],
  clineAgent: [".cline", ".clinerules"],
  commandCodeAgent: [".commandcode", ".mcp.json", ".agents"],
  copilotAgent: [".mcp.json", ".github", ".copilot"],
  cursorAgent: [".cursor"],
  deepseekAgent: [".dsh", ".agents"],
  devinAgent: [".devin", ".claude", ".windsurf", ".codex", ".kiro", ".github", "opencode.json", ".zed/settings.json"],
  droidAgent: [".factory"],
  geminiAgent: [".gemini", ".agents"],
  grokAgent: [".grok"],
  hermesAgent: [".hermes", ".agents", ".cursor"],
  kimiAgent: [".kimi-code", ".mcp.json", ".agents"],
  kiroAgent: [".kiro"],
  mistralVibeAgent: [".vibe", ".agents"],
  // Known from other people's guides only.
  museCode: [".muse", ".agents"],
  ompAgent: [".omp", ".claude", ".codex", ".opencode", ".agents", ".agent", ".mcp.json", "mcp.json"],
  opencodeGo: ["opencode.json", "opencode.jsonc", ".opencode"],
  piAgent: [".pi", ".agents"],
  qwenAgent: [".qwen", ".mcp.json"],
  // A program that a person adds, so nobody here knows its places.
  customAcp: [],
  grok: HTTP_ONLY, "openai-compat": HTTP_ONLY, minimax: HTTP_ONLY, mistral: HTTP_ONLY, cerebras: HTTP_ONLY, groq: HTTP_ONLY, greenference: HTTP_ONLY, modelgo: HTTP_ONLY, meta: HTTP_ONLY,
};
