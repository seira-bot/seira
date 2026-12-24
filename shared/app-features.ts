import { GITHUB_APP_TOOL_NAMES } from "./github-app.ts";

/** One thing the app offers, in the words the person sees. A bot reads this catalog (app_settings action=features)
 * to answer where something is and what it does, so a page, tab, agent tool, slash command or release note with
 * no entry is a gap the drift test reports. */
export interface AppFeature {
  id: string;
  /** The product word the person sees. */
  name: string;
  /** Where the person finds it; never a menu path that does not exist. */
  place: string;
  /** What it is and how it differs from the feature next to it, in at most 240 characters. */
  does: string;
  /** Agent tools a bot calls for this feature. */
  tools?: readonly string[];
  /** Release note item ids that announce this feature. */
  releaseNotes?: readonly string[];
  /** Built-in slash commands of the composer. */
  slashCommands?: readonly string[];
  /** Views of the Automations page. */
  automationViews?: readonly string[];
  /** Kinds of row in the @ list of the chat box. */
  mentionRows?: readonly string[];
}

export const APP_FEATURE_DOES_MAX = 240;

/** Agent tools that no person sees or asks about by name. */
export const INTERNAL_AGENT_TOOLS: ReadonlySet<string> = new Set(["tool_result_read", "suggest_replies", "suggest_tasks", "react_to_task"]);

export const APP_FEATURES: readonly AppFeature[] = [
  {
    id: "chat-preview",
    name: "Chat preview",
    place: "Settings → Appearance → View",
    does: "Compare Simple, Advanced and Panel. Try sample conversations with Iris, Milo or Kiri without sending messages. Undo restores your previous view.",
    releaseNotes: ["settingsChatPreview"],
  },
  {
    id: "suggested-next-message",
    name: "Suggested next message",
    place: "The chat box of a bot's own chat, in grey while the box is empty, after the bot answers",
    does: "A guess at what you might say next, from the bot or Claude Code. Tab or → puts it in the box, Tab again shows the next. On the phone apps, Space puts it in and other suggestions are rows to tap. Never sent for you.",
    releaseNotes: ["nextMessage"],
  },
  {
    id: "panel-mode",
    name: "Panel mode",
    place: "Settings → Appearance → View, then Panel. Its panes show side by side in a window at least 768 px wide; narrower, the bot list, the thread list and the chat show one at a time, and Back moves one level up. Below 1280 px pane 1 folds to avatars. In pane 1, drag a bot to move it and double-click its name to rename it",
    does: "Pane 1: bots and rooms by name, an amber pill for threads waiting on you, a muted icon; it stays on Board, Inbox and Automations. Pane 2: threads in Pinned, Needs you, In progress, Recent, then folded Archived and Snoozed. Then the chat.",
    releaseNotes: ["panelStatusContrast", "settingsViews", "viewSwitchMenu", "singleThreadList", "panelSections", "panelChat", "panelNarrow"],
  },
  {
    id: "panel-activity",
    name: "Activity in Panel",
    place: "Panel mode: Activity at the top of pane 1",
    does: "Pane 2 lists the threads waiting on you or failed in every bot and room, newest first, then Recently opened. A row, or a thread picked with Ctrl or Cmd + K, selects its bot or room in pane 1, lists its threads in pane 2 and opens it.",
    releaseNotes: ["panelActivity", "threadUnreadSnooze"],
  },
  {
    id: "panel-side-pane",
    name: "Side pane",
    place: "Panel mode: the Screen, Files, Details and Run log buttons at the right of the chat header (a group chat has Details only). Details is the bot's or group chat's panel. On a phone, one Side pane button in the chat header opens a sheet with those buttons at its top",
    does: "One view at a time, the Inbox too. Docked from 1280 px, over the chat from 1024 px, a step after the chat below that; on a phone a half-height sheet the handle makes full. Esc closes it; on a phone also Back, ×, swipe down or a tap above.",
    releaseNotes: ["panelOnePane", "panelPhoneSheet"],
  },
  {
    id: "panel-chat",
    name: "Panel chat",
    place: "Panel mode: the chat right of the thread list. The turn's receipt is in the side pane under Details, Last turn, and under Run log, with View trace",
    does: "Flat rows with a head per run of messages; one closed tools line per turn; amber Needs-you cards for a question, an approval or a failed turn, on a phone above the message box. Simple's message box with the model picker.",
  },
  {
    id: "panel-thread-actions",
    name: "Thread actions in Panel",
    place: "Panel view, the thread list next to the sidebar: a thread's ••• button or right-click, its pin and archive buttons, and Sort and Select under Search threads. On a phone: tap ••• or touch and hold a thread, a bot or a group chat, and its actions open as a sheet from the bottom",
    does: "Rename, pin, mark read or unread, snooze, archive, move to a folder (bots) or delete a thread; sort or select several. Delete asks first and offers Archive instead. Archive and snooze offer Undo (Ctrl/Cmd + Z).",
    releaseNotes: ["panelPhoneActions", "panelThreadActions", "threadUnreadSnooze"],
  },
  {
    id: "track-thread",
    name: "Track this",
    place: "The ••• menu of a thread, the chat's own ••• menu, and in Simple mode the Details tab of the bot's panel. For a group chat, its ••• menu",
    does: "Marks a thread as work, with a line in the chat; a bot's thread gets a card on the Board. Don't track, there or in the menu, takes the mark away; Rename names the work. When a bot closed the thread, the line says Done, with Open result.",
    releaseNotes: ["trackThread"],
  },
  {
    id: "panel-thread-keys",
    name: "Thread list keys in Panel",
    place: "Panel view, the thread list next to the sidebar. The switch is in Keyboard Shortcuts (Ctrl or Cmd + /), under Single-key shortcuts",
    does: "One Tab stop, in Activity too: ↑/↓, Home and End move between threads, Enter opens. In a thread list, N starts a thread while the list has focus and / jumps to Search threads. The switch turns N, / and ? off.",
    releaseNotes: ["panelThreadKeys"],
  },
  {
    id: "install-on-my-server",
    name: "Install on my server",
    place: "The + button at the end of the places list, then Connect to a server, then Install on my server (desktop app only)",
    does: "Signs in to a server of the person's own once, installs the app there and adds it to the places list, or hands it to another server as its clone. The sign-in is never saved. A server that already runs the app is only connected to.",
    releaseNotes: ["updateHoldEnds", "installOwnServer", "serverRename", "serverSetupGuide", "serverSelfUpdate", "serverUpdateUnstuck"],
  },
  {
    id: "thread-trash",
    name: "Trash",
    place: "Settings → Data → Trash, or Trash in the + menu of the sidebar; Undo shows for 8 seconds after a delete",
    does: "A deleted thread stays in the Trash for 30 days. Restore brings it back with its messages and files. Delete now removes it for good. Only people can empty it; bots cannot see it.",
    releaseNotes: ["threadTrash"],
  },
  {
    id: "storage-report",
    name: "Space used by bots",
    place: "Settings → Data → Space used by bots; one bot's size is also under Usage in its advanced settings",
    does: "Disk space per bot, biggest first: folder (memory, skills), thread files and engine sessions. Free up deletes old update downloads (desktop app) and unused temporary files. Only the owner or an admin sees it.",
    releaseNotes: ["botStorage"],
  },
  {
    id: "clear-chat-history",
    name: "Clear chat history",
    place: "Settings → Data → Space used by bots, or Usage in a bot's advanced settings",
    does: "Removes conversations for good, of one bot or all, any age or not used in 7, 30 or 90 days, with messages, work folders and attachments. Running ones and the bot's memory, routines and settings stay. Shows the space first.",
    releaseNotes: ["clearHistory"],
  },
  {
    id: "clear-bot",
    name: "Clear everything for a bot",
    place: "Usage in a bot's advanced settings, then Clear everything…",
    does: "Removes one bot's conversations, memory and own skills for good, after the person types its name. The bot stays with its instructions, routines, keys and settings. Only someone who may delete the bot can do it; bots have no tool for it.",
  },
  {
    id: "chat-cleanup",
    name: "Clear old conversations automatically",
    place: "Settings → Data → Space used by bots",
    does: "Off by default. Once a person turns it on, conversations not used for 30, 90, 180 or 365 days are removed for good. Pinned, unread, snoozed, running and trashed ones stay, and on a Team Cloud each person's private ones.",
    releaseNotes: ["chatCleanup"],
  },
  {
    id: "create-server-at-hetzner",
    name: "On a new server Seira makes for me at Hetzner",
    place: "The + button at the end of the places list, then Connect to a server, then Install on my server, then On a new server Seira makes for me at Hetzner (desktop app only)",
    does: "Creates a server in your Hetzner Cloud project, installs Seira and adds the server to your places. Hetzner bills you for the server.",
    releaseNotes: ["serverSetupKey"],
  },
  {
    id: "thread-keys",
    name: "Thread keys",
    place: "The keyboard shortcuts list (Ctrl or Cmd with /, or ?), under Navigation",
    does: "Alt with the up or down arrow opens the previous or next thread of the open bot or room. Add Shift to jump to the next thread that waits on you or is unread. Alt with left or right goes back or forward.",
  },
  {
    id: "arrange-places",
    name: "Arrange your places",
    place: "The list of places at the left edge of the desktop app: drag a tile, or right-click it",
    does: "Drag a place to a new spot in its group, or use Move up and Move down. Pick an icon or a colour for it. Reset order brings back the default order. Kept on this device only.",
    releaseNotes: ["placesRail"],
  },
  {
    id: "saved-server-view",
    name: "Saved copy of a server",
    place: "The window of the desktop app, each time you open a server or workspace that you opened before",
    does: "Shows the bot list and last chat (50 messages, text only) from this device until live data is there. You can type: it goes out then. Five servers. Sign out and Remove from list delete it. A workspace on this computer says Starting… first.",
  },
  {
    id: "hide-this-computer",
    name: "Hide This computer",
    place: "Settings → Updates & help → Your computers (desktop app, Advanced or Panel)",
    does: "A switch, Use this app only for my servers, hides This computer everywhere in the app. From the next launch only the saved server opens. Show This computer again undoes it. The welcome screen offers it on the first launch.",
    releaseNotes: ["hideThisComputer", "remoteOnlyQuiet"],
  },
  {
    id: "bring-bots-back",
    name: "Bring bots back to this computer",
    place: "The server menu at the top of the sidebar, or next to This computer in Settings → Updates & help → Your computers (desktop app)",
    does: "After Make <server> my home, this computer's copy is stopped, so there is no plain switch to it. This opens it again with every routine off. The bots also stay on the server.",
    releaseNotes: ["botsBackHere"],
  },
  {
    id: "memory-for-bots",
    name: "Memory for bots",
    place: "Settings → You and your bots → Limits (Advanced or Panel)",
    does: "All bot work on this computer shares one memory limit, so a heavy task cannot use the memory your other apps need. Set the number of GB, or leave it empty for Auto.",
    releaseNotes: ["memoryForBots"],
  },
  {
    id: "power",
    name: "Power button",
    place: "The power button at the bottom of the sidebar, in the desktop app and on a self-hosted server's page",
    does: "Hold Shut down or Restart to quit or restart the app. Restart to update installs a ready update. Pause every bot stops all bot work, with Undo. On a self-hosted server's page, admins get Restart and Update for the server.",
    releaseNotes: ["powerButton"],
  },
  {
    id: "automations",
    name: "Automations",
    place: "Automations in the sidebar: the List and Calendar views of routines",
    does: "Routines decide when a bot works: on a schedule, on an app event, or on a webhook call. A routine can also run a workflow. The Calendar shows when each one runs by Day, Week or Month; drag a coming card to move it.",
    tools: ["trigger_info", "trigger", "delete_trigger"],
    automationViews: ["list", "calendar"],
    releaseNotes: ["manyThreads", "waitingCardClear", "sleepWhenIdle"],
  },
  {
    id: "workflows",
    name: "Workflows",
    place: "Automations → Workflows",
    does: "Build steps on the canvas or select Draw as workflow on a reply. Start workflows from routines, webhooks or app events. Use rules without AI or add bot steps. Review agent proposals and compare sample results before you save.",
    tools: ["workflow"],
    releaseNotes: ["workflows", "drawFromReply", "botWorkflows", "workflowRules", "workflowCardText"],
    automationViews: ["workflows"],
  },
  {
    id: "whiteboard",
    name: "Whiteboard",
    place: "The + button of the message box, then Whiteboard, or /whiteboard; a Whiteboard card in the chat; the Library tab of a bot's panel; Open whiteboard in the search box (Ctrl or Cmd + K)",
    does: "A shared board of one chat: notes, shapes, arrows, text, drawings, sections, pictures and tables. Select an item to change its color or size, copy or delete it. The person and the bot draw together; each bot change is a card with Undo.",
    tools: ["whiteboard"],
    releaseNotes: ["nativeWhiteboard"],
  },
  {
    id: "documents",
    name: "Documents",
    place: "The + button of the message box, then Document, or /document; New document on the Library tab of a bot's panel; a Document card in the chat",
    does: "A document of one chat in blocks (text, lists, to-dos, code, tables) that the person and the bot edit together beside the chat. Downloads as .docx or Markdown. Bot changes show as cards with Undo; a person's newer edit is never overwritten.",
    tools: ["document"],
    releaseNotes: ["documentTyping", "documentsEverywhere", "documents"],
  },
  {
    id: "sheets",
    name: "Sheets",
    place: "The + button of the message box, then Sheet (Advanced mode: the sheet button next to the + button); New sheet on the Library tab of a bot's panel; a Sheet card in the chat",
    does: "A spreadsheet of one chat that the person and the bot fill in: tabs, formulas (SUM, IF, VLOOKUP and more), formats, bold, fill, sort, filter, rows kept in view, Undo. Undo on a Sheet card reverts a bot's change. Downloads as .xlsx or .csv.",
    tools: ["sheet"],
    releaseNotes: ["sheets"],
  },
  {
    id: "page-beside-chat",
    name: "Page beside the chat",
    place: "opens with a document, sheet or whiteboard; its name at the top of the page opens a menu",
    does: "The chat stays usable next to an open page. The page's name lists the chat's other pages, Rename and Delete. Full window hides the chat; drag the edge to resize. A narrow window has Chat and Page tabs.",
  },
  {
    id: "page-changes",
    name: "Keep or Undo on a page",
    place: "a bar on the open document, sheet or whiteboard, after a bot changed it",
    does: "Says how many places a bot changed since the person last kept the page. Keep accepts them; Undo, if offered, takes them back. The page's name or picked cells above the message box mean the next message is about them; X leaves them out.",
  },
  {
    id: "waits",
    name: "Waits",
    place: "in the chat where the bot set the wait",
    does: "A bot tells the person in one chat when something happens, such as a page change or a time. No AI runs while it waits. A wait ends once; a routine repeats.",
    tools: ["wait_until", "list_waits", "cancel_wait"],
  },
  {
    id: "slash-menu",
    name: "The / list",
    place: "the chat box: type /",
    does: "Lists the skills of the bot and the app's commands with what each does: /goal, /learn, /burst, /todo, /setup, /document, /sheet and /whiteboard. A skill runs for one message when its name follows the slash. /todo adds a todo to the Board.",
    slashCommands: ["goal", "learn", "setup", "burst", "todo", "document", "sheet", "whiteboard"],
    tools: ["burst"],
  },
  {
    id: "message-modes",
    name: "The + menu of the message box",
    place: "the + button at the left end of the message box",
    does: "Attach files, make a document, sheet or whiteboard with the bot, or pick Work until done or Teach a task. A choice shows as a chip and holds for the next message; its x turns it off. Open a blank one skips the bot.",
  },
  {
    id: "chat-setup",
    name: "How a bot works in one chat",
    place: "the button right of + in the message box, or the + menu on a phone",
    does: "One panel sets where the bot works and when it asks first, for this chat only. Also shows how full the chat is, with Summarize and Start fresh, and Use its defaults. The place can't change while the bot works.",
  },
  {
    id: "todo-from-message",
    name: "Todo from a message",
    place: "the Message actions menu of a message, or /todo in the chat box",
    does: "Make a todo from selection and Make a todo from message put a todo on the Board, with the message as its source. A chip under the message shows its place. /todo adds one without a message.",
  },
  {
    id: "mention-menu",
    name: "The @ list",
    place: "the chat box: type @",
    does: "Lists bots, apps and MCP servers this bot can use, teammates, and @devs. In a room, @room tags every bot, @Operations a department, a named group its bots; over five, it asks first. A notice names skipped bots. In a direct chat, tag an app.",
    mentionRows: ["agent", "app", "mcp", "person", "team", "group", "channel", "devs"],
    releaseNotes: ["appsInChat", "departmentMention", "groupMentionSkips", "groupTagAsk"],
  },
  {
    id: "mention-groups",
    name: "Named @ groups",
    place: "@ groups in a group chat's settings",
    does: "A person names some of the chat's bots, such as Reviewers, and @Reviewers then reaches them. A group belongs to one chat. It can't take the name of a bot there, a department or a built-in tag.",
    releaseNotes: ["roomGroups"],
  },
  {
    id: "emoji-menu",
    name: "The : list",
    place: "the chat box: a colon and two letters of an emoji name, such as :fi",
    does: "Suggests emoji by name, such as 🔥 for :fi. Enter or a click puts one in, and a full :fire: turns into its emoji. The emoji used most on this device come first.",
  },
  {
    id: "while-a-bot-works",
    name: "Add now, Send after and Start over with this",
    place: "the message box while a bot works: the button left of Stop; a waiting message has its own Add now above the box",
    does: "Add now puts a message into the work in progress. Send after waits until the bot is done. Start over with this stops the work and begins again. The next messages keep the choice until the bot is done. In a group chat every message waits.",
  },
  {
    id: "format-toolbar",
    name: "Formatting",
    place: "a small toolbar over the words selected in the message box; on a phone, a row under the message box",
    does: "Bold, italic, link, list, quote, code and code block for the selected words. Each writes Markdown, and a second press removes it. Ctrl or Cmd with B, I or E works too. Your own message shows the format, not the marks.",
    releaseNotes: ["formatToolbar"],
  },
  {
    id: "bots",
    name: "Bots and teams",
    place: "the Bots list in the sidebar; New bot",
    does: "Each bot has its own name, instructions, model and folder. A Chief of Staff adds specialists and sets up teams. A department groups bots, and a Chief can remove an empty one.",
    tools: ["list_bots", "create_bot", "list_team_setup", "list_team_library", "propose_team_setup", "propose_bot_deletion", "suggest_team", "propose_profile", "propose_team_memory", "share"],
    releaseNotes: ["sendSetting", "teamSuggestion", "mascotMovement", "phoneBotAdmin"],
  },
  {
    id: "folder-access",
    name: "Folder access",
    place: "a bot's panel, Other folders; Advanced bot settings, Access; the menu of a department on the map, Folders",
    does: "An admin picks which folders a bot or a whole department may use, each read-only or Can change, and can limit a bot to only those folders, which on Linux its commands obey too. A bot gets its department's folders plus its own.",
    releaseNotes: ["boxedBotUpdate", "boxedBotSignIn", "chosenFolders", "apiBotFileTools"],
  },
  {
    id: "people-access",
    name: "People and access",
    place: "On a self-hosted server with email sign-in, in a browser or in the desktop app through Connect to a server: Settings → People, or Invite to this department / Invite to this bot in a department's or bot's menu. On a Team Cloud: People in the sidebar → Invite someone, which opens the team's People page on Seira Cloud; in Settings → People → Bot access, By person (an admin) opens one member, where Change access limits them to departments and bots, and Set access before they join does the same for an address that has not joined. The desktop app's own computer: Settings → People has a Share this computer card; turn it on and the invite works from there",
    does: "An admin invites several people at once by email or @domain, as admin or user, on a Free or Premium seat. A bot can invite, change or remove people; the admin taps Apply.",
    releaseNotes: ["departmentAccess", "inviteChosen", "emailCodes", "removedStaysOut", "inviteAnywhere", "inviteSeats", "emailCodesSeira", "limitMemberAccess"],
  },
  {
    id: "trusted-users",
    name: "Always allow a trusted user",
    place: "Settings → People, on a self-hosted server that users sign in to",
    does: "A user's conversations run in Ask without a shell. An admin chooses Always allow beside a listed user so theirs run at the bot's own level, as an admin's do; Ask first again takes it back.",
    releaseNotes: ["trustedUsers"],
  },
  {
    id: "cloud-team-people",
    name: "Seira Cloud team people",
    place: "Settings → Plan & billing in the desktop app, on this computer, signed in to Seira Cloud",
    does: "A team's Super admin or Admin sees its people, waiting invites and seats there, invites several people at once as Admin or User, cancels invites and removes people. A user sees the team and the role. No team: Start a team.",
    releaseNotes: ["cloudTeamInvite"],
  },
  {
    id: "premium-key",
    name: "Premium key",
    place: "Settings → People, on a self-hosted server",
    does: "A self-hosted server lets up to 5 people sign in by email for free. An admin adds a Premium key there for unlimited people. Every feature is the same on every plan.",
    releaseNotes: ["peopleLimit"],
  },
  {
    id: "handoffs",
    name: "Threads and handoffs",
    place: "Bot threads in the sidebar",
    does: "A bot can hand work to another bot, also work that waits for other work, open a separate thread on itself, or run parts of one job in parallel. A Done line in the chat says when all of it is done. Work from a linked server names it.",
    releaseNotes: ["manyThreads", "boardGoals", "handoffWaits", "linkedServerName"],
    tools: ["coordinate_bots", "assignment_status", "retry_thread", "list_room_targets", "start_thread", "list_threads", "close_thread", "rename_thread", "post_to_thread", "burst"],
  },
  {
    id: "linked-servers",
    name: "Linked servers",
    place: "Settings → People → Linked servers and Linked agents, for an admin of a self-hosted server (docs/linked-servers.md)",
    does: "Admins link Seira servers with a one-time invite, pick the bots each link reaches, set its approval limit, or remove it. Same for A2A agents. Bots hand off work up to the link's approval limit. Settings → Data → Activity lists each one.",
    tools: ["coordinate_bots"],
    releaseNotes: ["linkedServersManage", "linkedAgentEdit", "linkedAgents", "linkedServersList", "linkedServerWork"],
  },
  {
    id: "a2a-agents",
    name: "Links to A2A agents",
    place: "Settings → People → Linked agents, for an admin of a self-hosted server (docs/linked-servers.md)",
    does: "Links an outside A2A agent by token. It calls only the exposed bots, at no more than the cap; a person here answers each approval. Bots hand it work with coordinate_bots. Limited and recorded like a linked server.",
    tools: ["coordinate_bots"],
    releaseNotes: ["linkedAgentEdit"],
  },
  {
    id: "bot-last-thread",
    name: "Open a bot where you left off",
    place: "a bot's tile or row in the sidebar; the + menu at the top of the sidebar",
    does: "A click on a bot opens the thread the person last had open with it. A badge counts its threads that need a look. Right-click a tile for New thread, recent threads and All threads…. The + menu has New thread with….",
  },
  {
    id: "rooms",
    name: "Group chats",
    place: "Group chats in the sidebar",
    does: "A shared chat where several bots and people talk together. A bot can post to a group chat it belongs to. In a bot message's menu, Continue in direct chat opens a new chat with that bot, with your request in the message box.",
    tools: ["list_rooms", "post_to_room", "manage_room"],
    releaseNotes: ["pictures", "roomThreadRead", "roomThreadPill"],
  },
  {
    id: "room-thread-pane",
    name: "Thread in a group chat",
    place: "A group chat: the replies count under a message opens its thread at the right of the chat",
    does: "The message on top, its replies below and a reply box at the bottom, which takes files (+ button, paste or drop) and has the @ list. Enter sends and Shift+Enter adds a line. The close button or Esc closes it.",
    releaseNotes: ["roomThreadFiles", "roomThreadSteps", "roomThreadPanel"],
  },
  {
    id: "room-message-replies",
    name: "Replies to a group chat message",
    place: "A group chat: the replies pill under a message, or Reply in thread beside any message (point at it or right-click it)",
    does: "Opens a pane with the message, its replies and a reply box. Replies stay out of the group chat unless Also send to group chat is ticked; that copy links back. The only reply action in a group chat. New replies notify the thread.",
    releaseNotes: ["roomThreadReply", "oneReplyAction"],
  },
  {
    id: "room-thread-summaries",
    name: "Active threads in a group chat",
    place: "A group chat: the lines under its header, one for each message that has replies",
    does: "One line per message that has replies: its start, the reply count and the last reply time, newest first. Three show at first; the more button shows the rest. A click on a line opens that message's replies pane.",
    releaseNotes: ["roomThreadSummaries"],
  },
  {
    id: "chats",
    name: "Chats",
    place: "a conversation with a bot",
    does: "Replies show code with a copy control, and an activity card with the tools the bot used. Long chats open at the newest messages and load older ones when the person scrolls up. Ctrl or Cmd with K finds threads by title.",
    releaseNotes: ["copyCode", "longChats", "turnActivity", "fullChat", "taskSuggestions", "formatShortcuts", "paletteThreads", "emojiShortcodes", "paletteNavigation", "paletteActions", "physicalShortcuts", "paletteIcons", "paletteMessageSearch", "runSummaryLine", "paletteAsk", "botTaskMarks", "forkPanel", "listFirst"],
  },
  {
    id: "skills",
    name: "Skills",
    place: "Bot settings → Skills for one bot. In Advanced or Panel, open Settings → You and your bots → Skills library if the library is enabled.",
    does: "A SKILL.md file tells a bot how to do one kind of work. A bot can write a skill or import one from GitHub. Built-in skills load by keyword. The library can share a skill with several bots.",
    tools: ["skills_list", "skill_manage"],
    releaseNotes: ["creativeSkills", "skillDrafts"],
  },
  {
    id: "mcp-servers",
    name: "MCP servers",
    place: "Apps → MCP servers",
    does: "Tool servers the person adds to give bots more abilities. They are separate from Connected apps such as Gmail, which the person signs in to. Tag one with @ in a direct chat.",
    tools: ["mcp_server"],
    releaseNotes: ["antigravityMcp", "windowsMcpSpace", "mcpBoxFolder"],
  },
  {
    id: "connected-apps",
    name: "Connected apps",
    place: "Connect apps in the sidebar, labelled Apps after you connect an account. Set permissions in Bot settings → Access → Connected apps.",
    does: "Accounts such as Gmail, Calendar, Slack or Notion that the person connects so bots can use them. Select Connect on an app, then sign in with the link Seira gives. Tag one with @ in a direct chat.",
    releaseNotes: ["appUploads", "connectOneClick", "appsConnected", "socialRepliz", "gmailAttachment"],
  },
  {
    id: "featured-popular-apps",
    name: "Featured and Popular apps",
    place: "Apps → All apps, the Featured and Popular sections at the top",
    does: "Featured shows the one-click cards of hosted MCP apps. Popular shows up to four apps that the bots here used most in the last 7 days. It appears once a bot has used an app.",
    releaseNotes: ["appsFeatured", "wapilotLogo"],
  },
  {
    id: "settings",
    name: "Settings",
    place: "The profile menu at the bottom of the sidebar → Settings. In the desktop app, press Cmd+, on macOS or Ctrl+, on Windows and Linux.",
    does: "Manage appearance, language, bot defaults, AI providers, approval history, memory and keys. Ask a bot to change a setting. Some changes offer Undo and others need Apply. You control keys and owner-only settings.",
    tools: ["app_settings"],
    releaseNotes: ["updateCheckHonest", "uiMap", "placeCard", "botSettings", "linuxUpdateWaits", "settingsSearch", "storeUpdateButton"],
  },
  {
    id: "theme-gallery",
    name: "Theme gallery",
    place: "Settings → Appearance → Theme, the Popular, Seira and Your themes cards",
    does: "Ten popular themes (Catppuccin, Tokyo Night, Dracula, One Dark, Nord, Gruvbox, Rosé Pine, Solarized, Ayu, Night Owl) and Seira's own skins, as cards. One tap wears it in every window. A bot wears one with set_theme.",
    tools: ["app_settings"],
    releaseNotes: ["themeGallery"],
  },
  {
    id: "theme-card",
    name: "Theme card",
    place: "in the conversation, below a bot's message",
    does: "A theme a bot makes can show as a card with a light and a dark picture. Wear it puts it on in every window with Undo, Save keeps it in Your themes, Try another asks for a new one. A bot offers it with show_theme.",
    releaseNotes: ["themeCard"],
    tools: ["app_settings"],
  },
  {
    id: "ai-theme-maker",
    name: "Make a theme with AI",
    place: "Settings → Appearance, the card at the top of the theme gallery",
    does: "The active bot makes three themes, each with a light and a dark look, from a sentence, a picture or a brand colour. Try one on in this window, refine it with a tap, then keep it or undo it. Every theme keeps its text readable.",
    releaseNotes: ["aiThemes"],
  },
  {
    id: "text-size",
    name: "Text size",
    place: "Settings → Appearance → Text size (desktop app); the View menu; Ctrl or Cmd with plus, minus or 0",
    does: "Makes the whole app larger or smaller, from 90 % to 200 %, on this device. A bot can read and set it as appearance.textSize, with a number such as 1.25.",
    releaseNotes: ["textSize"],
  },
  {
    id: "bot-dock",
    name: "Pinned bots on the right",
    place: "Settings → Appearance, the Pinned bots on the right switch (needs a wide window)",
    does: "Off by default. Shows your pinned bots as avatars down the right edge of the window, with a mark for work or unread. A click opens the chat. It only shows them: pin and unpin in the sidebar. Kept on this device.",
    releaseNotes: ["botDock", "botDockHide"],
  },
  {
    id: "desk-strip",
    name: "Pinned bots above other apps",
    place: "Settings → Appearance → Look, the Pinned bots above other apps switch (desktop app; not on Linux Wayland)",
    does: "Off by default. While Seira is in the background, a small strip at the right edge of the screen shows your pinned bots, with a mark for work, waiting or unread. A click opens the chat. It shows no messages and never takes the keyboard.",
    releaseNotes: ["deskStrip"],
  },
  {
    id: "turn-ruler",
    name: "Turn ruler",
    place: "the start edge of a 1:1 chat or a room, beside the messages (from 4 turns, not at phone width)",
    does: "One short line per turn. Pointing at a line or focusing it shows the turn's prompt and the start of its answer; a click or Enter jumps to that message. The lit line is the turn on screen. A failed turn is red and a running one pulses.",
    releaseNotes: ["turnRuler"],
  },
  {
    id: "reading-prompt",
    name: "The message an answer belongs to",
    place: "a chat with one bot, on one line under the chat header while you scroll through an answer",
    does: "Once the message that started an answer has scrolled away, its first words (or its file's name) stay on one line at the top. The line changes with the turn on screen, and a click or Enter goes back to the message. Not in group chats.",
  },
  {
    id: "ai-engines",
    name: "AI engines",
    place: "Settings → AI → Providers. To add a key, search Settings for its name, such as Mistral API key.",
    does: "The AIs that bots use, by plan or by key. Each Claude, ChatGPT or Command Code account is its own AI and keeps its own approvals. To share work across several of them, use the AI pool.",
    releaseNotes: ["commandCodeAccounts", "antigravityBackground", "antigravitySignOut", "claudeAccounts", "flatpakEngine", "aiSettings", "providerMenu", "providerInUse", "moveHideTarget", "freeAiFirst", "antigravitySignedIn", "antigravitySignInAgain", "antigravityCli", "opencodeSecurity", "antigravityStays", "chatgptPlanSteady", "codexImageTurn"],
  },
  {
    id: "glm-coding-plan",
    name: "Z.ai GLM Coding Plan",
    place: "Settings → AI → Providers",
    does: "Select Add provider. Choose Z.ai GLM Coding Plan. Use a plan key in a separate Claude Code account. Choose a GLM model for each bot. A Standard API key can incur separate charges.",
    releaseNotes: ["glmCodingPlan"],
  },
  {
    id: "ai-pool",
    name: "AI pool",
    place: "Settings → AI → AI pool",
    does: "Shares work across two to ten AIs, such as Claude and Codex, so one plan's limit lasts longer: balance usage (what resets soonest goes first), take turns, or go in order. A bot sets it when you ask; only you add a pay-per-use AI.",
    releaseNotes: ["aiPool", "aiPoolEasy", "aiPoolBot", "poolResetsFirst"],
  },
  {
    id: "continue-after-limit",
    name: "Continue after a limit resets",
    place: "Settings → AI → When a limit is reached; the stopped message in the chat",
    does: "Work cut off by an AI's usage limit carries on by itself in the same chat once the limit resets, when no other AI takes over. The chat says when, with Don't continue. On by default; it asks no AI while it waits.",
    releaseNotes: ["continueAfterLimit", "limitResetEarly"],
  },
  {
    id: "account-rotation",
    name: "Rotate accounts (Experimental)",
    place: "Settings → AI → Rotate accounts at the usage limit",
    does: "At a usage limit, moves a conversation to the person's other account of the same service. Off by default. It can break the provider's terms and get accounts closed, so only the person turns it on, after a warning.",
    releaseNotes: ["rotateAccounts"],
  },
  {
    id: "saved-codex-resets",
    name: "Use a saved Codex reset",
    place: "the usage card of a bot on Codex; the stopped message in the chat; Settings → AI → When a limit is reached",
    does: "At a Codex limit, the owner uses a reset saved for the account and the stopped chat carries on. Bots do it by themselves only if the owner allows it in Settings, off by default; a bot can't turn that on. Claude resets stay on claude.ai.",
    releaseNotes: ["codexLateRefusal", "codexSavedResets"],
  },
  {
    id: "models",
    name: "Models and usage",
    place: "the model choice of a bot; Settings → AI; the usage ring at the bottom of the sidebar",
    does: "A bot runs on one engine and model. A bot can read the model choices and each account's usage limits, and can ask to switch its model. A ring in the sidebar shows how much of the plan is left; its card shows saved Codex resets.",
    tools: ["list_models", "propose_model", "usage_limits"],
    releaseNotes: ["usageRing", "modelForAllBots", "laterBackups", "modelMenuPosition", "newThreadModel", "apiKeyUsage", "backupOutage", "backupList", "defaultModelTrash", "codexSavedResets"],
  },
  {
    id: "spending",
    name: "Spending",
    place: "Settings → Spending, in Advanced mode, for admins; its Overview and Details tabs",
    does: "Overview: plan limits and past weeks, totals against the days before, runs that need a look, tokens per day, who started it, caps, budget. Details: where it went, top chats, the owner's annoyed messages (with an AI check), every run, CSV.",
    releaseNotes: ["annoyedMessages", "usageCapDeleted", "spendingOverview"],
  },
  {
    id: "run-review",
    name: "Review wasteful runs",
    place: "Settings → You and your bots → Run reviews, for the owner in Advanced mode; then Review & improve in the sheet of a run in Spending's Needs a look",
    does: "Off by default. On, a run that needs a look offers Review & improve: a message you can change, sent only when you press Send, to a new chat in Ask. Bots write causes by themselves adds each run's cause through a built-in workflow.",
    releaseNotes: ["runReviews"],
  },
  {
    id: "helper-tasks",
    name: "Helper tasks",
    place: "A card in a bot's own chat, after the bot proposes helper tasks",
    does: "A bot splits a job into up to 5 tasks on models allowed in helper-models. On the card the person approves, stops or writes to tasks, follows up on done ones, and brings in or discards changed files. Not in groups or automations.",
    tools: ["propose_helpers"],
    releaseNotes: ["helperTasks", "helperFollow"],
  },
  {
    id: "helper-models",
    name: "Models for helper tasks",
    place: "Settings → You and your bots → Models for helper tasks (Advanced or Panel)",
    does: "The AI providers and models that helper tasks may use, chosen by each person for the tasks they approve. Nothing is allowed at first. Their spending counts for who approved. Taking a model back ends tasks that run on it.",
    releaseNotes: ["helperTasks"],
  },
  {
    id: "machine-budget",
    name: "Heavy work and team size on this computer",
    place: "a bot's own work; Settings → You and your bots → Limits (Advanced or Panel); the new bot dialog; the team suggestion card",
    does: "Before heavy work or a big new team, Seira checks this computer. When it is too big, the bot tells you first. Settings shows what this computer can carry; a short note appears when many bots would wait.",
    tools: ["machine_budget"],
    releaseNotes: ["capacity"],
  },
  {
    id: "rhythm-for-bots",
    name: "Your rhythm for bots",
    place: "A bot's answers after about 5 days of use. See Settings → You and your bots → Your rhythm (Advanced or Panel, personal workspaces).",
    does: "A bot can tell when you usually start and stop, reply fast or have meetings, learned from when you use Seira. It keeps times only, never your words, and tells only the bots in your own chats. Bots get nothing while Learn my rhythm is off.",
    tools: ["person_rhythm"],
  },
  {
    id: "routing",
    name: "Routing and extraction",
    place: "Settings → AI → Routing and extraction (Advanced or Panel)",
    does: "Small, fast models that pick which bot answers in an Auto room, read values out of emails and notice chats that hold work. One provider is picked: Cloudflare Workers AI, TypeSafe Jev, OpenRouter, a custom endpoint, or the Cloud plan's.",
    releaseNotes: ["workNoticed"],
  },
  {
    id: "profile",
    name: "Your profile",
    place: "Settings → You and your bots → About you (Advanced or Panel)",
    does: "The person's name, photo and look. A new person gets a random look, and Shuffle gives another.",
    releaseNotes: ["personLook"],
  },
  {
    id: "passkeys",
    name: "Passkeys",
    place: "Settings → You and your bots → About you (Advanced or Panel), for a person who signed in with email on a self-hosted server. The pair page also shows Sign in with a passkey",
    does: "Sign in to the server with a fingerprint, face or device PIN instead of an emailed code. Add one in the minutes after an email sign-in. It works only at the server's https address. Remove it any time.",
    releaseNotes: ["passkeySignIn"],
  },
  {
    id: "phone-push",
    name: "Alerts when the phone app is closed",
    place: "Settings → Phone & devices → Alerts when the phone app is closed",
    does: "Wakes the closed phone app for approvals, questions, sign-ins and finished replies. Off until the person turns it on. The alert holds names and the kind of alert, never the message.",
    releaseNotes: ["phonePush"],
  },
  {
    id: "paired-devices",
    name: "Paired devices",
    place: "Settings → Phone & devices → Paired",
    does: "The phones and computers paired with this server. Rename gives a device its own name, so two of the same model are easy to tell apart. Revoke ends its access.",
    releaseNotes: ["pairPlainHttp", "renameDevices"],
  },
  {
    id: "computers",
    name: "Computers",
    place: "the Computer tab of a bot's panel; in Panel mode, Screen at the right of the chat header",
    does: "Where a bot works with a screen, a browser or files: this computer, a Cloud desktop, a shared desktop or its own Local VM.",
    tools: ["select_computer", "list_shared_computers", "shared_computer", "vm_exec", "ask_for_computer"],
    releaseNotes: ["browserSteadyView", "chromeCopyEnds", "computerFacts", "selfHostedBrowser", "boatGone", "browserSignIn", "cloudComputerDocker", "macControlGrants", "omarchyLocalControl"],
  },
  {
    id: "pages-apps",
    name: "Estates (pages and apps)",
    place: "Estates under Tools in the sidebar (in Simple mode, in the menu under the person's name); it was called Published apps before",
    does: "Pages and apps a bot put online, each with its link, who can open it, a preview and Delete. Drafts lists chat whiteboards, documents and show_html pages. Publishing needs the person's request; app hosting is in Cloud plans.",
    tools: ["publish_page", "unpublish_page", "publish_app", "check_app_hosting"],
    releaseNotes: ["estates", "estatesDrafts", "chatDrafts"],
  },
  {
    id: "owner-handoff",
    name: "Opening a self-hosted server from a dashboard",
    place: "Settings → Overview → Open from a dashboard in Advanced mode, for an admin of a self-hosted server that holds a dashboard's key",
    does: "Shows for whom and at which address a dashboard can open this server with one click, or why not. The owner turns it on or off and can sign out the browsers it opened. The key is placed on the server with seira handoff.",
  },
  {
    id: "clone-server",
    name: "Clone to another server",
    place: "Settings → Import & export → Clone to another server in Advanced mode, for an admin of a self-hosted server who signed in with a browser",
    does: "Copies a self-hosted server to a new, empty one, which then works in its place; AI accounts and apps are signed in again there. Only one of the two works at a time, and it can be undone. Both need the person's passkey, so a bot can't do it.",
    releaseNotes: ["cloneServer"],
  },
  {
    id: "estates-connection",
    name: "Estates settings of a self-hosted server",
    place: "Settings → Overview → Estates in Advanced mode, for an admin of a self-hosted server",
    does: "An admin sees where new Estates go and who can open them, and chooses when there is more than one way. They connect the server to the Estates service with a code, or disconnect it. The connection publishes nothing yet.",
  },
  {
    id: "own-estates",
    name: "Estates served by a self-hosted server itself",
    place: "The option --estates of seira serve, with --domain or --tailscale; the pages are listed on Estates",
    does: "publish_page puts a page at the server's own address: for anyone with its link, or on its tailnet. Off by default. Where other people sign in, only an admin's or trusted user's chat can, and no page is live. Pages can't fetch data files.",
    releaseNotes: ["ownEstates"],
  },
  {
    id: "widgets",
    name: "Widgets",
    place: "in the chat itself",
    does: "A small interactive piece that a bot shows in a chat: a tap-to-answer question, or a small web page the person can point at to change.",
    tools: ["show_widget", "show_html", "create_options_card"],
  },
  {
    id: "image-viewer",
    name: "Image viewer zoom and pan",
    place: "Click an attached or inline image in a chat to open the viewer",
    does: "Zoom with touchpad/touch pinch, Ctrl/Cmd + scroll, header buttons, or +, - and 0 keys. Double-click toggles fit and actual size. Drag or scroll to pan when zoomed in; changing images or retrying resets to fit.",
    releaseNotes: ["imageZoom"],
  },
  {
    id: "mention-group-chips",
    name: "Group mention count chips",
    place: "Group chat composer and sent messages when tagging @room, @all, @everyone, @<Department>, or a named group",
    does: "Shows a chip with the number of members a group mention reaches. Hovering or focusing the chip lists each member.",
    releaseNotes: ["groupMentionSkips"],
  },
  {
    id: "files",
    name: "Files",
    place: "Files in the sidebar",
    does: "A bot attaches a finished file to the chat so the person can preview and download it. Its name opens text, Markdown, HTML and PDF files.",
    tools: ["attach_file"],
    releaseNotes: ["pdfPreview", "textPreview", "htmlPreviewErrors"],
  },
  {
    id: "team-files",
    name: "Team files",
    place: "Team files in the sidebar, on a Team Cloud only",
    does: "One folder, up to 5 GB, for the whole team and its bots, such as records and templates. Every bot can read it. A bot changes files there only when an admin turns on Can edit team files for it.",
    releaseNotes: ["teamFilesCap"],
  },
  {
    id: "secrets",
    name: "Credentials and sign-in",
    place: "a secure card in the chat",
    does: "A bot asks for a secret on a secure card, never in the chat. It can ask the person to sign in to a site, or use a saved login.",
    tools: ["request_credential", "request_sign_in", "fill_login"],
    releaseNotes: ["savedLoginBrowser"],
  },
  {
    id: "memory",
    name: "Memory",
    place: "the Memory section of the bot's own settings (click the bot's name at the top of its chat)",
    does: "What a bot remembers between tasks: a long-term memory file, a daily log, and search of its earlier chats.",
    tools: ["memory_update", "memory_log", "session_search"],
  },
  {
    id: "research",
    name: "Research and extraction",
    place: "in the chat; the person turns research on in the bot's settings",
    does: "A bot can read X posts, look up companies and people through paid research calls, pull typed values from text or an image, and ask a decision model typed questions.",
    tools: ["x_search", "research_search", "research_endpoint", "research_call", "decide", "extract"],
  },
  {
    id: "images-voice",
    name: "Images and voice",
    place: "in the chat; choose the image provider in Settings → AI → Images",
    does: "A bot can make an image, change one, or send a voice note. Images come from OpenAI, Codex, Grok, Gemini, OpenRouter, ElevenLabs or a custom endpoint. Changing one needs GPT-Image-2.6 on OpenAI, or a custom endpoint with Edit images on.",
    tools: ["generate_image", "edit_image", "send_voice_note"],
    releaseNotes: ["elevenLabsImages", "codexImages"],
  },
  {
    id: "meetings",
    name: "Meetings",
    place: "in the chat; the bot joins a call from its link",
    does: "A bot joins a video call, posts in its chat, and writes the notes. It needs a Cloud computer. A Live call is different: it is a spoken call with the bot itself.",
    tools: ["join_meeting", "meeting_status", "post_in_meeting_chat", "leave_meeting", "post_meeting_notes"],
  },
  {
    id: "live-calls",
    name: "Live calls",
    place: "a Live call in a chat",
    does: "A spoken call with a bot. A spoken yes approves a command only after the bot says all of it, flags included. A Claude Code bot also gets the rest of what was said on the call as background.",
    releaseNotes: ["liveYes"],
  },
  {
    id: "call-view",
    name: "Call view",
    place: "the full screen that opens in the chat when you call a bot",
    does: "Shows the bot while the call rings, then the call time and what the bot is doing. Mute, Captions, Call voice, Minimize and Hang up sit under the face. Esc hangs up. It works for Take turns and Live.",
    releaseNotes: ["callView"],
  },
  {
    id: "call-pill",
    name: "Call pill",
    place: "the bar at the top of the chat area while a call is minimized, in every chat",
    does: "Keeps a call within reach while you work in any chat. Click the face or the name to open the call view again. It has Call voice, Captions, Mute and Hang up.",
  },
  {
    id: "call-voice",
    name: "Call voice",
    place: "the Call voice button in the call view or on the call pill",
    does: "Sets the speed, the voice and the language of calls with one bot. It shows only what the call service can do. A change is saved on that bot and used on its next call; some changes start with the next reply.",
  },
  {
    id: "board",
    name: "Board",
    place: "Board in the sidebar, above Automations; on a phone, on the home under Inbox and in the Tools menu",
    does: "Bot work in To do, Working, Needs you and Done, by column or bot. One card per goal, a row per hand-off says what it waits for. Coming up: routines in the next 24 h. New todo or N adds work. Open a card or row to answer, start or stop.",
    tools: ["board_close", "todo_add", "todo_list", "todo_assign", "todo_update"],
    releaseNotes: ["boardGoals", "trackThread", "boardComingUp", "board", "boardDone", "boardTodos", "boardQuickTodo", "needsYouFailures"],
  },
  {
    id: "inbox",
    name: "Inbox",
    place: "Your inbox under People in the sidebar",
    does: "What needs the person, then news and unread replies. Its number is what needs them; window bar, tab title and app icon (Windows: a dot) show it. Inbox options: who sums it up, Show every event (last 500), Active Threads in the sidebar.",
    tools: ["message_person", "list_unread_notifications", "mark_notifications_read"],
    releaseNotes: ["inboxNumber", "inboxUnread", "inboxNeedsYou", "inboxFirst", "inboxKeepsThreads"],
  },
  {
    id: "bug-reports",
    name: "Bug reports",
    place: "under the reply that hit an error",
    does: "When Seira hits an error of its own, a draft report waits under the reply. It goes to the Seira team only when the person selects Send report.",
    tools: ["report_bug"],
    releaseNotes: ["bugReport", "bugReportReadable"],
  },
  {
    id: "ai-import",
    name: "Move from another AI",
    place: "Settings → Import & export → Bring things in → Move from another AI",
    does: "Brings the persona, memories, skills, tools, routines and chats of ChatGPT, Claude.ai, Claude Code, Hermes or OpenClaw into Seira. Hermes on another computer makes one file from copied steps. The person reviews it first.",
    releaseNotes: ["importReasons", "aiImport", "hermesExport"],
  },
  {
    id: "backups",
    name: "Backups",
    place: "Settings → Import & export → Take things out → Export full backup",
    does: "A full backup of chats, bots and settings, saved as a .seirabackup file. Older backup files still open. On a server with an https address, the export can make a move code instead, and a new server pulls the backup with it.",
    releaseNotes: ["backupCompressed", "backupPasskeys", "moveInServer", "backupName", "backupParts", "backupCheck", "backupSizes", "restoreChecklist"],
  },
  {
    id: "whats-new",
    name: "What's new",
    place: "the menu under the person's name at the bottom of the sidebar",
    does: "After an update, a short note says what changed. The person sees it once and can open it again from this menu.",
    releaseNotes: ["whatsNew"],
  },
  {
    id: "app",
    name: "The Seira app",
    place: "the whole app",
    does: "The app is named Seira everywhere. Chats, bots and settings carry over from earlier names. The window shows right away at start.",
    releaseNotes: ["seiraName", "fasterStart", "linuxDesktop", "windowRecovers", "appIcon", "storeTools", "securityFixes", "securityFixes201", "securityFixes203", "securityFixes204", "cloudCancelFeedback", "cloudClockState", "dataDirStart", "deleteEverything", "securityFixes205", "securityFixes206", "waylandNote"],
  },
  {
    id: "crash-reports",
    name: "Send crash reports",
    place: "Settings → General → Privacy (the switch is in the desktop app only)",
    does: "On by default. When Seira stops working, the desktop app sends the app version, system type and where its code failed. Never messages, files or names. It is a different switch from Usage analytics.",
    releaseNotes: ["errorReference"],
  },
  {
    id: "glance",
    name: "Glance",
    place: "At the top centre of the desktop or in the Linux tray. Use Settings → Appearance → Look → Glance, View → Glance or Show Glance in the tray menu where available.",
    does: "Shows which bots work, need you, failed or just finished, outside the Seira window. Click it to see the card and answer an approval or a question without opening the window. Desktop notifications are separate.",
    releaseNotes: ["glance", "glanceWayland", "glanceSetting", "glanceMenu", "omarchyLocalControl"],
  },
  {
    id: "github-app",
    name: "GitHub",
    place: "Apps → GitHub, then Connect; each bot's repositories are under its Apps page",
    does: "Sign in with GitHub and choose repositories, with no key to paste. Each bot gets its own repositories and a level in each: Read, Pull requests or Write. Merging and deleting branches can wait for your answer.",
    tools: GITHUB_APP_TOOL_NAMES,
    releaseNotes: ["githubNative"],
  },
  {
    id: "delete-everything",
    name: "Delete everything on this computer",
    place: "Settings → Updates & help, in the Start over card at the bottom (desktop app only)",
    does: "Moves all Seira data on this computer to the Trash, then starts again with no bots, chats or sign-ins, or quits. Seira Cloud accounts and the files bots made in Documents stay. It asks first and cannot be started by a bot.",
  },
  {
    id: "morning-deck",
    name: "Morning deck",
    place: "The Review button on the daily brief the Chief posts in chat (desktop app and browser)",
    does: "Shows the day's brief as up to five cards, one at a time. Swipe right or press the main button to act or open it, swipe left to skip, press Later to see it tomorrow. Undo stays for 30 seconds. Not on a Team Cloud.",
    releaseNotes: ["morningDeck"],
  },
  {
    id: "your-rhythm",
    name: "Your rhythm",
    place: "Settings → You and your bots → Your rhythm (Advanced or Panel, personal workspaces)",
    does: "Shows when the person is around: first and last active, busy hours, the brief time, a heat map and today's strip. Learn my rhythm turns learning off: Seira then records and uses nothing. Forget my rhythm erases it, with Undo.",
    releaseNotes: ["yourRhythm"],
  },
  {
    id: "whatsapp-agents",
    name: "WhatsApp Agents",
    place: "Bot settings → WhatsApp Agents. In Advanced, open Bot settings → Access.",
    does: "Shows the bot's WhatsApp connection status when the WhatsApp Agents preview is available. The owner can paste a key to connect, replace it, check the connection, send a test message, and remove the key with Undo.",
  },
  {
    id: "whatsapp-app",
    name: "WhatsApp",
    place: "Apps → All apps, the WhatsApp card, then Install, then Link a number (shown only while the WhatsApp preview is on and this computer can have WhatsApp)",
    does: "Lets an owner or admin install WhatsApp on This computer, with progress. If it fails, Try again shows, and Advanced adds Install from a file. Once installed, Link a number shows a QR code to scan or a code to type on the phone.",
  },
  {
    id: "whatsapp-link",
    name: "Link a WhatsApp number",
    place: "Apps → All apps, the WhatsApp card, then Link a number (shown only while the WhatsApp preview is on)",
    does: "The phone scans a QR code or takes an 8-character code. A second step asks for the name, who handles the number and Which chats. Cancel, or a code that runs out, leaves no number behind. A card then counts the older messages that come in.",
  },
  {
    id: "whatsapp-numbers",
    name: "WhatsApp numbers",
    place: "Apps → All apps, the WhatsApp card, then Numbers (shown only while the WhatsApp preview is on)",
    does: "Lists the linked numbers with their status. One number shows who handles it, In groups, Keep private and the daily limit for new chats. The ⋯ menu has Rename… and Remove number, with Undo. A signed out number has Link again.",
    releaseNotes: ["whatsappKeepsAssignments"],
  },
  {
    id: "whatsapp-holders",
    name: "Who handles a WhatsApp number",
    place: "Apps → All apps, the WhatsApp card, then Numbers, then a number, then the Who handles it tab (shown only while the WhatsApp preview is on)",
    does: "Adds, changes or removes a bot or a department: the role (Answers chats, Can send, Can read), which chats, and for a department Whoever is free or Take turns. In groups and the daily limit for new chats are here too.",
  },
  {
    id: "whatsapp-rules",
    name: "Who answers first on WhatsApp, and the connection",
    place: "In Advanced: Apps → All apps, the WhatsApp card, then Numbers, then a number, then the Who handles it tab (shown only while the WhatsApp preview is on)",
    does: "Who answers first is a list of rules by chat or by a name in the message, to add, change, move or remove. The last rule also gets the rest. Connection shows Linked as, Last seen and Storage.",
  },
  {
    id: "whatsapp-keep-private",
    name: "Keep a WhatsApp chat private",
    place: "Apps → All apps, the WhatsApp card, then Numbers, then a number, then Chats, then one chat (shown only while the WhatsApp preview is on)",
    does: "Keep private deletes what Seira saved of the chat, and bots can't open it. What a bot already read or wrote in its own chats stays, and so do backups. Turn off Keep private saves only the messages that come from then on.",
  },
  {
    id: "whatsapp-bot-number",
    name: "WhatsApp number of a bot",
    place: "Bot settings → the row with the name of the number (shown only while the WhatsApp preview is on). In Advanced, open Bot settings → Access.",
    does: "Each linked number that the bot handles has a row that says WhatsApp number and the bot's role: Answers chats, Can send or Can read. It also names the department that gives the number. The row opens the page of that number.",
  },
  {
    id: "whatsapp-activity",
    name: "WhatsApp activity",
    place: "Apps → All apps, the WhatsApp card, then Numbers, then a number, then the Activity tab (shown only while the WhatsApp preview is on)",
    does: "Lists what bots did with one number, the newest first: a message sent, a message unsent, or a chat that a bot or you handed over, each with its time. It shows no words and no names of chats.",
  },
  {
    id: "whatsapp-chats",
    name: "WhatsApp chats",
    place: "Apps → All apps, the WhatsApp card, then Numbers, then a number, then the Chats tab (shown only while the WhatsApp preview is on)",
    does: "Lists the chats of one number, with the chips All, Waiting for you, Groups and Channels. A row shows who handles the chat, what is unread, and a lock when it is private. A community is one folder. New messages show by themselves.",
  },
  {
    id: "whatsapp-older-messages",
    name: "Older messages of a WhatsApp chat",
    place: "Apps → All apps, the WhatsApp card, then Numbers, then a number, then Chats, then the top of one chat (Advanced, and only while the WhatsApp preview is on)",
    does: "Load older messages asks the phone for up to 50 messages from before the oldest one in Seira. The phone must be on and have internet. They start no bot and don't count as unread. A channel or a chat in Keep private has no button.",
  },
  {
    id: "whatsapp-chat-actions",
    name: "Answer, hand over or unsend in a WhatsApp chat",
    place: "Apps → All apps, the WhatsApp card, then Numbers, then a number, then Chats, then one chat (shown only while the WhatsApp preview is on)",
    does: "After you write from the phone, bots stay quiet in that chat for 30 minutes. A banner says until when, with Let bots answer now and Hand to… for another bot or department. Unsend deletes a bot message for everyone, for about two days.",
  },
  {
    id: "whatsapp-bot-tools",
    name: "Bots in WhatsApp",
    place: "Ask a bot that handles a WhatsApp number, in its own chat (only while the WhatsApp preview is on)",
    does: "A bot answers in the WhatsApp chats it handles, and there it reaches only that chat. When you ask in its own chat, it can also list, read and search its chats, send one message and hand a chat to another bot. New chats have a daily limit.",
    tools: ["whatsapp_reply", "whatsapp_send", "whatsapp_read", "whatsapp_handoff"],
  },
];

const FILLER = new Set(["seira", "the", "and", "for", "how", "what", "where", "does", "do", "is", "are", "my", "in", "of", "to", "me", "can", "you", "about", "mean", "meant"]);

function words(text: string): string[] {
  return [...new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 1 && !FILLER.has(word)).map((word) => (word.length > 3 ? word.replace(/s$/, "") : word)))];
}

function score(feature: AppFeature, query: string, queryWords: readonly string[]): number {
  const name = feature.name.toLowerCase();
  const place = feature.place.toLowerCase();
  const does = feature.does.toLowerCase();
  const tools = (feature.tools ?? []).join(" ");
  let total = name.includes(query) || feature.id === query ? 10 : 0;
  for (const word of queryWords) {
    if (name.includes(word) || feature.id.includes(word)) total += 5;
    if (place.includes(word)) total += 3;
    if (tools.includes(word)) total += 2;
    if (does.includes(word)) total += 1;
  }
  return total;
}

/** The features that best match `query`, highest score first, at most `limit`. With no usable words it returns every
 * feature in catalog order, so a bot can read the whole list. */
export function findAppFeatures(query: string, limit = 5): AppFeature[] {
  const queryWords = words(query);
  if (!queryWords.length) return [...APP_FEATURES];
  const phrase = queryWords.join(" ");
  return APP_FEATURES.map((feature) => ({ feature, score: score(feature, phrase, queryWords) }))
    .filter((hit) => hit.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((hit) => hit.feature);
}
