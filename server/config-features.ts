import { z } from "zod";

import { skillReviewFields } from "./skill-review-settings.ts";

// Not strict: a stale client's unknown flag must be dropped, not fail the whole config.
export const featureConfigSchema = z.object({
  /** Bots may draft skills for your review. On unless false. */
  skillAuthoring: z.boolean().optional(),
  ...skillReviewFields,
  /** Show each tool run in the transcript. Off unless explicitly enabled. */
  showToolCalls: z.boolean().optional(),
  /** Built-in browser. On unless false; each bot also has its own switch. */
  browser: z.boolean().optional(),
  /** Computer sharing. Off unless true, set by hand: there is no Settings toggle. */
  sharedComputers: z.boolean().optional(),
  claudeUserMcp: z.boolean().optional(), // Claude bots also load this machine's Claude Code MCP servers. Off unless true: tools cost tokens.
  claudeUserSkills: z.boolean().optional(), // Claude bots also load the skills in ~/.claude/skills, in place. Off unless true.
  /** Retired: generated thread titles are always on. Still accepted so older config files load. */
  llmThreadTitles: z.boolean().optional(),
  /** A new bot's setup card offers answers its engine writes for it, when there is something to go on. On unless false. */
  smartSetupChoices: z.boolean().optional(),
  /** Recall matching passages from the bot's memory into each turn. On unless false. */
  autoRecall: z.boolean().optional(),
  /** One shared skills store that bots read by assignment. Off unless true. */
  skillsLibrary: z.boolean().optional(),
  shareLearnedSkills: z.enum(["off", "ask", "auto"]).optional(),
  /** Memory upkeep also reads a member bot's room turns. Off unless true. */
  roomMemoryCapture: z.boolean().optional(),
  /** Room jobs to several members run side by side, each in a thread of its own. On unless false. */
  parallelRoomJobs: z.boolean().optional(),
  acpPlanLines: z.boolean().optional(), // An ACP agent's plan as activity lines. Off unless true.
}).extend({ agentsToolBridge: z.boolean().optional(), savedSteps: z.boolean().optional(), newAutomations: z.boolean().optional(), usbPhoneTakeover: z.boolean().optional(), cloudComputerAutoReplace: z.boolean().optional(), phonePush: z.boolean().optional(), githubApp: z.boolean().optional(), googleApp: z.boolean().optional() }); // googleApp: the built-in Google connection, off unless true; githubApp: the native GitHub connection, on unless false (SEIRA_GITHUB_APP wins); cloudComputerAutoReplace: set a dead or silent cloud computer aside (kept seven days with its files) and give its bot a new one by itself, on unless false (SEIRA_CLOUD_COMPUTER_AUTO_REPLACE wins); agentsToolBridge: the find_tool / use_tool bridge, off unless true; savedSteps: repeat a computer task from its saved steps, on unless false; usbPhoneTakeover: watch and take over the bots' USB phone, off unless true; phonePush: wake a paired phone whose app is closed through the hosted push relay, off unless true (SEIRA_PHONE_PUSH wins)
/** Only a patch can clear an override. Null never becomes a stored feature value. */
export const featurePatchSchema = featureConfigSchema.extend({
  skillAuthoring: featureConfigSchema.shape.skillAuthoring.nullable(),
  skillReview: skillReviewFields.skillReview.nullable(),
  skillReviewSteps: skillReviewFields.skillReviewSteps.nullable(),
  skillReviewSuggest: skillReviewFields.skillReviewSuggest.nullable(),
  skillReviewCorrections: skillReviewFields.skillReviewCorrections.nullable(),
  skillReviewDailyLimit: skillReviewFields.skillReviewDailyLimit.nullable(),
  skillReviewScope: skillReviewFields.skillReviewScope.nullable(),
  shareLearnedSkills: featureConfigSchema.shape.shareLearnedSkills.nullable(),
  showToolCalls: featureConfigSchema.shape.showToolCalls.nullable(),
  browser: featureConfigSchema.shape.browser.nullable(),
  sharedComputers: featureConfigSchema.shape.sharedComputers.nullable(),
  savedSteps: featureConfigSchema.shape.savedSteps.nullable(),
});
