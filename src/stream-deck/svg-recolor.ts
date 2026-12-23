const PAINT_PROPERTIES = new Set(["fill", "stroke", "color", "stop-color", "flood-color", "lighting-color"]);
export const MONOCHROME_PAINT = /^(?:currentColor|black|white|#(?:000000|000|ffffff|fff))$/i;

export function findMarkupTagEnd(markup: string, start: number): number {
  let quote = "";
  for (let index = start; index < markup.length; index++) {
    const character = markup[index]!;
    if (quote) {
      if (character === quote) quote = "";
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (character === ">") {
      return index;
    }
  }
  return -1;
}

function recolorPaint(value: string, glyphColor: string): string {
  return MONOCHROME_PAINT.test(value.trim()) ? glyphColor : value;
}

function recolorStyle(style: string, glyphColor: string): string {
  return style
    .split(";")
    .map((declaration) => {
      const colon = declaration.indexOf(":");
      if (colon < 0) return declaration;
      if (!PAINT_PROPERTIES.has(declaration.slice(0, colon).trim().toLowerCase())) return declaration;
      const match = /^(\s*)([\s\S]*?)(\s*)$/.exec(declaration.slice(colon + 1))!;
      const value = match[2]!;
      const important = /^([\s\S]*?)(\s*!important)$/i.exec(value);
      const recolored = important
        ? `${recolorPaint(important[1]!, glyphColor)}${important[2]}`
        : recolorPaint(value, glyphColor);
      return `${declaration.slice(0, colon + 1)}${match[1]!}${recolored}${match[3]!}`;
    })
    .join(";");
}

function recolorAttributeValue(name: string, value: string, glyphColor: string): string {
  const lowerName = name.toLowerCase();
  if (lowerName === "style") return recolorStyle(value, glyphColor);
  return PAINT_PROPERTIES.has(lowerName) ? recolorPaint(value, glyphColor) : value;
}

function recolorTagAttributes(tag: string, glyphColor: string): string {
  let index = 1;
  while (index < tag.length && !/[\s/>]/.test(tag[index]!)) index++;
  let output = tag.slice(0, index);
  while (index < tag.length) {
    const character = tag[index]!;
    if (character === ">" || character === "/") return output + tag.slice(index);
    if (/\s/.test(character)) {
      output += character;
      index++;
      continue;
    }
    const nameStart = index;
    while (index < tag.length && !/[\s=/>]/.test(tag[index]!)) index++;
    const name = tag.slice(nameStart, index);
    output += name;
    const spaceStart = index;
    while (index < tag.length && /\s/.test(tag[index]!)) index++;
    output += tag.slice(spaceStart, index);
    if (tag[index] !== "=") continue;
    output += "=";
    index++;
    const valueSpaceStart = index;
    while (index < tag.length && /\s/.test(tag[index]!)) index++;
    output += tag.slice(valueSpaceStart, index);
    const quote = tag[index];
    if (quote !== '"' && quote !== "'") {
      const valueStart = index;
      while (index < tag.length && !/[\s/>]/.test(tag[index]!)) index++;
      output += recolorAttributeValue(name, tag.slice(valueStart, index), glyphColor);
      continue;
    }
    index++;
    const valueStart = index;
    while (index < tag.length && tag[index] !== quote) index++;
    output += `${quote}${recolorAttributeValue(name, tag.slice(valueStart, index), glyphColor)}`;
    if (tag[index] === quote) {
      output += quote;
      index++;
    }
  }
  return output;
}

function rawMarkupTerminator(markup: string, start: number): { terminator: string; openingLength: number } | undefined {
  for (const [opening, terminator] of [
    ["<!--", "-->"],
    ["<![CDATA[", "]]>"],
    ["<?", "?>"],
  ] as const) {
    if (markup.startsWith(opening, start)) return { terminator, openingLength: opening.length };
  }
  return undefined;
}

function recolorStyleBlock(css: string, glyphColor: string): string {
  return css.replace(/\{([^{}]*)\}/g, (_match, declarations: string) => `{${recolorStyle(declarations, glyphColor)}}`);
}

export function recolorPaintMarkup(markup: string, glyphColor: string): string {
  let output = "";
  let index = 0;
  while (index < markup.length) {
    const tagStart = markup.indexOf("<", index);
    if (tagStart < 0) return output + markup.slice(index);
    output += markup.slice(index, tagStart);
    const raw = rawMarkupTerminator(markup, tagStart);
    if (raw) {
      const end = markup.indexOf(raw.terminator, tagStart + raw.openingLength);
      if (end < 0) return output + markup.slice(tagStart);
      output += markup.slice(tagStart, end + raw.terminator.length);
      index = end + raw.terminator.length;
      continue;
    }
    const tagEnd = findMarkupTagEnd(markup, tagStart + 1);
    if (tagEnd < 0) return output + markup.slice(tagStart);
    const tag = markup.slice(tagStart, tagEnd + 1);
    output += tag.startsWith("<!") ? tag : recolorTagAttributes(tag, glyphColor);
    index = tagEnd + 1;
    if (/^<style(?:\s|>)/i.test(tag) && !/\/>\s*$/.test(tag)) {
      const closeMatch = /<\/style\s*>/i.exec(markup.slice(index));
      if (!closeMatch) return output + recolorStyleBlock(markup.slice(index), glyphColor);
      output += recolorStyleBlock(markup.slice(index, index + closeMatch.index), glyphColor);
      output += closeMatch[0];
      index += closeMatch.index + closeMatch[0].length;
    }
  }
  return output;
}
