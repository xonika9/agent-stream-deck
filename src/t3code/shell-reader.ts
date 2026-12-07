type RecordValue = Record<string, unknown>;
const MAX_VALUE_CHARS = 256 * 1024;
const MAX_RETAINED_THREADS = 10_000;
const MAX_RETAINED_BYTES = 8 * 1024 * 1024;

const TAB = 9;
const LF = 10;
const CR = 13;
const SPACE = 32;
const QUOTE = 34;
const COMMA = 44;
const COLON = 58;
const OPEN_BRACKET = 91;
const BACKSLASH = 92;
const CLOSE_BRACKET = 93;
const OPEN_BRACE = 123;
const CLOSE_BRACE = 125;

// One active scanner per record kind keeps the per-character loops monomorphic.
const STRUCTURE = 0;
const PRIMITIVE = 1;
const STRING = 2;
const CONTAINER = 3;
const CONTAINER_STRING = 4;

// The HTTP shell has no history filter. Bound each JSON record, not the accumulated history.
export async function readShell(
  body: AsyncIterable<Uint8Array>,
  keep: (thread: RecordValue) => boolean,
): Promise<{ schemaVersion: number; threads: RecordValue[] }> {
  const reader = new ShellReader(keep);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for await (const chunk of body) reader.write(decoder.decode(chunk, { stream: true }));
  reader.write(decoder.decode());
  return reader.finish();
}

class ShellReader {
  private state: "start" | "key" | "colon" | "value" | "array" | "arrayDelimiter" | "delimiter" | "end" = "start";
  private key = "";
  private readonly keys = new Set<string>();
  private emptyAllowed = true;
  // A token opens in a mode, finishes the same way, and may span chunks; `start` marks its first character.
  private mode = STRUCTURE;
  private escaped = false;
  private depth = 0;
  private parts: string[] = [];
  private chars = 0;
  private schemaVersion?: number;
  private readonly threads: RecordValue[] = [];
  private retainedBytes = 0;

  constructor(private readonly keep: (thread: RecordValue) => boolean) {}

  write(chunk: string): void {
    const length = chunk.length;
    let start = 0;
    let i = 0;
    while (i < length) {
      const mode = this.mode;
      if (mode === STRUCTURE) {
        const code = chunk.charCodeAt(i);
        if (code === SPACE || code === TAB || code === CR || code === LF) {
          i++;
          continue;
        }
        switch (this.state) {
          case "start":
            if (code !== OPEN_BRACE) throw new Error("Invalid shell");
            this.state = "key";
            i++;
            continue;
          case "key":
            if (code === CLOSE_BRACE && this.emptyAllowed) {
              this.state = "end";
              i++;
              continue;
            }
            if (code !== QUOTE) throw new Error("Invalid shell key");
            start = i;
            this.beginValue(code);
            i++;
            continue;
          case "colon":
            if (code !== COLON) throw new Error("Invalid shell separator");
            this.state = "value";
            i++;
            continue;
          case "value":
            if (code === OPEN_BRACKET) {
              this.state = "array";
              this.emptyAllowed = true;
              i++;
              continue;
            }
            if (this.key === "threads") throw new Error("Invalid threads");
            start = i;
            this.beginValue(code);
            i++;
            continue;
          case "array":
            if (code === CLOSE_BRACKET && this.emptyAllowed) {
              this.state = "delimiter";
              i++;
              continue;
            }
            start = i;
            this.beginValue(code);
            i++;
            continue;
          case "arrayDelimiter":
            if (code === CLOSE_BRACKET) {
              this.state = "delimiter";
              i++;
              continue;
            }
            if (code === COMMA) {
              this.state = "array";
              this.emptyAllowed = false;
              i++;
              continue;
            }
            throw new Error("Invalid array separator");
          case "delimiter":
            if (code === CLOSE_BRACE) {
              this.state = "end";
              i++;
              continue;
            }
            if (code === COMMA) {
              this.state = "key";
              this.emptyAllowed = false;
              i++;
              continue;
            }
            throw new Error("Invalid shell separator");
          case "end":
            throw new Error("Trailing shell data");
        }
      }

      if (mode === PRIMITIVE) {
        let end = -1;
        while (i < length) {
          const code = chunk.charCodeAt(i);
          if (
            code === SPACE ||
            code === TAB ||
            code === CR ||
            code === LF ||
            code === COMMA ||
            code === CLOSE_BRACE ||
            code === CLOSE_BRACKET
          ) {
            end = i;
            break;
          }
          i++;
        }
        if (end < 0) break;
        this.append(chunk.slice(start, end));
        this.complete();
        start = end;
        i = end;
        continue;
      }

      if (mode === STRING || mode === CONTAINER_STRING) {
        // A trailing backslash ends the chunk without consuming its escaped character.
        if (this.escaped) {
          this.escaped = false;
          i++;
        }
        let end = -1;
        while (i < length) {
          const code = chunk.charCodeAt(i);
          if (code === QUOTE) {
            end = i;
            break;
          }
          if (code === BACKSLASH) {
            if (i + 1 === length) {
              this.escaped = true;
              i = length;
              break;
            }
            i += 2;
            continue;
          }
          i++;
        }
        if (end < 0) break;
        i = end + 1;
        if (mode === CONTAINER_STRING) {
          this.mode = CONTAINER;
          continue;
        }
        this.append(chunk.slice(start, end + 1));
        this.complete();
        start = i;
        continue;
      }

      let end = -1;
      let string = false;
      while (i < length) {
        const code = chunk.charCodeAt(i);
        if (code === QUOTE) {
          string = true;
          i++;
          break;
        }
        if (code === OPEN_BRACE || code === OPEN_BRACKET) {
          if (++this.depth > 64) throw new Error("Shell record too deep");
          i++;
          continue;
        }
        if (code === CLOSE_BRACE || code === CLOSE_BRACKET) {
          this.depth--;
          i++;
          if (this.depth === 0) {
            end = i;
            break;
          }
          continue;
        }
        i++;
      }
      if (string) {
        this.mode = CONTAINER_STRING;
        this.escaped = false;
        continue;
      }
      if (end < 0) break;
      this.append(chunk.slice(start, end));
      this.complete();
      start = end;
    }
    if (this.mode !== STRUCTURE) this.append(chunk.slice(start));
  }

  finish(): { schemaVersion: number; threads: RecordValue[] } {
    if (
      this.mode !== STRUCTURE ||
      this.state !== "end" ||
      this.schemaVersion === undefined ||
      !this.keys.has("threads")
    )
      throw new Error("Incomplete shell");
    return { schemaVersion: this.schemaVersion, threads: this.threads };
  }

  private beginValue(code: number): void {
    if (code === QUOTE) {
      this.mode = STRING;
      this.escaped = false;
    } else if (code === OPEN_BRACE || code === OPEN_BRACKET) {
      this.mode = CONTAINER;
      this.depth = 1;
    } else {
      this.mode = PRIMITIVE;
    }
  }

  private append(part: string): void {
    this.chars += part.length;
    if (this.chars > MAX_VALUE_CHARS) throw new Error("Shell record too large");
    this.parts.push(part);
  }

  private complete(): void {
    const raw = this.parts.length === 1 ? this.parts[0]! : this.parts.join("");
    const value: unknown = JSON.parse(raw);
    this.mode = STRUCTURE;
    this.parts = [];
    this.chars = 0;
    if (this.state === "key") {
      if (typeof value !== "string" || this.keys.has(value) || this.keys.size >= 128)
        throw new Error("Invalid shell key");
      this.key = value;
      this.keys.add(value);
      this.state = "colon";
    } else if (this.state === "array") {
      if (this.key === "threads") {
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid thread");
        const thread = value as RecordValue;
        if (this.keep(thread)) {
          this.retainedBytes += Buffer.byteLength(raw);
          if (this.retainedBytes > MAX_RETAINED_BYTES) throw new Error("Active threads too large");
          if (this.threads.length >= MAX_RETAINED_THREADS) throw new Error("Too many active threads");
          this.threads.push(thread);
        }
      }
      this.state = "arrayDelimiter";
    } else {
      if (this.key === "schemaVersion") {
        if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new Error("Invalid schema");
        this.schemaVersion = value;
      }
      this.state = "delimiter";
    }
  }
}
