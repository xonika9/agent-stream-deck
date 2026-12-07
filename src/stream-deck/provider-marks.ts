import type { UsageSource } from "#agents";

export type ProviderMarkId = "chatgpt" | "claude" | "opencode" | "antigravity";

export type ProviderMark = {
  id: ProviderMarkId;
  title: string;
  body: string;
};

// Coloured provider badges in a 24x24 coordinate space: an OpenAI, Claude, OpenCode or Antigravity
// glyph in white or black on a coloured rounded square. The glyph outlines come from
// Lobe Icons (https://github.com/lobehub/lobe-icons, MIT licence, (c) LobeHub) and keep
// these colours in both themes. Trademarks belong to their owners; the plugin is
// unofficial and unendorsed.
const CHATGPT_BODY =
  '<rect x=".6" y=".6" width="22.8" height="22.8" rx="5.8" fill="#FFFFFF" stroke="#8A949C" stroke-width="1.2"/><g transform="translate(4 4) scale(.6667)"><path fill="#000000" d="M9.21 8.66v-2.26c0-.19.072-.333.238-.428l4.54-2.62c.619-.357 1.36-.523 2.12-.523 2.85 0 4.66 2.21 4.66 4.57 0 .167 0 .357-.024.547l-4.71-2.76a.797.797 0 00-.856 0l-5.97 3.47zm10.61 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.47 1.95-1.12a.433.433 0 01.476 0l4.54 2.62c1.31.76 2.19 2.38 2.19 3.95 0 1.81-1.07 3.47-2.76 4.16zM7.8 12.7l-1.95-1.14c-.167-.095-.239-.238-.239-.428V5.9c0-2.54 1.95-4.47 4.59-4.47 1 0 1.93.333 2.71.928L8.23 5.07c-.285.166-.428.404-.428.737v6.9zM12 15.13l-2.79-1.57v-3.33L12 8.66l2.79 1.57v3.33L12 15.13zm1.8 7.23c-1 0-1.93-.332-2.71-.927l4.69-2.71c.285-.166.428-.404.428-.737v-6.9l1.97 1.14c.167.095.238.238.238.428v5.23c0 2.54-1.97 4.47-4.61 4.47zm-5.64-5.3l-4.54-2.62c-1.31-.761-2.19-2.38-2.19-3.95A4.48 4.48 0 014.21 6.33v5.42c0 .333.143.571.428.738l5.95 3.45-1.95 1.12a.432.432 0 01-.476 0zm-.262 3.9c-2.69 0-4.66-2.02-4.66-4.52 0-.19.024-.38.047-.57l4.69 2.71c.286.167.571.167.856 0l5.97-3.45v2.26c0 .19-.07.333-.237.428l-4.54 2.62c-.619.357-1.36.523-2.12.523zm5.9 2.83a5.95 5.95 0 005.827-4.76C22.29 18.34 24 15.84 24 13.3c0-1.67-.713-3.28-2-4.45.119-.5.19-.999.19-1.5 0-3.4-2.76-5.95-5.95-5.95-.642 0-1.26.095-1.88.31A5.96 5.96 0 0010.205 0a5.95 5.95 0 00-5.83 4.76C1.71 5.45 0 7.95 0 10.49c0 1.67.713 3.28 2 4.45-.119.5-.19 1-.19 1.5 0 3.4 2.76 5.95 5.95 5.95.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.71z"></path></g>';

const CLAUDE_BODY =
  '<rect width="24" height="24" rx="6" fill="#D97757"/><g transform="translate(4 4) scale(.6667)"><path fill="#FFFFFF" d="M4.71 15.96l4.72-2.65.08-.23-.08-.128H9.2l-.79-.048-2.7-.073-2.34-.097-2.27-.122-.571-.121L0 11.78l.055-.352.48-.321.686.06 1.52.103 2.28.158 1.65.097 2.45.255h.389l.055-.157-.134-.098-.103-.097-2.36-1.6-2.55-1.69-1.34-.972-.724-.491-.364-.462-.158-1.01.656-.722.881.06.225.061.893.686 1.91 1.48 2.49 1.83.365.304.145-.103.019-.073-.164-.274-1.35-2.45-1.45-2.49-.644-1.03-.17-.619a2.97 2.97 0 01-.104-.729L6.28.134 6.7 0l.996.134.42.364.62 1.41 1 2.23 1.55 3.03.456.898.243.832.091.255h.158V9.01l.128-1.71.237-2.1.23-2.69.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.85-.559 2.9-.364 1.94h.212l.243-.242.985-1.31 1.65-2.06.73-.82.85-.904.547-.431h1.03l.76 1.13-.34 1.17-1.06 1.35-.881 1.14-1.26 1.7-.79 1.36.073.11.188-.02 2.86-.606 1.54-.28 1.84-.315.833.388.091.395-.328.807-1.97.486-2.31.462-3.44.813-.042.03.049.061 1.55.146.662.036h1.62l3.02.225.79.522.474.638-.079.485-1.22.62-1.64-.389-3.83-.91-1.31-.329h-.182v.11l1.09 1.07 2.01 1.81 2.51 2.33.127.578-.322.455-.34-.049-2.21-1.66-.851-.747-1.93-1.62h-.128v.17l.444.649 2.35 3.52.122 1.08-.17.353-.608.213-.668-.122-1.37-1.93-1.42-2.17-1.14-1.94-.14.08-.674 7.25-.316.37-.729.28-.607-.461-.322-.747.322-1.48.389-1.92.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.43 1.97-2.18 2.94-1.73 1.84-.414.164-.717-.37.067-.662.401-.589 2.39-3.04 1.44-1.88.93-1.09-.006-.158h-.055L4.13 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.91-1.31-.006.006z" fill-rule="nonzero"></path></g>';

const OPENCODE_BODY =
  '<rect width="24" height="24" rx="6" fill="#15202A"/><g transform="translate(4 4) scale(.6667)"><path fill="#FFFFFF" d="M16 6H8v12h8V6zm4 16H4V2h16v20z"></path></g>';

const ANTIGRAVITY_BODY =
  '<rect width="24" height="24" rx="6" fill="#3186FF"/><g transform="translate(4 4) scale(.6667)"><path fill="#FFFFFF" d="M21.75 22.61c1.34 1 3.35.335 1.51-1.51C17.73 15.74 18.9 1 12.04 1 5.17 1 6.34 15.74.815 21.1c-2.01 2.01.167 2.51 1.51 1.51 5.19-3.52 4.86-9.71 9.71-9.71 4.86 0 4.52 6.2 9.71 9.71z"></path></g>';

export const PROVIDER_MARKS: Record<ProviderMarkId, ProviderMark> = {
  chatgpt: {
    id: "chatgpt",
    title: "ChatGPT",
    body: CHATGPT_BODY,
  },
  claude: {
    id: "claude",
    title: "Claude",
    body: CLAUDE_BODY,
  },
  opencode: {
    id: "opencode",
    title: "OpenCode",
    body: OPENCODE_BODY,
  },
  antigravity: {
    id: "antigravity",
    title: "Antigravity",
    body: ANTIGRAVITY_BODY,
  },
};

export function providerMarkForSource(source: UsageSource | undefined): ProviderMark | undefined {
  if (source === "t3-codex") return PROVIDER_MARKS.chatgpt;
  if (source === "t3-claude") return PROVIDER_MARKS.claude;
  if (source === "t3-opencode") return PROVIDER_MARKS.opencode;
  if (source === "t3-antigravity") return PROVIDER_MARKS.antigravity;
  return undefined;
}

// Codex sources without a T3 connection (codex-auto, codex-bar, codex-app) stay unmarked.
export function renderProviderMark(mark: ProviderMark, x: number, y: number, size: number): string {
  // Stream Deck's key renderer drops nested <svg> elements, so the badge is a scaled group.
  return `<g data-provider-mark="${mark.id}" transform="translate(${x} ${y}) scale(${(size / 24).toFixed(4)})">${mark.body}</g>`;
}
