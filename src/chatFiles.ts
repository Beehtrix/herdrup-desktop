import type { Entry } from "./interactionModel";
import { parseAttachmentPrompt } from "./chatAttachments";

const MAX_PATH_LEN = 4096;

/** Curated extensions allowed for bare filenames without a directory separator.
 *  Excludes web TLDs (.com, .org, .io, .dev, .app, .ai, .co, .net, .me, .gg, .tv)
 *  and common code property/method names (.log, .map, .set, .get, .run, .end, .env). */
const BARE_EXTENSIONS = new Set([
 // Web & JS/TS
 "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs",
 "html", "htm", "css", "scss", "sass", "less", "vue", "svelte", "astro", "wasm",
 // Docs & text
 "md", "mdx", "markdown", "txt", "rst", "adoc", "tex", "rtf", "pdf", "csv", "tsv",
 // Data & config
 "json", "jsonc", "json5", "yaml", "yml", "toml", "ini", "xml", "plist", "lock",
 // Languages & build
 "rs", "go", "py", "pyi", "rb", "php", "java", "kt", "kts", "scala", "swift",
 "cc", "cpp", "cxx", "hh", "hpp", "hxx", "cs", "fs", "zig", "nim",
 "ex", "exs", "erl", "hs", "ml", "mli", "clj", "cljs", "lua", "jl", "dart", "groovy",
 "sql", "graphql", "gql", "proto", "prisma", "tf", "tfvars", "hcl", "nix",
 "cmake", "gradle", "bazel", "bzl", "diff", "patch",
 // Scripts
 "sh", "bash", "zsh", "fish", "ps1", "bat", "cmd",
 // Images, media & fonts
 "png", "jpg", "jpeg", "gif", "webp", "avif", "svg", "ico", "bmp", "tiff", "tif", "heic", "heif",
 "mp4", "mov", "webm", "mkv", "mp3", "wav", "ogg", "flac", "m4a",
 "woff", "woff2", "ttf", "otf",
]);

/** Extra extensions allowed only when preceded by a directory separator (e.g. src/main.c, logs/app.log). */
const PATH_ONLY_EXTENSIONS = new Set([
 "c", "h", "m", "mm", "r", "s", "v", "sv", "d",
 "log", "cfg", "conf", "properties", "snap", "wgsl", "glsl", "hlsl", "metal",
 "storyboard", "xib", "xcstrings", "xcconfig", "podspec", "entitlements",
 "mk", "sbt", "cabal", "star", "awk", "sed", "pl", "pm", "vhdl", "thrift", "avsc",
 "org", "map", "bin", "out", "gz", "tgz", "zip", "tar", "xz", "bz2", "zst",
]);

/** Extensionless filenames accepted even without a directory separator (never common English words). */
const BARE_EXTENSIONLESS = new Set([
 "Makefile", "Dockerfile", "Justfile", "Gemfile", "Rakefile", "Vagrantfile", "Procfile", "Brewfile", "CODEOWNERS",
]);

/** Extensionless filenames accepted when qualified by a directory separator. */
const PATH_EXTENSIONLESS = new Set([
 ...BARE_EXTENSIONLESS, "README", "LICENSE", "CHANGELOG", "AUTHORS", "NOTICE", "COPYING",
]);

/** Well-known framework/product names that look like bare filenames in prose. */
const BARE_DENYLIST = new Set([
 "node.js", "next.js", "nuxt.js", "vue.js", "react.js", "three.js", "chart.js",
 "express.js", "d3.js", "p5.js", "alpine.js", "solid.js", "ember.js",
 "backbone.js", "reveal.js", "highlight.js", "prism.js", "marked.js", "bun.sh",
]);

/** Web TLDs used to reject domain-prefixed relative paths like example.com/foo.ts. */
const WEB_TLDS = new Set([
 "com", "org", "net", "io", "dev", "app", "ai", "co", "edu", "gov",
 "uk", "de", "fr", "me", "gg", "tv", "xyz", "cloud", "page", "site", "info", "biz",
]);

const SECRET_EXTENSIONS = new Set([
 "pem", "key", "p12", "pfx", "jks", "keystore", "kdbx", "ovpn", "ppk", "htpasswd", "secret", "secrets",
]);

const SECRET_BASENAMES = new Set([
 "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa",
 "authorized_keys", "known_hosts", "shadow", "passwd", "sudoers", "htpasswd", "netrc", "cookies.txt",
]);

const SECRET_KEY_PREFIXES = ["id_rsa.", "id_ed25519.", "id_ecdsa.", "id_dsa."];
const SECRET_DATA_RE = /^(?:secrets?|credentials?|tokens?|private[-_]?key|master[-_]?key|service[-_]?account(?:[-_].+)?|api[-_]?keys?)\.(?:json|ya?ml|toml|xml|ini|conf|cfg|txt|env|properties)$/i;

const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const WINDOWS_DRIVE_RE = /^[a-z]:[\\/]/i;
const LINE_HASH_RE = /#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i;
const LINE_COLON_RE = /:\d+(?::\d+)?(?:-\d+(?::\d+)?)?$/;
const EMAIL_RE = /^[^/\s@]+@[^/\s@]+\.[^/\s@]+$/;

const SKIP_TAGS = new Set([
 "pre", "svg", "math", "script", "style", "noscript", "textarea", "input", "select", "button",
]);

const SKIP_CLASSES = [
 "gcode", "chat-code", "chat-diagram", "chat-svg", "chat-math", "katex", "chat-file-link",
];

const boundLinks = new WeakSet<object>();

interface FileSpan {
 start: number;
 end: number;
 raw: string;
 path: string;
}

function hasControlOrBidi(s: string): boolean {
 for (let i = 0; i < s.length; i++) {
  const c = s.charCodeAt(i);
  if (c < 0x20 || c === 0x7f) return true;
  if ((c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069)) return true;
 }
 return false;
}

function percentDecodeUtf8(input: string): string | null {
 try { return decodeURIComponent(input); }
 catch { return null; }
}

function isSecretBasename(base: string): boolean {
 const lower = base.toLowerCase();
 if (SECRET_BASENAMES.has(lower)) return true;
 for (const prefix of SECRET_KEY_PREFIXES) {
  if (lower.startsWith(prefix)) return true;
 }
 if (SECRET_DATA_RE.test(lower)) return true;
 const dot = lower.lastIndexOf(".");
 if (dot > 0 && SECRET_EXTENSIONS.has(lower.slice(dot + 1))) return true;
 return false;
}

function looksLikeDomainSegment(segment: string): boolean {
 const lower = segment.toLowerCase();
 if (lower.startsWith("www.")) return true;
 const dot = lower.lastIndexOf(".");
 if (dot <= 0) return false;
 return WEB_TLDS.has(lower.slice(dot + 1));
}

function isValidFilename(base: string, hasDir: boolean): boolean {
 if (!base || base.startsWith(".")) return false;
 if (isSecretBasename(base)) return false;
 if (hasDir ? PATH_EXTENSIONLESS.has(base) : BARE_EXTENSIONLESS.has(base)) return true;
 const dot = base.lastIndexOf(".");
 if (dot <= 0 || dot === base.length - 1) return false;
 const stem = base.slice(0, dot);
 const ext = base.slice(dot + 1).toLowerCase();
 if (!stem || !/^[A-Za-z0-9_]/.test(stem)) return false;
 if (!hasDir) {
  if (base.includes("@")) return false;
  if (BARE_DENYLIST.has(base.toLowerCase())) return false;
  return BARE_EXTENSIONS.has(ext);
 }
 return BARE_EXTENSIONS.has(ext) || PATH_ONLY_EXTENSIONS.has(ext);
}

/** Normalize a raw path/link target to a clean local file path string with no URL scheme
 *  and no line/column suffix, or null when invalid, external, secret, dotfile, or traversal. */
function normalizeFilePath(raw: string, opts: { allowBare: boolean; fromLink: boolean }): string | null {
 let s = raw.trim();
 if (opts.fromLink && s.startsWith("<") && s.endsWith(">")) s = s.slice(1, -1).trim();
 if (!s || s.length > MAX_PATH_LEN || hasControlOrBidi(s)) return null;

 // Handle local file:// URLs; reject remote file:// hosts and all other URL schemes.
 let decoded = false;
 if (s.length >= 7 && s.slice(0, 7).toLowerCase() === "file://") {
  const rest = s.slice(7);
  const slash = rest.indexOf("/");
  if (slash < 0) return null;
  const authority = rest.slice(0, slash);
  if (authority !== "" && authority.toLowerCase() !== "localhost") return null;
  let pathPart = rest.slice(slash);
  const hash = pathPart.indexOf("#");
  if (hash >= 0) pathPart = pathPart.slice(0, hash);
  const query = pathPart.indexOf("?");
  if (query >= 0) pathPart = pathPart.slice(0, query);
  const unescaped = percentDecodeUtf8(pathPart);
  if (unescaped === null) return null;
  s = unescaped;
  decoded = true;
  if (s.length >= 3 && s[0] === "/" && WINDOWS_DRIVE_RE.test(s.slice(1))) s = s.slice(1);
 } else {
  if (s.startsWith("//") || s.startsWith("\\\\")) return null;
  if (s.startsWith("#")) return null;
  // A bare basename followed by a line number (app.ts:42) looks like a URI scheme.
  if (SCHEME_RE.test(s.replace(LINE_COLON_RE, "")) && !WINDOWS_DRIVE_RE.test(s)) return null;
  if (opts.fromLink) {
   const hash = s.indexOf("#");
   if (hash >= 0) s = s.slice(0, hash);
   const query = s.indexOf("?");
   if (query >= 0) s = s.slice(0, query);
   const unescaped = percentDecodeUtf8(s);
   if (unescaped === null) return null;
   s = unescaped;
   decoded = true;
  }
 }

 if (!s || s.length > MAX_PATH_LEN || hasControlOrBidi(s)) return null;

 // Strip line/column suffixes (#L10-L20, :42:10).
 s = s.replace(LINE_HASH_RE, "");
 // Keep Windows drive colon intact when stripping :line:col.
 const drivePrefix = WINDOWS_DRIVE_RE.test(s) ? s.slice(0, 2) : "";
 let body = drivePrefix ? s.slice(2) : s;
 body = body.replace(LINE_COLON_RE, "");
 s = drivePrefix + body;

 if (!s || s.endsWith("/") || s.endsWith("\\")) return null;
 if (EMAIL_RE.test(s)) return null;

 // Normalize path prefix and separators.
 let prefix = "";
 let rest = s;
 if (WINDOWS_DRIVE_RE.test(s)) {
  prefix = s.slice(0, 2) + "/";
  rest = s.slice(3).replace(/\\/g, "/");
 } else {
  if (s.includes("\\")) return null;
  if (s.startsWith("//")) return null;
  if (s.startsWith("/")) {
   prefix = "/";
   rest = s.slice(1);
  } else if (s.startsWith("~/")) {
   prefix = "~/";
   rest = s.slice(2);
  } else {
   while (rest.startsWith("./")) rest = rest.slice(2);
  }
 }

 if (!rest) return null;
 const rawSegments = rest.split("/");
 const segments: string[] = [];
 for (const seg of rawSegments) {
  if (seg === "") continue;
  if (seg === "." || seg === ".." || seg.startsWith(".")) return null;
  if (/[<>"|?*`]/.test(seg)) return null;
  if (!decoded && /\s/.test(seg)) return null;
  if (seg.trim() !== seg) return null;
  segments.push(seg);
 }
 if (segments.length === 0) return null;

 const hasDir = prefix !== "" || segments.length > 1;
 if (prefix === "" && segments.length > 1 && looksLikeDomainSegment(segments[0]!)) return null;

 const base = segments[segments.length - 1]!;
 if (!hasDir && !opts.allowBare) return null;
 if (!isValidFilename(base, hasDir)) return null;

 const normalized = prefix + segments.join("/");
 return normalized.length <= MAX_PATH_LEN ? normalized : null;
}

const DELIMITERS = new Set([
 ",", ";", "=", "(", ")", "[", "]", "{", "}", "<", ">", "\"", "'", "`", "*", "~", "—", "–", "\u201c", "\u201d", "\u2018", "\u2019",
]);

function mightContainFile(text: string): boolean {
 if (text.length < 3) return false;
 if (text.includes(".") || text.includes("/") || text.includes("\\")) return true;
 for (const name of BARE_EXTENSIONLESS) {
  if (text.includes(name)) return true;
 }
 return false;
}

function isWhitespace(ch: string): boolean {
 return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v" || ch === "\u00a0";
}

function stripOuterWrapper(text: string, start: number, end: number): [number, number] {
 while (start < end && DELIMITERS.has(text[start]!)) start++;
 while (end > start && (DELIMITERS.has(text[end - 1]!) || text[end - 1] === "." || text[end - 1] === ":" || text[end - 1] === "!" || text[end - 1] === "?")) end--;
 return [start, end];
}

const OPAQUE_SCHEME_RE = /^(?:data|javascript|vbscript|blob|mailto):/i;

/** Scan plain text for valid local file path spans in left-to-right order. */
function scanFileSpans(text: string): FileSpan[] {
 if (!mightContainFile(text)) return [];
 const spans: FileSpan[] = [];
 const len = text.length;
 let i = 0;

 while (i < len) {
  while (i < len && isWhitespace(text[i]!)) i++;
  if (i >= len) break;
  const chunkStart = i;
  while (i < len && !isWhitespace(text[i]!)) i++;
  const chunkEnd = i;

  const [chunkUwStart, chunkUwEnd] = stripOuterWrapper(text, chunkStart, chunkEnd);
  if (OPAQUE_SCHEME_RE.test(text.slice(chunkUwStart, chunkUwEnd))) continue;

  // Split chunk on comma/semicolon first so `a.ts,https://example.com/b.ts` isolates each item.
  let segStart = chunkStart;
  while (segStart < chunkEnd) {
   let segEnd = segStart;
   while (segEnd < chunkEnd && text[segEnd] !== "," && text[segEnd] !== ";") segEnd++;

   const [uwStart, uwEnd] = stripOuterWrapper(text, segStart, segEnd);
   const unwrapped = text.slice(uwStart, uwEnd);

   // Whole-segment URL/email checks before sub-splitting.
   if (unwrapped.includes("://")) {
    if (unwrapped.slice(0, 7).toLowerCase() === "file://") {
     const path = normalizeFilePath(unwrapped, { allowBare: false, fromLink: false });
     if (path) spans.push({ start: uwStart, end: uwEnd, raw: unwrapped, path });
    }
    segStart = segEnd + 1;
    continue;
   }
   if (EMAIL_RE.test(unwrapped)) {
    segStart = segEnd + 1;
    continue;
   }

   // Sub-split on wrapper/delimiter characters (keeping `~/` intact when `~` starts a home path).
   let subStart = segStart;
   while (subStart < segEnd) {
    while (subStart < segEnd && DELIMITERS.has(text[subStart]!) && !(text[subStart] === "~" && text[subStart + 1] === "/")) {
     subStart++;
    }
    if (subStart >= segEnd) break;
    let subEnd = subStart;
    while (subEnd < segEnd) {
     const ch = text[subEnd]!;
     if (DELIMITERS.has(ch) && !(ch === "~" && subEnd === subStart && text[subEnd + 1] === "/")) break;
     subEnd++;
    }

    let candEnd = subEnd;
    while (candEnd > subStart) {
     const last = text[candEnd - 1]!;
     if (last === "." || last === ":" || last === "!" || last === "?") candEnd--;
     else break;
    }

    if (candEnd > subStart) {
     const candidate = text.slice(subStart, candEnd);
     const prevChar = subStart > 0 ? text[subStart - 1]! : "";
     const nextChar = candEnd < len ? text[candEnd]! : "";
     // Skip email tail (`alice@copy.md`) and function calls (`foo.ts()`).
     const blockedPrev = prevChar === "@" && !candidate.startsWith("/");
     const blockedNext = nextChar === "(" && !candidate.includes("/") && !candidate.includes("\\");
     if (!blockedPrev && !blockedNext) {
      const path = normalizeFilePath(candidate, { allowBare: true, fromLink: false });
      if (path) spans.push({ start: subStart, end: candEnd, raw: candidate, path });
     }
    }
    subStart = subEnd + 1;
   }
   segStart = segEnd + 1;
  }
 }

 return spans;
}

/** Strip fenced code blocks (``` or ~~~) from raw Markdown text. */
function stripFencedCodeBlocks(text: string): string {
 const lines = text.split("\n");
 const kept: string[] = [];
 let fenceChar = "";
 let fenceLen = 0;

 for (const line of lines) {
  const trimmed = line.trimStart();
  if (!fenceChar) {
   const m = /^(`{3,}|~{3,})/.exec(trimmed);
   if (m) {
    fenceChar = m[1]![0]!;
    fenceLen = m[1]!.length;
    continue;
   }
   kept.push(line);
  } else {
   const closeRe = fenceChar === "`" ? /^`+\s*$/ : /^~+\s*$/;
   if (closeRe.test(trimmed) && trimmed.trimEnd().length >= fenceLen) {
    fenceChar = "";
    fenceLen = 0;
   }
  }
 }
 return kept.join("\n");
}

/** Extract local file paths from raw Markdown text, skipping fenced code blocks and external links. */
function extractFromMarkdown(text: string, add: (path: string) => void): void {
 if (!mightContainFile(text)) return;
 const body = stripFencedCodeBlocks(text);
 const len = body.length;
 let i = 0;
 let plainStart = 0;

 const flushPlain = (end: number) => {
  if (end <= plainStart) return;
  for (const span of scanFileSpans(body.slice(plainStart, end))) add(span.path);
 };

 while (i < len) {
  const ch = body[i]!;

  // Inline code span: `...`
  if (ch === "`") {
   let ticks = 1;
   while (i + ticks < len && body[i + ticks] === "`") ticks++;
   const closer = body.indexOf("`".repeat(ticks), i + ticks);
   if (closer >= 0) {
    flushPlain(i);
    const code = body.slice(i + ticks, closer);
    if (!code.includes("\n")) {
     for (const span of scanFileSpans(code)) add(span.path);
    }
    i = closer + ticks;
    plainStart = i;
    continue;
   }
   i += ticks;
   continue;
  }

  // Markdown link or image: [label](target) or ![alt](target)
  if (ch === "[" || (ch === "!" && body[i + 1] === "[")) {
   const labelStart = ch === "!" ? i + 2 : i + 1;
   let labelEnd = -1;
   let bracketDepth = 1;
   for (let j = labelStart; j < len; j++) {
    const c = body[j]!;
    if (c === "\\") { j++; continue; }
    if (c === "\n") break;
    if (c === "[") bracketDepth++;
    else if (c === "]") {
     bracketDepth--;
     if (bracketDepth === 0) { labelEnd = j; break; }
    }
   }
   if (labelEnd >= 0 && body[labelEnd + 1] === "(") {
    let parenDepth = 1;
    let targetEnd = -1;
    for (let j = labelEnd + 2; j < len; j++) {
     const c = body[j]!;
     if (c === "\\") { j++; continue; }
     if (c === "\n") break;
     if (c === "(") parenDepth++;
     else if (c === ")") {
      parenDepth--;
      if (parenDepth === 0) { targetEnd = j; break; }
     }
    }
    if (targetEnd >= 0) {
     flushPlain(i);
     const rawInner = body.slice(labelEnd + 2, targetEnd).trim();
     let target = rawInner;
     if (rawInner.startsWith("<")) {
      const gt = rawInner.indexOf(">");
      if (gt > 0) target = rawInner.slice(1, gt);
     } else {
      const ws = rawInner.search(/\s/);
      if (ws >= 0) target = rawInner.slice(0, ws);
     }
     const normalized = normalizeFilePath(target, { allowBare: true, fromLink: true });
     if (normalized) add(normalized);
     i = targetEnd + 1;
     plainStart = i;
     continue;
    }
   }
  }

  i++;
 }
 flushPlain(len);
}

const SKIP_ENTRY_KINDS = new Set(["terminal", "turn_end", "thinking"]);
const STEP_PATH_KEYS = ["path", "file", "file_path", "filepath", "target"] as const;

/** Extract unique local file paths mentioned in transcript entries, ordered most-recent entry first. */
export function filesInEntries(entries: readonly Entry[]): string[] {
 const seen = new Set<string>();
 const out: string[] = [];
 const add = (path: string) => {
  if (seen.has(path)) return;
  seen.add(path);
  out.push(path);
 };

 for (let i = entries.length - 1; i >= 0; i--) {
  const entry = entries[i];
  if (!entry || SKIP_ENTRY_KINDS.has(entry.kind)) continue;

  if (entry.kind === "user") {
   const raw = entry.text ?? "";
   const parsed = parseAttachmentPrompt(raw);
   extractFromMarkdown(parsed ? parsed.caption : raw, add);
   continue;
  }

  if (entry.kind === "reply") {
   if (entry.text) extractFromMarkdown(entry.text, add);
   continue;
  }

  if (entry.kind === "step") {
   for (const key of STEP_PATH_KEYS) {
    const val = entry[key];
    if (typeof val === "string") {
     const path = normalizeFilePath(val, { allowBare: true, fromLink: false });
     if (path) add(path);
    }
   }
   for (const field of [entry.detail, entry.intent, entry.title, entry.text, entry.body]) {
    if (typeof field === "string" && field) extractFromMarkdown(field, add);
   }
   continue;
  }

  if (entry.kind === "plan" && Array.isArray(entry.items)) {
   for (const item of entry.items) {
    if (item?.text) extractFromMarkdown(item.text, add);
    if (item?.blocker) extractFromMarkdown(item.blocker, add);
   }
  }

  if (entry.kind === "ask") {
   if (Array.isArray(entry.questions)) {
    for (const q of entry.questions) {
     if (q?.question) extractFromMarkdown(q.question, add);
    }
   }
   if (Array.isArray(entry.answer)) {
    for (const ans of entry.answer) {
     if (typeof ans === "string") extractFromMarkdown(ans, add);
    }
   }
  }

  for (const field of [entry.title, entry.text, entry.body, entry.detail]) {
   if (typeof field === "string" && field) extractFromMarkdown(field, add);
  }
 }

 return out;
}

function hasAnyClass(el: Element, names: readonly string[]): boolean {
 const cls = typeof el.className === "string" ? el.className : "";
 if (!cls) return false;
 const tokens = cls.split(/\s+/);
 for (const name of names) {
  if (tokens.includes(name)) return true;
 }
 return false;
}

function shouldSkipElement(el: HTMLElement): boolean {
 const tag = el.tagName.toLowerCase();
 if (SKIP_TAGS.has(tag)) return true;
 if (hasAnyClass(el, SKIP_CLASSES)) return true;
 if (el.getAttribute?.("contenteditable") === "true") return true;
 // Multiline <code> blocks (e.g. readableMarkdown) are code blocks, not inline filenames.
 if (tag === "code" && (el.textContent ?? "").includes("\n")) return true;
 return false;
}

function createFileButton(doc: Document, raw: string, path: string, open: (path: string) => void): HTMLButtonElement {
 const btn = doc.createElement("button");
 btn.type = "button";
 btn.className = "chat-file-link";
 btn.textContent = raw;
 btn.title = path;
 btn.setAttribute("data-file-path", path);
 if (btn.dataset) btn.dataset.filePath = path;
 btn.addEventListener("click", (e: Event) => {
  e.preventDefault();
  e.stopPropagation();
  open(path);
 });
 boundLinks.add(btn);
 return btn;
}

function decorateAnchor(anchor: HTMLElement, open: (path: string) => void): void {
 if (boundLinks.has(anchor) || hasAnyClass(anchor, ["chat-file-link"])) return;
 const href = anchor.getAttribute?.("href") ?? "";
 if (!href) return;
 const path = normalizeFilePath(href, { allowBare: true, fromLink: true });
 if (!path) return;

 const existing = typeof anchor.className === "string" ? anchor.className.trim() : "";
 anchor.className = existing ? `${existing} chat-file-link` : "chat-file-link";
 anchor.setAttribute("data-file-path", path);
 if (anchor.dataset) anchor.dataset.filePath = path;
 if (!anchor.title) anchor.title = path;
 anchor.addEventListener("click", (e: Event) => {
  e.preventDefault();
  e.stopPropagation();
  open(path);
 });
 boundLinks.add(anchor);
}

function replaceTextNode(doc: Document, textNode: Node, spans: readonly FileSpan[], open: (path: string) => void): void {
 const parent = textNode.parentNode;
 if (!parent) return;
 const text = textNode.textContent ?? "";
 let cursor = 0;
 for (const span of spans) {
  if (span.start > cursor) {
   parent.insertBefore(doc.createTextNode(text.slice(cursor, span.start)), textNode);
  }
  parent.insertBefore(createFileButton(doc, span.raw, span.path, open), textNode);
  cursor = span.end;
 }
 if (cursor < text.length) {
  parent.insertBefore(doc.createTextNode(text.slice(cursor)), textNode);
 }
 parent.removeChild(textNode);
}

/** Safely decorate rendered chat row filenames with `.chat-file-link` clickable accessible
 *  controls without altering surrounding text, code blocks/copy controls, or external links. */
export function linkChatFiles(container: HTMLElement, open: (path: string) => void): void {
 if (!container) return;
 const doc = container.ownerDocument ?? (typeof document !== "undefined" ? document : null);
 if (!doc) return;

 const walk = (el: HTMLElement) => {
  if (shouldSkipElement(el)) return;
  const tag = el.tagName.toLowerCase();
  if (tag === "a") {
   decorateAnchor(el, open);
   return;
  }

  for (const child of Array.from(el.childNodes)) {
   if (child.nodeType === 3) {
    const text = child.textContent ?? "";
    const spans = scanFileSpans(text);
    if (spans.length > 0) replaceTextNode(doc, child, spans, open);
   } else if (child.nodeType === 1) {
    walk(child as HTMLElement);
   }
  }
 };

 walk(container);
}
