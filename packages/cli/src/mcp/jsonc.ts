// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * JSON (and JSONC: comments and trailing commas) parsed with the offsets of every value, so one member of an object
 * can be replaced, inserted or removed by editing only its own bytes. `ufsm mcp setup` changes a client's config file
 * this way: every other byte of the file, its formatting and line endings included, stays as it was.
 */
import { isDeepStrictEqual } from "node:util";

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export interface JsonMember {
  key: string;
  keyStart: number;
  keyEnd: number;
  value: JsonNode;
  /** Offset of the comma after the value, when there is one (in JSONC also after the last member). */
  comma?: number;
}

export interface JsonNode {
  kind: "object" | "array" | "string" | "number" | "literal";
  /** Offset of the first character and one past the last. */
  start: number;
  end: number;
  value: JsonValue;
  members?: JsonMember[];
}

export class JsonSyntaxError extends Error {
  constructor(
    message: string,
    readonly line: number,
    readonly column: number,
  ) {
    super(`line ${line}, column ${column}: ${message}`);
  }
}

export interface ParseOptions {
  /** JSONC: `//` and `/* *\/` comments and trailing commas (VS Code's mcp.json). */
  comments?: boolean;
}

const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const STRING = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;

/** A plain object whose keys may include `__proto__` (as JSON.parse makes them). */
function setKey(obj: { [key: string]: JsonValue }, key: string, value: JsonValue): void {
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

export function parseJson(text: string, opts: ParseOptions = {}): JsonNode {
  let pos = text.charCodeAt(0) === 0xfeff ? 1 : 0;

  const fail = (message: string, at = pos): never => {
    const before = text.slice(0, at).split(/\r\n|\n|\r/);
    throw new JsonSyntaxError(message, before.length, (before[before.length - 1] ?? "").length + 1);
  };
  const skip = (): void => {
    for (;;) {
      const c = text[pos];
      if (c === " " || c === "\t" || c === "\n" || c === "\r") pos++;
      else if (opts.comments && c === "/" && text[pos + 1] === "/") {
        while (pos < text.length && text[pos] !== "\n" && text[pos] !== "\r") pos++;
      } else if (opts.comments && c === "/" && text[pos + 1] === "*") {
        const end = text.indexOf("*/", pos + 2);
        if (end < 0) fail("unterminated comment");
        pos = end + 2;
      } else return;
    }
  };
  const string = (): { value: string; start: number; end: number } => {
    STRING.lastIndex = pos;
    const m = STRING.exec(text);
    if (!m) fail(text[pos] === '"' ? "bad string" : "expected a string");
    const start = pos;
    pos += m![0].length;
    return { value: JSON.parse(m![0]) as string, start, end: pos };
  };
  const value = (): JsonNode => {
    skip();
    const start = pos;
    const c = text[pos];
    if (c === "{") {
      pos++;
      const members: JsonMember[] = [];
      const obj: { [key: string]: JsonValue } = {};
      skip();
      // after a comma a member must follow, except for JSONC's trailing comma
      while (text[pos] !== "}") {
        const k = string();
        skip();
        if (text[pos] !== ":") fail("expected :");
        pos++;
        const v = value();
        const m: JsonMember = { key: k.value, keyStart: k.start, keyEnd: k.end, value: v };
        members.push(m);
        setKey(obj, k.value, v.value);
        skip();
        if (text[pos] === "}") break;
        if (text[pos] !== ",") fail("expected , or }");
        m.comma = pos++;
        skip();
        if (opts.comments && text[pos] === "}") break;
        if (text[pos] === "}") fail("expected a string");
      }
      pos++;
      return { kind: "object", start, end: pos, value: obj, members };
    }
    if (c === "[") {
      pos++;
      const items: JsonValue[] = [];
      skip();
      while (text[pos] !== "]") {
        if (items.length > 0) {
          if (text[pos] !== ",") fail("expected , or ]");
          pos++;
          skip();
          if (opts.comments && text[pos] === "]") break;
        }
        items.push(value().value);
        skip();
      }
      pos++;
      return { kind: "array", start, end: pos, value: items };
    }
    if (c === '"') {
      const s = string();
      return { kind: "string", start, end: s.end, value: s.value };
    }
    for (const [word, v] of [
      ["true", true],
      ["false", false],
      ["null", null],
    ] as const) {
      if (text.startsWith(word, pos)) {
        pos += word.length;
        return { kind: "literal", start, end: pos, value: v };
      }
    }
    NUMBER.lastIndex = pos;
    const m = NUMBER.exec(text);
    if (!m) return fail(pos >= text.length ? "unexpected end of file" : `unexpected '${c}'`);
    pos += m[0].length;
    return { kind: "number", start, end: pos, value: Number(m[0]) };
  };

  const root = value();
  skip();
  if (pos < text.length) fail("unexpected text after the end");
  return root;
}

/** Why a file cannot be edited (its shape, not its syntax). */
export class JsonShapeError extends Error {}

/** The whitespace at the start of the line that holds `pos`. */
function lineIndent(text: string, pos: number): string {
  let s = pos;
  while (s > 0 && text[s - 1] !== "\n" && text[s - 1] !== "\r") s--;
  let e = s;
  while (text[e] === " " || text[e] === "\t") e++;
  return text.slice(s, e);
}

/** True when only spaces and tabs come before `pos` on its line. */
function startsLine(text: string, pos: number): boolean {
  let s = pos;
  while (s > 0 && (text[s - 1] === " " || text[s - 1] === "\t")) s--;
  return s === 0 || text[s - 1] === "\n" || text[s - 1] === "\r";
}

interface Style {
  eol: string;
  /** One level of indentation; "" when the file is on one line. */
  unit: string;
}

function fileStyle(text: string, root: JsonNode): Style {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const first = root.members?.[0];
  if (first && startsLine(text, first.keyStart)) {
    const unit = lineIndent(text, first.keyStart).slice(lineIndent(text, root.start).length);
    if (unit) return { eol, unit };
  }
  return { eol, unit: /[\r\n]/.test(text.slice(root.start, root.end)) ? "  " : "" };
}

function serialize(value: JsonValue, indent: string, style: Style): string {
  if (!style.unit) return JSON.stringify(value);
  return JSON.stringify(value, null, style.unit).replace(/\n/g, style.eol + indent);
}

/** The member `key` of an object node; refuses a key that occurs twice (which one would the client read?). */
function member(node: JsonNode, key: string, where: string): JsonMember | undefined {
  const found = node.members!.filter((m) => m.key === key);
  if (found.length > 1) throw new JsonShapeError(`${where} has "${key}" ${found.length} times`);
  return found[0];
}

/** The member `container` of the root object, which must be an object when it is there. */
function containerMember(root: JsonNode, container: string): JsonMember | undefined {
  if (root.kind !== "object") throw new JsonShapeError("the file is not a JSON object");
  const m = member(root, container, "the file");
  if (m && m.value.kind !== "object") throw new JsonShapeError(`"${container}" is not an object`);
  return m;
}

function objectAt(root: JsonNode, container: string): JsonNode | undefined {
  return containerMember(root, container)?.value;
}

// Comments belong to what they are written next to: one after a member on its line is that member's, one on a line of
// its own belongs to what follows. Edits never remove or rewrite a comment, and a new member goes after the comments
// on the line of the member before it. The helpers below only look at gaps between tokens (whitespace and comments),
// where `//` and `/*` always start a comment.

/** One change to the text: replace [start, end) with `insert`. */
type Splice = [start: number, end: number, insert: string];

function applySplices(text: string, splices: Splice[]): string {
  let out = text;
  for (const [start, end, insert] of [...splices].sort((a, b) => b[0] - a[0]))
    out = out.slice(0, start) + insert + out.slice(end);
  return out;
}

const isBlank = (c: string | undefined): boolean => c === " " || c === "\t";
const isEol = (c: string | undefined): boolean => c === "\n" || c === "\r";
const wsOnly = (s: string): boolean => /^\s*$/.test(s);

function spacesAfter(text: string, pos: number): number {
  while (isBlank(text[pos])) pos++;
  return pos;
}

function spacesBefore(text: string, pos: number): number {
  while (pos > 0 && isBlank(text[pos - 1])) pos--;
  return pos;
}

function lineStart(text: string, pos: number): number {
  while (pos > 0 && !isEol(text[pos - 1])) pos--;
  return pos;
}

/** One past the end of the line when only spaces and tabs follow `pos` on it; undefined otherwise. */
function restOfLine(text: string, pos: number): number | undefined {
  const p = spacesAfter(text, pos);
  if (text[p] === "\r" && text[p + 1] === "\n") return p + 2;
  return isEol(text[p]) ? p + 1 : undefined;
}

/** The end of the comments that follow `pos` on its line (`pos` when there are none). */
function sameLineComments(text: string, pos: number): number {
  let end = pos;
  for (let p = pos; ;) {
    p = spacesAfter(text, p);
    if (text.startsWith("//", p)) {
      while (p < text.length && !isEol(text[p])) p++;
      return p;
    }
    if (!text.startsWith("/*", p)) return end;
    const close = text.indexOf("*/", p + 2);
    if (close < 0 || /[\r\n]/.test(text.slice(p, close))) return end;
    p = end = close + 2;
  }
}

/** The comments in a gap, as [start, end) pairs. */
function gapComments(text: string, from: number, to: number): [number, number][] {
  const out: [number, number][] = [];
  for (let p = from; p < to;) {
    if (text.startsWith("//", p)) {
      let e = p;
      while (e < to && !isEol(text[e])) e++;
      out.push([p, e]);
      p = e;
    } else if (text.startsWith("/*", p)) {
      const e = text.indexOf("*/", p + 2) + 2;
      out.push([p, e]);
      p = e;
    } else p++;
  }
  return out;
}

/** The splices that insert a new member `"key": value` at the end of `obj`. */
function insertion(text: string, obj: JsonNode, key: string, value: JsonValue, style: Style): Splice[] {
  const members = obj.members!;
  const last = members[members.length - 1];
  const multiline = /[\r\n]/.test(text.slice(obj.start, obj.end)) || (members.length === 0 && style.unit !== "");
  const name = JSON.stringify(key);
  const wide = { ...style, unit: style.unit || "  " };
  if (last) {
    const sepText = text.slice(last.keyEnd, last.value.start);
    const sep = /^[ \t]*:[ \t]*$/.test(sepText) ? sepText : ": ";
    // JSONC's trailing comma stays where it is, and the new member gets one too
    const trailing = last.comma !== undefined;
    const anchor = trailing ? last.comma! + 1 : last.value.end;
    // a comment after the last member on its line is that member's: the new one goes after it
    const at = sameLineComments(text, anchor);
    // a line of its own when the members have theirs, and always after a // comment
    const newLine = (multiline && startsLine(text, last.keyStart)) || (at > anchor && isEol(text[at]));
    const indent = lineIndent(text, last.keyStart);
    const add = newLine
      ? `${style.eol}${indent}${name}${sep}${serialize(value, indent, wide)}`
      : ` ${name}${sep}${JSON.stringify(value)}`;
    const tail = trailing ? "," : "";
    if (trailing) return [[at, at, add + tail]];
    if (at === anchor) return [[at, at, "," + add]];
    return [
      [anchor, anchor, ","],
      [at, at, add],
    ];
  }
  const outer = lineIndent(text, obj.start);
  const lastComment = gapComments(text, obj.start + 1, obj.end - 1).pop();
  if (!lastComment) {
    // an empty object: its whitespace is replaced
    if (!multiline) return [[obj.start + 1, obj.end - 1, `${name}: ${JSON.stringify(value)}`]];
    const indent = outer + style.unit;
    const body = `${style.eol}${indent}${name}: ${serialize(value, indent, style)}${style.eol}${outer}`;
    return [[obj.start + 1, obj.end - 1, body]];
  }
  // an object with only comments: they stay, the member goes after the last one
  const at = lastComment[1];
  if (!multiline) return [[at, at, ` ${name}: ${JSON.stringify(value)}`]];
  const indent = startsLine(text, lastComment[0]) ? lineIndent(text, lastComment[0]) : outer + wide.unit;
  const member = `${style.eol}${indent}${name}: ${serialize(value, indent, wide)}`;
  // `{ /* note */ }`: the closing brace moves to a line of its own
  if (!/[\r\n]/.test(text.slice(at, obj.end - 1))) return [[at, obj.end - 1, `${member}${style.eol}${outer}`]];
  return [[at, at, member]];
}

export interface EditResult {
  text: string;
  change: "added" | "updated" | "unchanged" | "removed" | "absent";
  /** The entry before the edit, when there was one. */
  previous?: JsonValue;
}

/**
 * Set `root[container][key] = value`, creating `container` at the end of the root object when it is missing. Only the
 * bytes of that member change (or of the container, when it is created).
 */
export function setMember(
  text: string,
  opts: ParseOptions,
  container: string,
  key: string,
  value: JsonValue,
): EditResult {
  const root = parseJson(text, opts);
  const style = fileStyle(text, root);
  const obj = objectAt(root, container);
  let splices: Splice[];
  let change: EditResult["change"] = "added";
  let previous: JsonValue | undefined;
  if (!obj) {
    splices = insertion(text, root, container, { [key]: value }, style);
  } else {
    const m = member(obj, key, `"${container}"`);
    if (m) {
      previous = m.value.value;
      if (isDeepStrictEqual(m.value.value, value)) return { text, change: "unchanged", previous };
      change = "updated";
      const multiline = /[\r\n]/.test(text.slice(obj.start, obj.end));
      const indent = startsLine(text, m.keyStart) ? lineIndent(text, m.keyStart) : "";
      const add = multiline ? serialize(value, indent, { ...style, unit: style.unit || "  " }) : JSON.stringify(value);
      splices = [[m.value.start, m.value.end, add]];
    } else {
      splices = insertion(text, obj, key, value, style);
    }
  }
  return {
    text: applySplices(text, splices),
    change,
    ...(previous !== undefined ? { previous } : {}),
  };
}

/**
 * Remove `root[container][key]` with one comma (its own, else the one before it); the container stays (empty if it
 * was the last). Comments stay, also those next to the member; its line goes when nothing else is on it.
 */
export function deleteMember(text: string, opts: ParseOptions, container: string, key: string): EditResult {
  const root = parseJson(text, opts);
  const obj = objectAt(root, container);
  const m = obj && member(obj, key, `"${container}"`);
  if (!obj || !m) return { text, change: "absent" };
  const members = obj.members!;
  const prev = members[members.indexOf(m) - 1];
  const own = startsLine(text, m.keyStart);
  const splices: Splice[] = [];
  /**
   * Remove [start, end), the member and maybe its comma: its whole line when nothing else is on it, else the spaces
   * after it (on its own line, or before what follows its comma) or before it (the last member of a one-line object).
   */
  const cut = (start: number, end: number, spaces: "after" | "before"): void => {
    const eol = own ? restOfLine(text, end) : undefined;
    if (eol !== undefined) splices.push([lineStart(text, start), eol, ""]);
    else if (own || spaces === "after") splices.push([start, spacesAfter(text, end), ""]);
    else splices.push([spacesBefore(text, start), end, ""]);
  };
  if (m.comma !== undefined) {
    // the member and its own comma
    if (wsOnly(text.slice(m.value.end, m.comma))) cut(m.keyStart, m.comma + 1, "after");
    else {
      splices.push([m.comma, m.comma + 1, ""]);
      cut(m.keyStart, m.value.end, "after");
    }
  } else if (!prev) {
    // the only member
    if (wsOnly(text.slice(obj.start + 1, m.keyStart)) && wsOnly(text.slice(m.value.end, obj.end - 1)))
      splices.push([obj.start + 1, obj.end - 1, ""]);
    else cut(m.keyStart, m.value.end, "before");
  } else if (wsOnly(text.slice(prev.comma! + 1, m.keyStart)) && sameLineComments(text, m.value.end) === m.value.end) {
    // the last member, nothing but whitespace around it: from the comma before it to its end
    splices.push([prev.comma!, m.value.end, ""]);
  } else {
    // the last member with comments next to it: the comma before it goes, the comments stay
    splices.push([prev.comma!, prev.comma! + 1, ""]);
    cut(m.keyStart, m.value.end, "before");
  }
  return { text: applySplices(text, splices), change: "removed", previous: m.value.value };
}

/** The tokens of a JSON(C) text without its whitespace; a comment is one token with its text. */
function tokens(text: string): string[] {
  const out: string[] = [];
  for (let p = text.charCodeAt(0) === 0xfeff ? 1 : 0; p < text.length;) {
    const c = text[p]!;
    let e = p + 1;
    if (/\s/.test(c)) {
      p = e;
      continue;
    }
    if (c === '"') {
      STRING.lastIndex = p;
      e = STRING.exec(text) ? STRING.lastIndex : text.length;
    } else if (text.startsWith("//", p)) {
      while (e < text.length && !isEol(text[e])) e++;
    } else if (text.startsWith("/*", p)) {
      const close = text.indexOf("*/", p + 2);
      e = close < 0 ? text.length : close + 2;
    } else if (!"{}[],:".includes(c)) {
      while (e < text.length && !/[\s{}[\],:"/]/.test(text[e]!)) e++;
    }
    out.push(text.slice(p, e));
    p = e;
  }
  return out;
}

/** `long` is `short`, or `short` with one comma inserted. */
function sameButOneComma(short: string[], long: string[]): boolean {
  if (isDeepStrictEqual(short, long)) return true;
  if (long.length !== short.length + 1) return false;
  let i = 0;
  while (i < short.length && short[i] === long[i]) i++;
  return long[i] === "," && isDeepStrictEqual(short.slice(i), long.slice(i + 1));
}

/**
 * Check an edit of `root[container][key]` (by setMember or deleteMember) byte by byte, independently of how it was
 * made: with the member's text taken out (or the container's, when the edit created it), both versions must have the
 * same tokens, every comment included, but for one comma; and no comment may follow a new member on its line (one
 * there belonged to the member before it). Throws when they differ.
 */
export function checkMemberEdit(
  before: string,
  after: string,
  opts: ParseOptions,
  container: string,
  key: string,
): void {
  const locate = (text: string): { entry?: [number, number]; box?: [number, number] } => {
    const c = containerMember(parseJson(text, opts), container);
    const m = c && member(c.value, key, `"${container}"`);
    return {
      ...(c ? { box: [c.keyStart, c.value.end] as [number, number] } : {}),
      ...(m ? { entry: [m.keyStart, m.value.end] as [number, number] } : {}),
    };
  };
  const fail = (what: string): never => {
    throw new Error(`the edit would ${what}; nothing written`);
  };
  const without = (text: string, [s, e]: [number, number]): string[] => tokens(text.slice(0, s) + text.slice(e));
  const b = locate(before);
  const a = locate(after);
  if (b.entry && a.entry) {
    if (!isDeepStrictEqual(without(before, b.entry), without(after, a.entry)))
      fail(`change more than "${container}.${key}"`);
    return;
  }
  if (!b.entry && !a.entry) {
    if (before !== after) fail("change the file without changing the entry");
    return;
  }
  if (b.entry) {
    if (!sameButOneComma(tokens(after), without(before, b.entry))) fail(`change more than "${container}.${key}"`);
    return;
  }
  const span = b.box ? a.entry! : a.box!;
  if (!sameButOneComma(tokens(before), without(after, span))) fail(`change more than "${container}.${key}"`);
  // a new container holds the entry and nothing else
  if (
    !b.box &&
    tokens(after.slice(a.box![0], a.entry![0]) + after.slice(a.entry![1], a.box![1])).join(" ") !==
      `${JSON.stringify(container)} : { }`
  )
    fail(`change more than "${container}.${key}"`);
  let p = spacesAfter(after, span[1]);
  if (after[p] === ",") p = spacesAfter(after, p + 1);
  if (after.startsWith("//", p) || after.startsWith("/*", p)) fail("move a comment onto the new entry");
}
