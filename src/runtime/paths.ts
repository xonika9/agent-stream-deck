import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";

export type StateRoots = { target: string; legacy: string };

export function stateRoots(
  targetPlatform = process.platform,
  home = homedir(),
  localAppData = process.env.LOCALAPPDATA,
): StateRoots {
  if (targetPlatform === "darwin") {
    const parent = posix.join(home, "Library", "Application Support");
    return { target: posix.join(parent, "AgentDeck"), legacy: posix.join(parent, "CodexDeck") };
  }
  const parent = localAppData ?? win32.join(home, "AppData", "Local");
  return { target: win32.join(parent, "AgentDeck"), legacy: win32.join(parent, "CodexDeck") };
}

export function agentDeckStateRoot(
  targetPlatform = process.platform,
  home = homedir(),
  localAppData = process.env.LOCALAPPDATA,
): string {
  const { target, legacy } = stateRoots(targetPlatform, home, localAppData);
  return !existsSync(target) && existsSync(legacy) ? legacy : target;
}
