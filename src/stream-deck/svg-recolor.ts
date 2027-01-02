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

function findMarkupDeclarationEnd(markup: string, start: number): number {
  let quote = "";
  let bracketDepth = 0;
  let index = start + 2;
  while (index < markup.length) {
    const character = markup[index]!;
    if (quote) {
      if (character === quote) quote = "";
      index++;
      continue;
    }
    if (markup.startsWith("<!--", index)) {
      const end = markup.indexOf("-->", index + 4);
      if (end < 0) return -1;
      index = end + 3;
      continue;
    }
    if (markup.startsWith("<?", index)) {
      const end = markup.indexOf("?>", index + 2);
      if (end < 0) return -1;
      index = end + 2;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      index++;
      continue;
    }
    if (character === "[") {
      bracketDepth++;
      index++;
      continue;
    }
    if (character === "]") {
      if (bracketDepth > 0) bracketDepth--;
      index++;
      continue;
    }
    if (character === ">" && bracketDepth === 0) {
      return index;
    }
    index++;
  }
  return -1;
}

const STRIPPED_ELEMENTS = new Set(["script", "foreignobject", "handler"]);
const RESTRICTED_HREF_ELEMENTS = new Set(["image", "feimage", "use"]);
const SMIL_ELEMENTS = new Set(["set", "animate", "animatecolor", "animatemotion", "animatetransform"]);
const SMIL_VALUE_ATTRIBUTES = new Set(["from", "to", "by", "values"]);
const NAMED_CHARACTER_REFERENCES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  colon: ":",
  tab: "\t",
  newline: "\n",
};
const SAFE_DATA_IMAGE_HREF = /^data:image\/(?:png|jpeg|jpg|gif|webp|avif|bmp|x-icon)[;,]/;
const DANGEROUS_CSS_PROPERTIES = new Set(["behavior", "-moz-binding", "-o-link", "-o-link-source"]);
const DANGEROUS_CSS_FUNCTIONS = new Set(["expression", "image", "image-set", "-webkit-image-set", "-moz-image-set"]);
const URL_CSS_FUNCTIONS = new Set(["url", "src"]);
const CSS_URL_ATTRIBUTES = new Set([
  "fill",
  "stroke",
  "filter",
  "clip-path",
  "mask",
  "marker",
  "marker-start",
  "marker-mid",
  "marker-end",
  "cursor",
]);
const MAX_CSS_NESTING_DEPTH = 64;

function isControlOrWhitespace(character: string): boolean {
  const code = character.charCodeAt(0);
  return code <= 0x20 || code === 0x7f || /\s/.test(character);
}

function decodeXmlCharacterReferences(value: string): string {
  return value.replace(/&(?:#(?:x([0-9a-f]+)|(\d+));?|([a-z]+);)/gi, (match, hex, dec, named) => {
    if (hex || dec) {
      const codePoint = Number.parseInt(hex ?? dec, hex ? 16 : 10);
      if (!Number.isSafeInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return "\uFFFD";
      return String.fromCodePoint(codePoint);
    }
    return NAMED_CHARACTER_REFERENCES[String(named).toLowerCase()] ?? match;
  });
}

function stripControlAndWhitespace(value: string): string {
  let result = "";
  for (let index = 0; index < value.length; index++) {
    const character = value[index]!;
    if (!isControlOrWhitespace(character)) result += character;
  }
  return result;
}

function isDangerousHref(value: string, restrictExternal = false): boolean {
  const normalized = stripControlAndWhitespace(decodeXmlCharacterReferences(value)).toLowerCase();
  if (
    normalized.startsWith("javascript:") ||
    normalized.startsWith("vbscript:") ||
    normalized.startsWith("livescript:")
  ) {
    return true;
  }
  if (normalized.startsWith("data:")) {
    return !SAFE_DATA_IMAGE_HREF.test(normalized);
  }
  if (restrictExternal) {
    return !normalized.startsWith("#");
  }
  return false;
}

function isCssNewline(character: string): boolean {
  return character === "\n" || character === "\r" || character === "\f";
}

function consumeCssEscape(css: string, start: number, inString: boolean): { decoded: string; next: number } {
  if (start + 1 >= css.length) return { decoded: "\uFFFD", next: css.length };
  const nextChar = css[start + 1]!;
  if (inString && isCssNewline(nextChar)) {
    const next = nextChar === "\r" && css[start + 2] === "\n" ? start + 3 : start + 2;
    return { decoded: "", next };
  }
  if (/[0-9a-f]/i.test(nextChar)) {
    let end = start + 1;
    while (end < css.length && end < start + 7 && /[0-9a-f]/i.test(css[end]!)) end++;
    const codePoint = Number.parseInt(css.slice(start + 1, end), 16);
    if (end < css.length && (css[end] === " " || css[end] === "\t" || isCssNewline(css[end]!))) {
      end += css[end] === "\r" && css[end + 1] === "\n" ? 2 : 1;
    }
    const decoded =
      codePoint === 0 || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)
        ? "\uFFFD"
        : String.fromCodePoint(codePoint);
    return { decoded, next: end };
  }
  return { decoded: nextChar, next: start + 2 };
}

function decodeCssEscapes(text: string, inString: boolean): string {
  let result = "";
  let index = 0;
  while (index < text.length) {
    if (text[index] === "\\") {
      const escaped = consumeCssEscape(text, index, inString);
      result += escaped.decoded;
      index = escaped.next;
      continue;
    }
    result += text[index]!;
    index++;
  }
  return result;
}

function scanClosedCssString(css: string, start: number): { end: number; closed: boolean } {
  const quote = css[start]!;
  let index = start + 1;
  while (index < css.length) {
    const character = css[index]!;
    if (character === "\\") {
      index += css[index + 1] === "\r" && css[index + 2] === "\n" ? 3 : 2;
      continue;
    }
    if (character === quote) return { end: index + 1, closed: true };
    if (isCssNewline(character)) return { end: index, closed: false };
    index++;
  }
  return { end: css.length, closed: false };
}

function scanCssString(css: string, start: number): number {
  return scanClosedCssString(css, start).end;
}

function stripCssComments(css: string): string {
  let output = "";
  let index = 0;
  while (index < css.length) {
    const character = css[index]!;
    if (character === '"' || character === "'") {
      const end = scanCssString(css, index);
      output += css.slice(index, end);
      index = end;
      continue;
    }
    if (character === "\\" && index + 1 < css.length) {
      output += css.slice(index, index + 2);
      index += 2;
      continue;
    }
    if (character === "/" && css[index + 1] === "*") {
      const end = css.indexOf("*/", index + 2);
      if (end < 0) return output;
      index = end + 2;
      continue;
    }
    output += character;
    index++;
  }
  return output;
}

function isCssIdentStart(css: string, index: number): boolean {
  const character = css[index];
  if (!character) return false;
  if (character === "\\") return index + 1 < css.length && !isCssNewline(css[index + 1]!);
  return /[A-Za-z_-]/.test(character) || character.charCodeAt(0) >= 0x80;
}

function scanCssIdent(css: string, start: number): number {
  let index = start;
  while (index < css.length) {
    const character = css[index]!;
    if (character === "\\") {
      if (index + 1 >= css.length || isCssNewline(css[index + 1]!)) break;
      index = consumeCssEscape(css, index, false).next;
      continue;
    }
    if (/[A-Za-z0-9_-]/.test(character) || character.charCodeAt(0) >= 0x80) {
      index++;
      continue;
    }
    break;
  }
  return index;
}

function isSafeCssFragment(target: string): boolean {
  if (!target.startsWith("#") || target.length < 2) return false;
  for (let index = 1; index < target.length; index++) {
    const character = target[index]!;
    if (isControlOrWhitespace(character) || `"'()<>\\`.includes(character)) return false;
  }
  return true;
}

function isSafeCssUrlArg(rawArgs: string): boolean {
  const trimmed = rawArgs.trim();
  if (!trimmed) return false;
  const first = trimmed[0]!;
  if (first === '"' || first === "'") {
    const end = scanCssString(trimmed, 0);
    if (end !== trimmed.length || end < 2 || trimmed[end - 1] !== first) return false;
    return isSafeCssFragment(decodeCssEscapes(trimmed.slice(1, end - 1), true));
  }
  let index = 0;
  while (index < trimmed.length) {
    const character = trimmed[index]!;
    if (character === "\\") {
      if (index + 1 >= trimmed.length || isCssNewline(trimmed[index + 1]!)) return false;
      index = consumeCssEscape(trimmed, index, false).next;
      continue;
    }
    if (isControlOrWhitespace(character) || `"'()`.includes(character)) return false;
    index++;
  }
  return isSafeCssFragment(decodeCssEscapes(trimmed, false));
}

function scanBalancedParen(css: string, openIndex: number): number {
  let depth = 1;
  let index = openIndex + 1;
  while (index < css.length) {
    const character = css[index]!;
    if (character === '"' || character === "'") {
      index = scanCssString(css, index);
      continue;
    }
    if (character === "\\") {
      index += 2;
      continue;
    }
    if (character === "(") depth++;
    else if (character === ")") {
      depth--;
      if (depth === 0) return index;
    }
    index++;
  }
  return -1;
}

function scanBalancedBrace(css: string, openIndex: number): number {
  let depth = 1;
  let index = openIndex + 1;
  while (index < css.length) {
    const character = css[index]!;
    if (character === '"' || character === "'") {
      index = scanCssString(css, index);
      continue;
    }
    if (character === "\\") {
      index += 2;
      continue;
    }
    if (character === "{") depth++;
    else if (character === "}") {
      depth--;
      if (depth === 0) return index;
    }
    index++;
  }
  return -1;
}

function containsDangerousCssValue(value: string, depth = 0): boolean {
  if (depth > MAX_CSS_NESTING_DEPTH) return true;
  let index = 0;
  while (index < value.length) {
    const character = value[index]!;
    if (character === '"' || character === "'") {
      index = scanCssString(value, index);
      continue;
    }
    if (isCssIdentStart(value, index)) {
      const identEnd = scanCssIdent(value, index);
      let parenIndex = identEnd;
      while (parenIndex < value.length && /\s/.test(value[parenIndex]!)) parenIndex++;
      if (value[parenIndex] === "(") {
        const fnName = decodeCssEscapes(value.slice(index, identEnd), false).toLowerCase();
        const closeParen = scanBalancedParen(value, parenIndex);
        const args = closeParen < 0 ? value.slice(parenIndex + 1) : value.slice(parenIndex + 1, closeParen);
        if (DANGEROUS_CSS_FUNCTIONS.has(fnName)) return true;
        if (URL_CSS_FUNCTIONS.has(fnName)) {
          if (closeParen < 0 || !isSafeCssUrlArg(args)) return true;
        } else if (containsDangerousCssValue(args, depth + 1)) {
          return true;
        }
        index = closeParen < 0 ? value.length : closeParen + 1;
        continue;
      }
      index = identEnd;
      continue;
    }
    index++;
  }
  return false;
}

function atRuleName(prelude: string): string | undefined {
  const trimmed = prelude.trimStart();
  if (!trimmed.startsWith("@")) return undefined;
  const end = scanCssIdent(trimmed, 1);
  if (end <= 1) return "";
  return decodeCssEscapes(trimmed.slice(1, end), false).toLowerCase();
}

function findTopLevelColon(declaration: string): number {
  let parenDepth = 0;
  let bracketDepth = 0;
  let index = 0;
  while (index < declaration.length) {
    const character = declaration[index]!;
    if (character === '"' || character === "'") {
      index = scanCssString(declaration, index);
      continue;
    }
    if (character === "\\") {
      index += 2;
      continue;
    }
    if (character === "(") parenDepth++;
    else if (character === ")" && parenDepth > 0) parenDepth--;
    else if (character === "[") bracketDepth++;
    else if (character === "]" && bracketDepth > 0) bracketDepth--;
    else if (character === ":" && parenDepth === 0 && bracketDepth === 0) return index;
    index++;
  }
  return -1;
}

function isDangerousCssDeclaration(declaration: string): boolean {
  const colon = findTopLevelColon(declaration);
  if (colon >= 0) {
    const property = decodeCssEscapes(declaration.slice(0, colon), false).trim().toLowerCase();
    if (DANGEROUS_CSS_PROPERTIES.has(property)) return true;
    return containsDangerousCssValue(declaration.slice(colon + 1));
  }
  return containsDangerousCssValue(declaration);
}

function scanCssStatementEnd(css: string, start: number, allowBlocks: boolean): number {
  let index = start;
  let parenDepth = 0;
  let bracketDepth = 0;
  while (index < css.length) {
    const character = css[index]!;
    if (character === '"' || character === "'") {
      index = scanCssString(css, index);
      continue;
    }
    if (character === "\\") {
      index += 2;
      continue;
    }
    if (character === "(") parenDepth++;
    else if (character === ")" && parenDepth > 0) parenDepth--;
    else if (character === "[") bracketDepth++;
    else if (character === "]" && bracketDepth > 0) bracketDepth--;
    else if (parenDepth === 0 && bracketDepth === 0) {
      if (character === ";" || (allowBlocks && (character === "{" || character === "}"))) {
        return index;
      }
    }
    index++;
  }
  return index;
}

function sanitizeCssBlock(css: string, allowBlocks: boolean, depth = 0): string {
  if (depth > MAX_CSS_NESTING_DEPTH) return "";
  let output = "";
  let index = 0;
  while (index < css.length) {
    const itemStart = index;
    index = scanCssStatementEnd(css, index, allowBlocks);
    const found = css[index] ?? "";
    if (found === "{") {
      const prelude = css.slice(itemStart, index);
      const closeBrace = scanBalancedBrace(css, index);
      const body = closeBrace < 0 ? css.slice(index + 1) : css.slice(index + 1, closeBrace);
      index = closeBrace < 0 ? css.length : closeBrace + 1;
      const atName = atRuleName(prelude);
      if (atName === "import" || containsDangerousCssValue(prelude)) continue;
      output += `${prelude}{${sanitizeCssBlock(body, true, depth + 1)}${closeBrace < 0 ? "" : "}"}`;
      continue;
    }
    const statement = css.slice(itemStart, index);
    const terminator = found === ";" ? ";" : "";
    if (found === ";" || found === "}") index++;
    if (!statement.trim()) {
      if (!terminator) output += statement;
      continue;
    }
    const atName = atRuleName(statement);
    if (atName !== undefined) {
      if (allowBlocks && atName !== "import" && !containsDangerousCssValue(statement)) {
        output += statement + terminator;
      }
      continue;
    }
    if (!isDangerousCssDeclaration(statement)) {
      output += statement + terminator;
    }
  }
  return output;
}

function extractStyleText(body: string): string {
  let output = "";
  let index = 0;
  let commentStart = body.indexOf("<!--");
  let cdataStart = body.indexOf("<![CDATA[");
  while (index < body.length) {
    if (commentStart >= 0 && commentStart < index) commentStart = body.indexOf("<!--", index);
    if (cdataStart >= 0 && cdataStart < index) cdataStart = body.indexOf("<![CDATA[", index);
    const nextSpecial =
      commentStart < 0 ? cdataStart : cdataStart < 0 ? commentStart : Math.min(commentStart, cdataStart);
    if (nextSpecial < 0) return output + decodeXmlCharacterReferences(body.slice(index));
    output += decodeXmlCharacterReferences(body.slice(index, nextSpecial));
    if (nextSpecial === commentStart) {
      const commentEnd = body.indexOf("-->", nextSpecial + 4);
      if (commentEnd < 0) return output;
      index = commentEnd + 3;
    } else {
      const cdataEnd = body.indexOf("]]>", nextSpecial + 9);
      if (cdataEnd < 0) return output + body.slice(nextSpecial + 9);
      output += body.slice(nextSpecial + 9, cdataEnd);
      index = cdataEnd + 3;
    }
  }
  return output;
}

function escapeStyleXmlText(css: string): string {
  return css.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/]]>/g, "]]&gt;");
}

function sanitizeStyleElementBody(body: string): string {
  const logical = extractStyleText(body);
  return escapeStyleXmlText(sanitizeCssBlock(stripCssComments(logical), true));
}

function escapeAttributeValue(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sanitizeStyleAttributeValue(value: string, quote: string, quotedValue: string): string | undefined {
  const decoded = decodeXmlCharacterReferences(value);
  const sanitized = sanitizeCssBlock(stripCssComments(decoded), false);
  if (sanitized.trim().length === 0 && value.trim().length > 0) return undefined;
  if (decoded === value && sanitized === value) return quotedValue;
  const delimiter = quote === "'" || quote === '"' ? quote : '"';
  return `${delimiter}${escapeAttributeValue(sanitized)}${delimiter}`;
}

function markupTagName(tag: string): string {
  const match = /^<\s*\/?\s*([A-Za-z][\w:.-]*)/.exec(tag);
  return match?.[1]?.toLowerCase() ?? "";
}

function markupLocalName(name: string): string {
  const colon = name.lastIndexOf(":");
  return colon < 0 ? name : name.slice(colon + 1);
}

function markupTagIsClosing(tag: string): boolean {
  return /^<\s*\//.test(tag);
}

function markupTagIsSelfClosing(tag: string): boolean {
  return /\/\s*>$/.test(tag);
}

function dangerousAttribute(name: string, value: string, restrictExternalHref = false): boolean {
  const lower = name.toLowerCase();
  if (lower.startsWith("on")) return true;
  if (lower === "href" || lower.endsWith(":href")) return isDangerousHref(value, restrictExternalHref);
  if (CSS_URL_ATTRIBUTES.has(lower)) {
    return containsDangerousCssValue(stripCssComments(decodeXmlCharacterReferences(value)));
  }
  return false;
}

function sanitizeTagAttributes(tag: string): string {
  const restrictExternalHref = RESTRICTED_HREF_ELEMENTS.has(markupLocalName(markupTagName(tag)));
  let index = 1;
  while (index < tag.length && !/[\s/>]/.test(tag[index]!)) index++;
  let output = tag.slice(0, index);
  let pendingWhitespace = "";
  while (index < tag.length) {
    const character = tag[index]!;
    if (character === ">" || character === "/") return output + pendingWhitespace + tag.slice(index);
    if (/\s/.test(character)) {
      pendingWhitespace += character;
      index++;
      continue;
    }
    const nameStart = index;
    while (index < tag.length && !/[\s=/>]/.test(tag[index]!)) index++;
    const name = tag.slice(nameStart, index);
    let afterName = "";
    while (index < tag.length && /\s/.test(tag[index]!)) {
      afterName += tag[index];
      index++;
    }
    if (tag[index] !== "=") {
      if (!name.toLowerCase().startsWith("on")) output += pendingWhitespace + name;
      pendingWhitespace = afterName;
      continue;
    }
    index++;
    let afterEquals = "";
    while (index < tag.length && /\s/.test(tag[index]!)) {
      afterEquals += tag[index];
      index++;
    }
    let value = "";
    let quote = "";
    let quotedValue = "";
    if (tag[index] === '"' || tag[index] === "'") {
      quote = tag[index]!;
      index++;
      const valueStart = index;
      while (index < tag.length && tag[index] !== quote) index++;
      value = tag.slice(valueStart, index);
      if (tag[index] === quote) {
        quotedValue = `${quote}${value}${quote}`;
        index++;
      } else {
        quotedValue = `${quote}${value}`;
      }
    } else {
      const valueStart = index;
      while (index < tag.length && !/[\s/>]/.test(tag[index]!)) index++;
      value = tag.slice(valueStart, index);
      quotedValue = value;
    }
    if (name.toLowerCase() === "style") {
      const sanitizedStyle = sanitizeStyleAttributeValue(value, quote, quotedValue);
      if (sanitizedStyle !== undefined) {
        output += `${pendingWhitespace}${name}${afterName}=${afterEquals}${sanitizedStyle}`;
      }
    } else if (!dangerousAttribute(name, value, restrictExternalHref)) {
      output += `${pendingWhitespace}${name}${afterName}=${afterEquals}${quotedValue}`;
    }
    pendingWhitespace = "";
  }
  return output;
}

function isDangerousSmilTarget(rawTarget: string): boolean {
  const decoded = decodeXmlCharacterReferences(rawTarget);
  const normalized = stripControlAndWhitespace(decoded).toLowerCase();
  const local = markupLocalName(normalized);
  if (normalized.startsWith("on") || local.startsWith("on")) return true;
  if (normalized === "href" || local === "href") return true;
  if (normalized === "style" || local === "style") return true;
  const cssNormalized = stripControlAndWhitespace(decodeCssEscapes(stripCssComments(decoded), false)).toLowerCase();
  return DANGEROUS_CSS_PROPERTIES.has(normalized) || DANGEROUS_CSS_PROPERTIES.has(cssNormalized);
}

function isDangerousSmilValue(rawValue: string, splitList: boolean): boolean {
  const decoded = decodeXmlCharacterReferences(rawValue);
  const candidates = splitList ? [decoded, ...decoded.split(";")] : [decoded];
  for (const candidate of candidates) {
    if (isDangerousHref(candidate)) return true;
    if (containsDangerousCssValue(stripCssComments(candidate))) return true;
  }
  return false;
}

function isDangerousSmilTag(tag: string): boolean {
  let index = 1;
  while (index < tag.length && /\s/.test(tag[index]!)) index++;
  while (index < tag.length && !/[\s/>]/.test(tag[index]!)) index++;
  while (index < tag.length) {
    const character = tag[index]!;
    if (character === ">" || character === "/") return false;
    if (/\s/.test(character)) {
      index++;
      continue;
    }
    const nameStart = index;
    while (index < tag.length && !/[\s=/>]/.test(tag[index]!)) index++;
    const lowerName = tag.slice(nameStart, index).toLowerCase();
    while (index < tag.length && /\s/.test(tag[index]!)) index++;
    if (tag[index] !== "=") continue;
    index++;
    while (index < tag.length && /\s/.test(tag[index]!)) index++;
    let value = "";
    const quote = tag[index];
    if (quote === '"' || quote === "'") {
      index++;
      const valueStart = index;
      while (index < tag.length && tag[index] !== quote) index++;
      value = tag.slice(valueStart, index);
      if (tag[index] === quote) index++;
    } else {
      const valueStart = index;
      while (index < tag.length && !/[\s/>]/.test(tag[index]!)) index++;
      value = tag.slice(valueStart, index);
    }
    if (lowerName === "attributename" && isDangerousSmilTarget(value)) return true;
    if (SMIL_VALUE_ATTRIBUTES.has(lowerName) && isDangerousSmilValue(value, lowerName === "values")) return true;
  }
  return false;
}

function findStyleCloseXmlOnly(
  markup: string,
  start: number,
  name: string,
): { bodyEnd: number; closeEnd: number } | undefined {
  const closeTag = /<\s*\/\s*([A-Za-z][\w:.-]*)\s*>/y;
  let index = start;
  while (index < markup.length) {
    const tagStart = markup.indexOf("<", index);
    if (tagStart < 0) return undefined;
    const raw = rawMarkupTerminator(markup, tagStart);
    if (raw) {
      const end = markup.indexOf(raw.terminator, tagStart + raw.openingLength);
      if (end < 0) return undefined;
      index = end + raw.terminator.length;
      continue;
    }
    closeTag.lastIndex = tagStart;
    const closeMatch = closeTag.exec(markup);
    if (closeMatch && closeMatch[1]!.toLowerCase() === name) {
      return { bodyEnd: tagStart, closeEnd: tagStart + closeMatch[0].length };
    }
    index = tagStart + 1;
  }
  return undefined;
}

function findStyleClose(
  markup: string,
  start: number,
  name: string,
): { bodyEnd: number; closeEnd: number } | undefined {
  const closeTag = /<\s*\/\s*([A-Za-z][\w:.-]*)\s*>/y;
  let index = start;
  let noMoreCommentClose = false;
  let unclosedDoubleQuoteUntil = 0;
  let unclosedSingleQuoteUntil = 0;
  while (index < markup.length) {
    const character = markup[index]!;
    if (character === "/" && markup[index + 1] === "*") {
      if (!noMoreCommentClose) {
        const commentEnd = markup.indexOf("*/", index + 2);
        if (commentEnd >= 0) {
          index = commentEnd + 2;
          continue;
        }
        noMoreCommentClose = true;
      }
      index += 2;
      continue;
    }
    if (character === '"' || character === "'") {
      const unclosedUntil = character === '"' ? unclosedDoubleQuoteUntil : unclosedSingleQuoteUntil;
      if (index >= unclosedUntil) {
        const scanned = scanClosedCssString(markup, index);
        if (scanned.closed) {
          index = scanned.end;
          continue;
        }
        if (character === '"') unclosedDoubleQuoteUntil = scanned.end;
        else unclosedSingleQuoteUntil = scanned.end;
      }
      index++;
      continue;
    }
    if (character === "<") {
      const raw = rawMarkupTerminator(markup, index);
      if (raw) {
        const end = markup.indexOf(raw.terminator, index + raw.openingLength);
        if (end < 0) return undefined;
        index = end + raw.terminator.length;
        continue;
      }
      closeTag.lastIndex = index;
      const closeMatch = closeTag.exec(markup);
      if (closeMatch && closeMatch[1]!.toLowerCase() === name) {
        return { bodyEnd: index, closeEnd: index + closeMatch[0].length };
      }
    }
    index++;
  }
  return findStyleCloseXmlOnly(markup, start, name);
}

function skipStrippedElement(markup: string, start: number, name: string): number | undefined {
  let depth = 1;
  let index = start;
  while (index < markup.length) {
    const tagStart = markup.indexOf("<", index);
    if (tagStart < 0) return undefined;
    const raw = rawMarkupTerminator(markup, tagStart);
    if (raw) {
      const end = markup.indexOf(raw.terminator, tagStart + raw.openingLength);
      if (end < 0) return undefined;
      index = end + raw.terminator.length;
      continue;
    }
    const tagEnd = findMarkupTagEnd(markup, tagStart + 1);
    if (tagEnd < 0) return undefined;
    const tag = markup.slice(tagStart, tagEnd + 1);
    if (markupTagName(tag) === name) {
      if (markupTagIsClosing(tag)) {
        depth--;
        if (depth === 0) return tagEnd + 1;
      } else if (!markupTagIsSelfClosing(tag)) {
        depth++;
      }
    }
    index = tagEnd + 1;
  }
  return undefined;
}

export function sanitizeSvgMarkup(markup: string): string {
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
    if (markup.startsWith("<!", tagStart)) {
      const declEnd = findMarkupDeclarationEnd(markup, tagStart);
      if (declEnd < 0) return output;
      index = declEnd + 1;
      continue;
    }
    const tagEnd = findMarkupTagEnd(markup, tagStart + 1);
    if (tagEnd < 0) return output + markup.slice(tagStart);
    const tag = markup.slice(tagStart, tagEnd + 1);
    const name = markupTagName(tag);
    const localName = markupLocalName(name);
    const stripElement =
      STRIPPED_ELEMENTS.has(localName) ||
      (SMIL_ELEMENTS.has(localName) && !markupTagIsClosing(tag) && isDangerousSmilTag(tag));
    if (stripElement) {
      index = tagEnd + 1;
      if (!markupTagIsClosing(tag) && !markupTagIsSelfClosing(tag)) {
        const end = skipStrippedElement(markup, index, name);
        if (end === undefined) return output;
        index = end;
      }
      continue;
    }
    const opening = sanitizeTagAttributes(tag);
    index = tagEnd + 1;
    if (localName === "style" && !markupTagIsClosing(tag) && !markupTagIsSelfClosing(tag)) {
      const close = findStyleClose(markup, index, name);
      if (!close) {
        output += opening + sanitizeStyleElementBody(markup.slice(index));
        return output;
      }
      output +=
        opening +
        sanitizeStyleElementBody(markup.slice(index, close.bodyEnd)) +
        markup.slice(close.bodyEnd, close.closeEnd);
      index = close.closeEnd;
      continue;
    }
    output += opening;
  }
  return output;
}

export interface ExtractedRootSvg {
  rootAttributes: string;
  body: string;
  hasNestedSvg: boolean;
}

export function extractRootSvg(markup: string): ExtractedRootSvg | undefined {
  let index = 0;
  let rootName = "";
  let rootAttributes = "";
  let bodyStart = -1;
  while (index < markup.length) {
    const tagStart = markup.indexOf("<", index);
    if (tagStart < 0) return undefined;
    const raw = rawMarkupTerminator(markup, tagStart);
    if (raw) {
      const end = markup.indexOf(raw.terminator, tagStart + raw.openingLength);
      if (end < 0) return undefined;
      index = end + raw.terminator.length;
      continue;
    }
    if (markup.startsWith("<!", tagStart)) {
      const declEnd = findMarkupDeclarationEnd(markup, tagStart);
      if (declEnd < 0) return undefined;
      index = declEnd + 1;
      continue;
    }
    const tagEnd = findMarkupTagEnd(markup, tagStart + 1);
    if (tagEnd < 0) return undefined;
    const tag = markup.slice(tagStart, tagEnd + 1);
    const name = markupTagName(tag);
    if (markupLocalName(name) === "svg" && !markupTagIsClosing(tag)) {
      if (markupTagIsSelfClosing(tag)) return undefined;
      const openNameMatch = /^<\s*[A-Za-z][\w:.-]*/.exec(tag);
      rootName = name;
      rootAttributes = openNameMatch ? tag.slice(openNameMatch[0].length, -1) : "";
      bodyStart = tagEnd + 1;
      index = bodyStart;
      break;
    }
    index = tagEnd + 1;
  }
  if (bodyStart < 0) return undefined;

  let depth = 1;
  let hasNestedSvg = false;
  while (index < markup.length) {
    const tagStart = markup.indexOf("<", index);
    if (tagStart < 0) return undefined;
    const raw = rawMarkupTerminator(markup, tagStart);
    if (raw) {
      const end = markup.indexOf(raw.terminator, tagStart + raw.openingLength);
      if (end < 0) return undefined;
      index = end + raw.terminator.length;
      continue;
    }
    if (markup.startsWith("<!", tagStart)) {
      const declEnd = findMarkupDeclarationEnd(markup, tagStart);
      if (declEnd < 0) return undefined;
      index = declEnd + 1;
      continue;
    }
    const tagEnd = findMarkupTagEnd(markup, tagStart + 1);
    if (tagEnd < 0) return undefined;
    const tag = markup.slice(tagStart, tagEnd + 1);
    const name = markupTagName(tag);
    if (markupLocalName(name) === "svg") {
      if (markupTagIsClosing(tag)) {
        if (name === rootName || depth > 1) {
          depth--;
          if (depth === 0) {
            return {
              rootAttributes,
              body: markup.slice(bodyStart, tagStart),
              hasNestedSvg,
            };
          }
        }
      } else {
        hasNestedSvg = true;
        if (!markupTagIsSelfClosing(tag)) depth++;
      }
    }
    index = tagEnd + 1;
  }
  return undefined;
}

function recolorStyleBlock(css: string, glyphColor: string): string {
  return css.replace(/\{([^{}]*)\}/g, (_match, declarations: string) => `{${recolorStyle(declarations, glyphColor)}}`);
}

function parseStyleDeclarations(style: string, wanted: ReadonlySet<string>): Map<string, string> {
  const css = stripCssComments(style);
  const resolved = new Map<string, { value: string; important: boolean }>();
  let index = 0;
  while (index < css.length) {
    const itemStart = index;
    index = scanCssStatementEnd(css, index, false);
    const declaration = css.slice(itemStart, index);
    if (css[index] === ";") index++;
    const colon = findTopLevelColon(declaration);
    if (colon < 0) continue;
    const property = decodeCssEscapes(declaration.slice(0, colon), false).trim().toLowerCase();
    if (!wanted.has(property) || DANGEROUS_CSS_PROPERTIES.has(property)) continue;
    const rawValue = declaration.slice(colon + 1).trim();
    if (!rawValue || containsDangerousCssValue(rawValue)) continue;
    const importantMatch = /^([\s\S]*?)\s*!\s*important$/i.exec(rawValue);
    const value = (importantMatch ? importantMatch[1]! : rawValue).trim();
    const important = importantMatch !== null;
    if (!value) continue;
    const previous = resolved.get(property);
    if (!previous || important || !previous.important) {
      resolved.set(property, { value, important });
    }
  }
  const result = new Map<string, string>();
  for (const [key, entry] of resolved) result.set(key, entry.value);
  return result;
}

/**
 * Extracts decoded root presentation properties using XML attribute and CSS declaration
 * tokenization so text inside other attributes or CSS strings cannot masquerade as paint.
 */
export function readRootPresentation(
  rootAttributes: string,
  properties: readonly string[],
): Partial<Record<string, string>> {
  const wanted = new Set(properties.map((name) => name.toLowerCase()));
  const attributes = new Map<string, string>();
  let styleValue: string | undefined;
  let index = 0;
  while (index < rootAttributes.length) {
    const character = rootAttributes[index]!;
    if (character === ">" || character === "/") break;
    if (/\s/.test(character)) {
      index++;
      continue;
    }
    const nameStart = index;
    while (index < rootAttributes.length && !/[\s=/>]/.test(rootAttributes[index]!)) index++;
    const lowerName = rootAttributes.slice(nameStart, index).toLowerCase();
    while (index < rootAttributes.length && /\s/.test(rootAttributes[index]!)) index++;
    if (rootAttributes[index] !== "=") continue;
    index++;
    while (index < rootAttributes.length && /\s/.test(rootAttributes[index]!)) index++;
    let value = "";
    const quote = rootAttributes[index];
    if (quote === '"' || quote === "'") {
      index++;
      const valueStart = index;
      while (index < rootAttributes.length && rootAttributes[index] !== quote) index++;
      value = rootAttributes.slice(valueStart, index);
      if (rootAttributes[index] === quote) index++;
    } else {
      const valueStart = index;
      while (index < rootAttributes.length && !/[\s/>]/.test(rootAttributes[index]!)) index++;
      value = rootAttributes.slice(valueStart, index);
    }
    const decoded = decodeXmlCharacterReferences(value);
    if (lowerName === "style") {
      if (styleValue === undefined) styleValue = decoded;
      continue;
    }
    if (!wanted.has(lowerName) || attributes.has(lowerName)) continue;
    if (CSS_URL_ATTRIBUTES.has(lowerName) && containsDangerousCssValue(stripCssComments(decoded))) continue;
    const trimmed = decoded.trim();
    if (trimmed) attributes.set(lowerName, trimmed);
  }
  const declared = styleValue === undefined ? new Map<string, string>() : parseStyleDeclarations(styleValue, wanted);
  const result: Partial<Record<string, string>> = {};
  for (const name of properties) {
    const lowerName = name.toLowerCase();
    const resolved = declared.get(lowerName) ?? attributes.get(lowerName);
    if (resolved !== undefined) result[name] = resolved;
  }
  return result;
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
    const name = markupTagName(tag);
    const localName = markupLocalName(name);
    output += tag.startsWith("<!") ? tag : recolorTagAttributes(tag, glyphColor);
    index = tagEnd + 1;
    if (localName === "style" && !markupTagIsClosing(tag) && !markupTagIsSelfClosing(tag)) {
      const close = findStyleClose(markup, index, name);
      if (!close) return output + recolorStyleBlock(markup.slice(index), glyphColor);
      output += recolorStyleBlock(markup.slice(index, close.bodyEnd), glyphColor);
      output += markup.slice(close.bodyEnd, close.closeEnd);
      index = close.closeEnd;
    }
  }
  return output;
}
