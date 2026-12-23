import { CodexSource } from "#codex";
import { OpenCodeSource } from "#opencode";
import { T3CodeSource, T3UsageReader } from "#t3code";
import streamDeck from "@elgato/streamdeck";
import { DeckController, type AgentDisplaySettings } from "#stream-deck";
import {
  Agent1,
  Agent2,
  Agent3,
  Agent4,
  Agent5,
  Agent6,
  Approve,
  Back,
  Decline,
  Dictation,
  Fast,
  Fork,
  Forward,
  NewTask,
  HostToggle,
  KeycapAddFiles,
  KeycapAddPhotos,
  KeycapApprove,
  KeycapArchive,
  KeycapBranch,
  KeycapBrowser,
  KeycapBug,
  KeycapCodex,
  KeycapDiff,
  KeycapDownload,
  KeycapGitCommit,
  KeycapLab,
  KeycapFast,
  KeycapMerge,
  KeycapNewTask,
  KeycapOpenAiDocs,
  KeycapOpenFolder,
  KeycapPin,
  KeycapPlay,
  KeycapPullRequest,
  KeycapReasoningDown,
  KeycapReasoningUp,
  KeycapReject,
  KeycapSettings,
  KeycapSideChat,
  KeycapSkills,
  KeycapSplit,
  KeycapTasks,
  KeycapTerminal,
  Plan,
  RateLimitReset,
  Reasoning,
  ReasoningDown,
  ReasoningUp,
  Send,
  Sidebar,
  UsageLimit,
  UsageOverview,
} from "#stream-deck";

const PARENT_CHECK_INTERVAL_MS = 5_000;
const initialParentPid = process.ppid;

const controller = new DeckController({
  codex: new CodexSource(
    (message) => streamDeck.logger.info(message),
    (message) => streamDeck.logger.warn(message),
  ),
  openCode: new OpenCodeSource((message) => streamDeck.logger.warn(message)),
  t3Code: new T3CodeSource((message) => streamDeck.logger.warn(message)),
  t3Usage: new T3UsageReader((message) => streamDeck.logger.warn(message)),
});

streamDeck.settings.onDidReceiveGlobalSettings<AgentDisplaySettings>((event) => {
  controller.setAgentDisplaySettings(event.settings);
});

for (const pluginAction of [
  new Agent1(controller),
  new Agent2(controller),
  new Agent3(controller),
  new Agent4(controller),
  new Agent5(controller),
  new Agent6(controller),
  new Fast(controller),
  new Approve(controller),
  new Decline(controller),
  new Fork(controller),
  new Dictation(controller),
  new Send(controller),
  new Plan(controller),
  new Reasoning(controller),
  new ReasoningDown(controller),
  new ReasoningUp(controller),
  new NewTask(controller),
  new HostToggle(controller),
  new UsageLimit(controller),
  new UsageOverview(controller),
  new RateLimitReset(controller),
  new Back(controller),
  new Forward(controller),
  new Sidebar(controller),
  new KeycapFast(controller),
  new KeycapApprove(controller),
  new KeycapReject(controller),
  new KeycapSplit(controller),
  new KeycapNewTask(controller),
  new KeycapReasoningUp(controller),
  new KeycapReasoningDown(controller),
  new KeycapCodex(controller),
  new KeycapBug(controller),
  new KeycapOpenAiDocs(controller),
  new KeycapTerminal(controller),
  new KeycapDownload(controller),
  new KeycapArchive(controller),
  new KeycapBrowser(controller),
  new KeycapPin(controller),
  new KeycapDiff(controller),
  new KeycapPlay(controller),
  new KeycapGitCommit(controller),
  new KeycapBranch(controller),
  new KeycapMerge(controller),
  new KeycapPullRequest(controller),
  new KeycapAddPhotos(controller),
  new KeycapLab(controller),
  new KeycapSideChat(controller),
  new KeycapTasks(controller),
  new KeycapSettings(controller),
  new KeycapOpenFolder(controller),
  new KeycapAddFiles(controller),
  new KeycapSkills(controller),
])
  streamDeck.actions.registerAction(pluginAction);

void streamDeck.connect().catch(() => streamDeck.logger.error("Stream Deck connection failed."));
void controller.start().catch((error) => streamDeck.logger.error(`Codex-Verbindung fehlgeschlagen: ${String(error)}`));

// A signal listener replaces Node's default termination, so the handler must exit itself.
let shuttingDown = false;
let parentWatch: NodeJS.Timeout | undefined;
function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(parentWatch);
  const timeout = setTimeout(() => process.exit(0), 2_000);
  timeout.unref();
  void Promise.resolve(controller.stop())
    .catch(() => undefined)
    .finally(() => {
      clearTimeout(timeout);
      process.exit(0);
    });
}
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);

/** POSIX re-parents an orphan; Windows keeps the old parent PID, so the process itself must be probed. */
function parentIsAlive(): boolean {
  if (process.ppid !== initialParentPid) return false;
  try {
    process.kill(initialParentPid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

// A crashed Stream Deck sends no signal, which would leave this process polling forever.
if (initialParentPid > 1) {
  parentWatch = setInterval(() => {
    if (!parentIsAlive()) shutdown();
  }, PARENT_CHECK_INTERVAL_MS);
  parentWatch.unref();
}
