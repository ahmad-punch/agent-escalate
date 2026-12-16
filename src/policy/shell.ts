/**
 * A small shell reader. It is not a full parser: it splits a command line into the simple
 * commands that would run, so that policy rules see `git push` however it was written.
 * It is a guardrail for an agent that is trying to do its job, not a sandbox against one
 * that is trying to hide something.
 */
export interface SimpleCommand {
  words: string[];
  /** Targets of `>`, `>>`, `<` and similar, quotes removed. */
  redirects: string[];
  /** Here-document or here-string text feeding the command. */
  stdin: string;
}

const MAX_DEPTH = 8;
const KEYWORDS = new Set([
  "if",
  "then",
  "else",
  "elif",
  "fi",
  "do",
  "done",
  "while",
  "until",
  "case",
  "esac",
  "{",
  "}",
  "!",
]);

interface HeredocWait {
  command: SimpleCommand;
  delimiter: string;
  quoted: boolean;
  stripTabs: boolean;
}

/** Every simple command in `source`, including those inside `$(...)`, backticks and heredocs. */
export function parseShell(source: string, depth = 0): SimpleCommand[] {
  if (depth > MAX_DEPTH) throw new Error("the command is nested too deeply to analyse");
  return new Reader(source, depth).read();
}

/** Command substitutions (`$(...)` and backticks) found in text that the shell would expand. */
function substitutionsIn(text: string, depth: number): SimpleCommand[] {
  const found: SimpleCommand[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === "$" && text[i + 1] === "(" && text[i + 2] !== "(") {
      const block = readParen(text, i + 2);
      found.push(...parseShell(block.inner, depth + 1));
      i = block.end;
    } else if (text[i] === "`") {
      const end = findBacktick(text, i + 1);
      found.push(...parseShell(text.slice(i + 1, end), depth + 1));
      i = end;
    }
  }
  return found;
}

/** Reads from just after an opening parenthesis to its match. */
function readParen(text: string, start: number): { inner: string; end: number } {
  let level = 1;
  let i = start;
  while (i < text.length) {
    const ch = text[i] as string;
    if (ch === "\\") i++;
    else if (ch === "'") i = skipTo(text, "'", i + 1);
    else if (ch === '"') i = skipDoubleQuoted(text, i + 1);
    else if (ch === "(") level++;
    else if (ch === ")" && --level === 0) return { inner: text.slice(start, i), end: i };
    i++;
  }
  return { inner: text.slice(start), end: text.length };
}

function skipTo(text: string, quote: string, from: number): number {
  const end = text.indexOf(quote, from);
  return end === -1 ? text.length : end;
}

function skipDoubleQuoted(text: string, from: number): number {
  for (let i = from; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === '"') return i;
  }
  return text.length;
}

function findBacktick(text: string, from: number): number {
  for (let i = from; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === "`") return i;
  }
  return text.length;
}

class Reader {
  private i = 0;
  private word = "";
  private inWord = false;
  private quoted = false;
  private words: string[] = [];
  private redirects: string[] = [];
  private stdin = "";
  private target: "redirect" | "heredoc" | "heredoc-strip" | "herestring" | null = null;
  private delimiters: Omit<HeredocWait, "command">[] = [];
  private waiting: HeredocWait[] = [];
  private readonly found: SimpleCommand[] = [];

  constructor(
    private readonly text: string,
    private readonly depth: number,
  ) {}

  read(): SimpleCommand[] {
    while (this.i < this.text.length) this.step(this.text[this.i] as string);
    this.endCommand();
    return this.found;
  }

  private step(ch: string): void {
    if (ch === " " || ch === "\t") this.skip(this.endWord);
    else if (ch === "\n") this.skip(this.endLine);
    else if (ch === "\\") this.readBackslash();
    else if (ch === "'") this.readSingleQuoted();
    else if (ch === '"') this.readDoubleQuoted();
    else if (ch === "`") this.readBacktick();
    else if (ch === "$") this.readDollar();
    else if (ch === ";" || ch === "|" || ch === "(" || ch === ")") this.readSeparator();
    else if (ch === "&") this.readAmpersand();
    else if (ch === "<" || ch === ">") this.readRedirect();
    else if (ch === "#" && !this.inWord) this.skipComment();
    else {
      this.append(ch);
      this.i++;
    }
  }

  private skip(action: () => void): void {
    action.call(this);
    this.i++;
  }

  private append(text: string): void {
    this.word += text;
    this.inWord = true;
  }

  private endWord(): void {
    if (!this.inWord) return;
    const word = this.word;
    if (this.target === "redirect") this.redirects.push(word);
    else if (this.target === "herestring") this.stdin += `${word}\n`;
    else if (this.target) {
      this.delimiters.push({
        delimiter: word,
        quoted: this.quoted,
        stripTabs: this.target === "heredoc-strip",
      });
    } else this.words.push(word);
    this.target = null;
    this.word = "";
    this.inWord = false;
    this.quoted = false;
  }

  private endCommand(): void {
    this.endWord();
    this.target = null;
    if (this.words.length === 0 && this.redirects.length === 0 && this.delimiters.length === 0) {
      return;
    }
    const command: SimpleCommand = {
      words: this.words,
      redirects: this.redirects,
      stdin: this.stdin,
    };
    this.found.push(command);
    for (const pending of this.delimiters) this.waiting.push({ ...pending, command });
    this.words = [];
    this.redirects = [];
    this.stdin = "";
    this.delimiters = [];
  }

  private endLine(): void {
    this.endCommand();
    const waiting = this.waiting;
    this.waiting = [];
    for (const heredoc of waiting) this.readHeredocBody(heredoc);
  }

  /** Called with `i` on the newline that precedes the body. */
  private readHeredocBody(heredoc: HeredocWait): void {
    let body = "";
    let position = this.i + 1;
    while (position < this.text.length) {
      const next = this.text.indexOf("\n", position);
      const end = next === -1 ? this.text.length : next;
      const line = this.text.slice(position, end);
      position = end + 1;
      const compared = heredoc.stripTabs ? line.replace(/^\t+/, "") : line;
      if (compared === heredoc.delimiter) break;
      body += `${line}\n`;
    }
    heredoc.command.stdin += body;
    // The shell expands substitutions in an unquoted heredoc, so they run.
    if (!heredoc.quoted) this.found.push(...substitutionsIn(body, this.depth));
    this.i = Math.max(this.i, position - 1);
  }

  private readBackslash(): void {
    const next = this.text[this.i + 1];
    if (next === undefined) return void this.i++;
    if (next !== "\n") {
      this.append(next);
      this.quoted = true;
    }
    this.i += 2;
  }

  private readSingleQuoted(): void {
    const end = skipTo(this.text, "'", this.i + 1);
    this.append(this.text.slice(this.i + 1, end));
    this.quoted = true;
    this.i = end + 1;
  }

  private readDoubleQuoted(): void {
    this.inWord = true;
    this.quoted = true;
    this.i++;
    while (this.i < this.text.length && this.text[this.i] !== '"') {
      const ch = this.text[this.i] as string;
      const next = this.text[this.i + 1];
      if (ch === "\\" && next !== undefined) {
        if (!['"', "\\", "$", "`", "\n"].includes(next)) this.word += ch;
        if (next !== "\n") this.word += next;
        this.i += 2;
      } else if (ch === "$") this.readDollar();
      else if (ch === "`") this.readBacktick();
      else {
        this.word += ch;
        this.i++;
      }
    }
    this.i++;
  }

  private readBacktick(): void {
    const end = findBacktick(this.text, this.i + 1);
    const inner = this.text.slice(this.i + 1, end);
    this.found.push(...parseShell(inner, this.depth + 1));
    this.append(`\`${inner}\``);
    this.i = end + 1;
  }

  private readDollar(): void {
    const next = this.text[this.i + 1];
    const third = this.text[this.i + 2];
    if (next === "(" && third !== "(") {
      const block = readParen(this.text, this.i + 2);
      this.found.push(...parseShell(block.inner, this.depth + 1));
      this.append(`$(${block.inner})`);
      this.i = block.end + 1;
    } else if (next === "(" || next === "{") {
      // Arithmetic and parameter expansion: kept as text, not run.
      const close = next === "{" ? "}" : "))";
      const end = this.text.indexOf(close, this.i + 2);
      const stop = end === -1 ? this.text.length : end + close.length;
      this.append(this.text.slice(this.i, stop));
      this.i = stop;
    } else {
      this.append("$");
      this.i++;
    }
  }

  private readSeparator(): void {
    this.endCommand();
    const pair = this.text.slice(this.i, this.i + 2);
    this.i += pair === "||" || pair === "|&" || pair === ";;" ? 2 : 1;
  }

  private readAmpersand(): void {
    const next = this.text[this.i + 1];
    if (next === ">") {
      this.endWord();
      this.i += this.text[this.i + 2] === ">" ? 3 : 2;
      this.target = "redirect";
      return;
    }
    this.endCommand();
    this.i += next === "&" ? 2 : 1;
  }

  private readRedirect(): void {
    if (this.inWord && /^\d+$/.test(this.word) && !this.quoted) {
      this.word = "";
      this.inWord = false;
    } else this.endWord();
    const rest = this.text.slice(this.i, this.i + 3);
    if (rest[1] === "(" && rest[0] !== rest[1]) this.readProcessSubstitution(rest[0] as string);
    else if (rest === "<<<") this.beginTarget(3, "herestring");
    else if (rest === "<<-") this.beginTarget(3, "heredoc-strip");
    else if (rest.startsWith("<<")) this.beginTarget(2, "heredoc");
    else if (rest.startsWith(">&") || rest.startsWith("<&")) this.beginFdDuplicate();
    else if (rest.startsWith(">>") || rest.startsWith(">|") || rest.startsWith("<>")) {
      this.beginTarget(2, "redirect");
    } else this.beginTarget(1, "redirect");
  }

  private readProcessSubstitution(direction: string): void {
    const block = readParen(this.text, this.i + 2);
    this.found.push(...parseShell(block.inner, this.depth + 1));
    this.append(`${direction}(${block.inner})`);
    this.i = block.end + 1;
  }

  private beginTarget(length: number, target: NonNullable<Reader["target"]>): void {
    this.i += length;
    this.target = target;
  }

  /** `>&2` and `2>&1` name a descriptor, not a file. */
  private beginFdDuplicate(): void {
    this.i += 2;
    const match = /^(\d+|-)/.exec(this.text.slice(this.i));
    if (match) this.i += match[0].length;
    else this.target = "redirect";
  }

  private skipComment(): void {
    const end = this.text.indexOf("\n", this.i);
    this.i = end === -1 ? this.text.length : end;
  }
}

export function isKeyword(word: string): boolean {
  return KEYWORDS.has(word);
}
