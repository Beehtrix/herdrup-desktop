import { expect, test } from "bun:test";
import { filesInEntries, linkChatFiles } from "../src/chatFiles";
import { paneAttachmentPrompt } from "../src/chatAttachments";
import type { Entry } from "../src/interactionModel";

/** Minimal standard-DOM node tree (nodeType 1 / 3) for testing browser-DOM traversal in Bun. */
class StdNode {
 parentNode: StdElement | null = null;
 readonly childNodes: StdNode[] = [];
 constructor(
  readonly nodeType: 1 | 3,
  readonly ownerDocument: StdDocument,
  public textContent: string = "",
 ) {}
}

class StdElement extends StdNode {
 className = "";
 type = "";
 title = "";
 readonly dataset: Record<string, string> = {};
 readonly attributes = new Map<string, string>();
 private readonly listeners = new Map<string, ((e: Event) => void)[]>();
 constructor(readonly tagName: string, doc: StdDocument) {
  super(1, doc, "");
 }
 setAttribute(name: string, value: string) { this.attributes.set(name, value); }
 getAttribute(name: string) { return this.attributes.get(name) ?? null; }
 appendChild<T extends StdNode>(node: T): T {
  node.parentNode = this;
  this.childNodes.push(node);
  return node;
 }
 insertBefore<T extends StdNode>(node: T, ref: StdNode | null): T {
  node.parentNode = this;
  const idx = ref ? this.childNodes.indexOf(ref) : -1;
  if (idx < 0) this.childNodes.push(node);
  else this.childNodes.splice(idx, 0, node);
  return node;
 }
 removeChild<T extends StdNode>(node: T): T {
  const idx = this.childNodes.indexOf(node);
  if (idx >= 0) this.childNodes.splice(idx, 1);
  node.parentNode = null;
  return node;
 }
 addEventListener(type: string, fn: (e: Event) => void) {
  const list = this.listeners.get(type) ?? [];
  list.push(fn);
  this.listeners.set(type, list);
 }
 click() {
  const event = new Event("click", { bubbles: true, cancelable: true });
  let stopped = false;
  const origStop = event.stopPropagation.bind(event);
  event.stopPropagation = () => { stopped = true; origStop(); };
  let cur: StdElement | null = this;
  while (cur && !stopped) {
   for (const fn of [...(cur.listeners.get("click") ?? [])]) fn(event);
   cur = cur.parentNode;
  }
  return event;
 }
 fullText(): string {
  if (this.childNodes.length === 0) return this.textContent;
  return this.childNodes.map(c => c.nodeType === 3 ? c.textContent : (c as StdElement).fullText()).join("");
 }
 findAll(pred: (el: StdElement) => boolean): StdElement[] {
  const out: StdElement[] = [];
  for (const child of this.childNodes) {
   if (child.nodeType === 1) {
    const el = child as StdElement;
    if (pred(el)) out.push(el);
    out.push(...el.findAll(pred));
   }
  }
  return out;
 }
}

class StdDocument {
 createElement(tag: string) { return new StdElement(tag.toUpperCase(), this); }
 createTextNode(text: string) { return new StdNode(3, this, text); }
}

function entry(kind: string, id: string, extra: Partial<Entry> = {}): Entry {
 return { kind, id, ts_ms: 1000, ...extra };
}

test("filesInEntries extracts unique recent-first paths across user, reply, steps, and local markdown links", () => {
 const entries: Entry[] = [
  entry("user", "u1", { text: "Please inspect ./README.md and src/old.ts:12:4, then app.ts:42." }),
  entry("step", "s1", { tool: "read", detail: "src/interaction.ts", intent: "Read source" }),
  entry("step", "s2", { tool: "edit", file_path: "src/chatFiles.ts:99", intent: "Write module" }),
  entry("reply", "r1", {
   text: [
    "Updated [copy.md](docs/copy.md#intro) and `README.md#L10-L20`.",
    "Also checked ![hero](assets/trail.webp) and [notes](file:///Users/me/notes.md).",
   ].join("\n"),
  }),
  entry("user", "u2", {
   text: paneAttachmentPrompt("Compare copy.md with C:\\work\\repo\\main.rs:5", [
    { name: "photo.png", isImage: true, messageID: "gram-1" },
   ]),
  }),
 ];

 expect(filesInEntries(entries)).toEqual([
  "copy.md",
  "C:/work/repo/main.rs",
  "docs/copy.md",
  "README.md",
  "assets/trail.webp",
  "/Users/me/notes.md",
  "src/chatFiles.ts",
  "src/interaction.ts",
  "src/old.ts",
  "app.ts",
 ]);
});

test("filesInEntries skips fenced code blocks, external URLs, emails, secrets, dotfiles, traversals, and prose false positives", () => {
 const entries: Entry[] = [
  entry("thinking", "t1", { text: "Internal thought about secret-plan.md" }),
  entry("terminal", "term1", { text: "ignored.ts" }),
  entry("turn_end", "end1", { status: "done", text: "ignored2.ts" }),
  entry("reply", "r1", {
   text: [
    "```ts",
    "const x = 'src/inside-fence.ts';",
    "// copy.md",
    "```",
    "~~~sh",
    "cat src/tilde-fence.ts",
    "~~~",
    "External: https://example.com/docs/copy.md, http://localhost:3000/index.html, [copy.md](https://example.com/copy.md).",
    "Schemes: mailto:alice@copy.md, javascript:copy.md, data:text/html,index.html, file://evil.com/share/copy.md.",
    "Emails: alice@example.com, bob@copy.md.",
    "Dotfiles & secrets: .env, .env.local, ~/.ssh/id_rsa, config/.secrets.json, .git/config, credentials.json, secrets.yaml, server.key, cert.pem, /etc/passwd, id_ed25519.pub.",
    "Traversals: ../outside.ts, src/../secret.ts, [bad](%2e%2e/etc/passwd).",
    "Domains & prose: example.com/foo.ts, github.com/a/b/c.ts, Node.js, Next.js, console.log, e.target, foo.ts(), light/dark, jerryfane/herdrup-desktop, v1.2.3, 0.1.2-preview.2.",
    "Only valid file: ~/docs/guide.md.",
   ].join("\n"),
  }),
 ];

 expect(filesInEntries(entries)).toEqual(["~/docs/guide.md"]);
});

test("linkChatFiles decorates filenames, inline code, and local anchors while preserving text, code copy, and external links", () => {
 const doc = new StdDocument();
 const root = doc.createElement("div");
 const opened: string[] = [];
 let externalClicks = 0;
 let copyClicks = 0;

 // Simulates chatMarkdown's delegated external-link handler on the container.
 root.addEventListener("click", () => { externalClicks++; });

 // Prose paragraph with bare filenames, punctuation, and line/col suffix.
 const p = doc.createElement("p");
 p.appendChild(doc.createTextNode("Open copy.md for final copy, "));
 const inlineCode = doc.createElement("code");
 inlineCode.appendChild(doc.createTextNode("src/chatFiles.ts:42:10"));
 p.appendChild(inlineCode);
 p.appendChild(doc.createTextNode(", or (trail.webp). Ignore https://example.com/a.md and .env and alice@copy.md."));
 root.appendChild(p);

 // Local markdown anchor vs external markdown anchor.
 const pLinks = doc.createElement("p");
 const localA = doc.createElement("a");
 localA.setAttribute("href", "docs/copy.md#section");
 localA.appendChild(doc.createTextNode("final copy"));
 const extA = doc.createElement("a");
 extA.setAttribute("href", "https://example.com/copy.md");
 extA.appendChild(doc.createTextNode("copy.md"));
 pLinks.appendChild(localA);
 pLinks.appendChild(doc.createTextNode(" / "));
 pLinks.appendChild(extA);
 root.appendChild(pLinks);

 // Code block with copy button: must remain untouched.
 const codeHost = doc.createElement("div");
 codeHost.className = "chat-code";
 const gcode = doc.createElement("div");
 gcode.className = "gcode";
 const pre = doc.createElement("pre");
 pre.appendChild(doc.createTextNode("import './copy.md';\nconst f = 'src/chatFiles.ts';"));
 const copyBtn = doc.createElement("button");
 copyBtn.className = "gcode-copy";
 copyBtn.appendChild(doc.createTextNode("Copy"));
 copyBtn.addEventListener("click", (e) => { e.stopPropagation(); copyClicks++; });
 gcode.appendChild(pre);
 gcode.appendChild(copyBtn);
 codeHost.appendChild(gcode);
 root.appendChild(codeHost);

 const beforeText = root.fullText();
 linkChatFiles(root as unknown as HTMLElement, path => opened.push(path));
 // Idempotency: calling twice must not duplicate buttons or listeners.
 linkChatFiles(root as unknown as HTMLElement, path => opened.push(path));

 expect(root.fullText()).toBe(beforeText);

 const links = root.findAll(el => el.className.split(/\s+/).includes("chat-file-link"));
 expect(links.map(l => [l.tagName, l.fullText(), l.getAttribute("data-file-path")])).toEqual([
  ["BUTTON", "copy.md", "copy.md"],
  ["BUTTON", "src/chatFiles.ts:42:10", "src/chatFiles.ts"],
  ["BUTTON", "trail.webp", "trail.webp"],
  ["A", "final copy", "docs/copy.md"],
 ]);

 // Clicking each decorated link calls open() with normalized path and stops propagation.
 for (const link of links) link.click();
 expect(opened).toEqual(["copy.md", "src/chatFiles.ts", "trail.webp", "docs/copy.md"]);
 expect(externalClicks).toBe(0);

 // External link still bubbles to external handler and never calls open().
 extA.click();
 expect(externalClicks).toBe(1);
 expect(opened).toHaveLength(4);

 // Code block copy button still works and pre has no .chat-file-link inside.
 expect(codeHost.findAll(el => el.className.includes("chat-file-link"))).toHaveLength(0);
 copyBtn.click();
 expect(copyClicks).toBe(1);
});

test("seeded fuzz: 320 boundary inputs obey safety, normalization, text-preservation, and idempotency invariants", () => {
 // Deterministic xorshift32 PRNG.
 let seed = 0x5eed1234;
 const next = () => {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return (seed >>> 0) / 0x100000000;
 };
 const pick = <T>(arr: readonly T[]): T => arr[Math.floor(next() * arr.length)]!;

 const fragments = [
  "copy.md", "src/chatFiles.ts:42:10", "./README.md#L1-L9", "/Users/me/index.html",
  "~/docs/guide.md", "C:\\work\\app.rs:7", "assets/trail.webp", "Makefile", "Dockerfile",
  "https://example.com/copy.md", "http://localhost:8080/app.ts", "mailto:a@copy.md",
  "javascript:alert(1)", "data:text/html,index.html", "file:///Users/me/notes.md",
  "file://evil.com/share/notes.md", "alice@example.com", "bob@copy.md",
  ".env", ".env.local", ".git/config", "~/.ssh/id_rsa", "dir/.hidden.ts",
  "credentials.json", "secrets.yaml", "private.key", "cert.pem", "/etc/passwd",
  "../escape.ts", "a/../b.ts", "%2e%2e/etc/passwd", "example.com/foo.ts",
  "Node.js", "Next.js", "console.log", "foo.ts()", "v1.2.3", "light/dark",
  "`inline.ts`", "```ts\nfenced.ts\n```", "[lbl](docs/a.md#top)", "[ext](https://x.io/b.md)",
  "unbalanced `backtick", "[unclosed(paren.md", "\u0000bad.ts", "\u202erev.ts",
  "a.ts,b.md;c.json", "(wrap.ts).", "\"quoted.css\"", "emoji-\ud83d\ude80.md",
 ];
 const joins = [" ", "\n", ", ", " (", ") ", ": ", " — ", "\t", " / "];

 const secretExts = new Set(["pem", "key", "p12", "pfx", "jks", "keystore", "kdbx", "ovpn", "ppk", "htpasswd", "secret", "secrets"]);
 const assertValidPath = (p: string) => {
  expect(p.length).toBeGreaterThan(0);
  expect(p.length).toBeLessThanOrEqual(4096);
  expect(p).not.toMatch(/^(?:https?|file|mailto|javascript|data|vbscript|blob):/i);
  expect(p).not.toMatch(/:\d+(?::\d+)?(?:-\d+(?::\d+)?)?$/);
  expect(p).not.toMatch(/#L\d+/i);
  expect(p).not.toMatch(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/);
  const withoutPrefix = p.replace(/^(?:[A-Za-z]:\/|~\/|\/)/, "");
  for (const seg of withoutPrefix.split("/")) {
   expect(seg.length).toBeGreaterThan(0);
   expect(seg.startsWith(".")).toBe(false);
  }
  const base = withoutPrefix.split("/").pop()!.toLowerCase();
  const dot = base.lastIndexOf(".");
  if (dot > 0) expect(secretExts.has(base.slice(dot + 1))).toBe(false);
  expect(["id_rsa", "id_ed25519", "passwd", "shadow", "credentials.json", "secrets.yaml"]).not.toContain(base);
 };

 for (let i = 0; i < 320; i++) {
  const count = 1 + Math.floor(next() * 8);
  let text = "";
  for (let j = 0; j < count; j++) {
   if (j > 0) text += pick(joins);
   text += pick(fragments);
  }

  const extracted = filesInEntries([entry("reply", `fuzz-${i}`, { text })]);
  expect(new Set(extracted).size).toBe(extracted.length);
  for (const p of extracted) assertValidPath(p);

  const doc = new StdDocument();
  const box = doc.createElement("div");
  const p = doc.createElement("p");
  p.appendChild(doc.createTextNode(text));
  box.appendChild(p);
  const opened: string[] = [];
  linkChatFiles(box as unknown as HTMLElement, path => opened.push(path));
  expect(box.fullText()).toBe(text);
  const firstCount = box.findAll(el => el.className.includes("chat-file-link")).length;
  linkChatFiles(box as unknown as HTMLElement, path => opened.push(path));
  const secondLinks = box.findAll(el => el.className.includes("chat-file-link"));
  expect(secondLinks).toHaveLength(firstCount);
  for (const link of secondLinks) {
   const fp = link.getAttribute("data-file-path")!;
   assertValidPath(fp);
  }
 }
});
