import { describe, expect, test } from "bun:test";
import { Marked } from "marked";
import { chatMathExtension } from "../src/chatMath";
import {
 chatReplyImageExtension,
 normalizeLocalImagePath,
 rewriteLocalHtmlImgTags,
} from "../src/chatReplyImage";

const marked = new Marked(chatMathExtension, chatReplyImageExtension);

describe("normalizeLocalImagePath", () => {
 test("accepts valid Unix, Windows drive, and local file:// paths", () => {
  expect(normalizeLocalImagePath("/tmp/shot.png")).toBe("/tmp/shot.png");
  expect(normalizeLocalImagePath("/tmp/./a//b.png")).toBe("/tmp/a/b.png");
  expect(normalizeLocalImagePath("file:///tmp/my%20shot.png")).toBe("/tmp/my shot.png");
  expect(normalizeLocalImagePath("file://localhost/var/tmp/chart.webp")).toBe("/var/tmp/chart.webp");
  expect(normalizeLocalImagePath("C:\\Users\\demo\\shot.png")).toBe("C:/Users/demo/shot.png");
  expect(normalizeLocalImagePath("C:/Users/demo/shot.png")).toBe("C:/Users/demo/shot.png");
 });

 test("rejects traversal, remote schemes, non-local file://, UNC, and control chars", () => {
  const bad = [
   "",
   "/",
   "relative/shot.png",
   "~/shot.png",
   "/tmp/../etc/passwd",
   "file:///tmp/%2e%2e/secret.png",
   "file://evil.example/tmp/shot.png",
   "https://example.com/pixel.png",
   "http://127.0.0.1/a.png",
   "data:image/png;base64,AAAA",
   "javascript:alert(1)",
   "\\\\server\\share\\shot.png",
   "\\\\.\\pipe\\foo",
   "//server/share/shot.png",
   "/tmp/a\0b.png",
   "/tmp/a\nb.png",
   "file:///tmp/bad%ZZ.png",
   "file:///tmp/a%00b.png",
  ];
  for (const input of bad) {
   expect(normalizeLocalImagePath(input)).toBeNull();
  }
 });
});

describe("chatReplyImageExtension", () => {
 test("converts Markdown and HTML local images into safe slots without touching code or math", () => {
  const md = [
   "Inline math $E = mc^2$ before screenshot:",
   "",
   "![Dashboard](/tmp/dash.png)",
   "",
   `<img src="/tmp/a&amp;b.webp" alt="Chart" onerror="alert(1)" />`,
   "",
   "Remote ignored: ![remote](https://example.com/x.png)",
   "",
   "Inline code ignored: `![code](/tmp/code.png)` and `<img src=\"/tmp/code2.png\">`",
   "",
   "```md",
   "![fenced](/tmp/fenced.png)",
   "<img src=\"/tmp/fenced2.png\">",
   "```",
   "",
   "<!-- <img src=\"/tmp/comment.png\"> -->",
  ].join("\n");

  const html = marked.parse(md, { async: false }) as string;

  // Math still rendered by chatMathExtension untouched.
  expect(html).toContain("chat-math");
  expect(html).toContain("E = mc^2");

  // Local Markdown + HTML images turned into slots.
  expect(html).toContain('data-reply-image-path="/tmp/dash.png"');
  expect(html).toContain('data-reply-image-alt="Dashboard"');
  expect(html).toContain('data-reply-image-path="/tmp/a&amp;b.webp"');
  expect(html).toContain('data-reply-image-alt="Chart"');

  // Event handler attribute was never copied to the slot.
  expect(html).not.toContain("onerror");

  // Remote, inline code, fenced code, and HTML comment images did NOT become slots.
  expect(html).not.toContain('data-reply-image-path="https://');
  expect(html).not.toContain('data-reply-image-path="/tmp/code.png"');
  expect(html).not.toContain('data-reply-image-path="/tmp/code2.png"');
  expect(html).not.toContain('data-reply-image-path="/tmp/fenced.png"');
  expect(html).not.toContain('data-reply-image-path="/tmp/fenced2.png"');
  expect(html).not.toContain('data-reply-image-path="/tmp/comment.png"');
 });

 test("seeded 350-case fuzz/property invariants and linear runtime", () => {
  let seed = 0x5eedc4a71a6en;
  const next = () => {
   seed ^= (seed << 13n) & 0xffffffffffffffffn;
   seed ^= seed >> 7n;
   seed ^= (seed << 17n) & 0xffffffffffffffffn;
   return Number(seed & 0xffffffffn);
  };

  const tokens = [
   "![", "]", "(", ")", "<", ">", "`", "``", "```", "~~~", "\\",
   "<img ", "src=", "alt=", "onerror=alert(1) ", '"', "'", "<!--", "-->", "\n", "\n\n",
   "/tmp/ok.png", "/tmp/../bad.png", "file:///tmp/a%20b.png", "file://evil.com/a.png",
   "https://x/a.png", "javascript:alert(1)", "&amp;", "$x^2$", " ", "![x](/tmp/v.png)",
   '<img src="/tmp/h.png" alt="h">',
  ];

  const start = performance.now();
  const slotPathRe = /data-reply-image-path="([^"]*)"/g;

  for (let c = 0; c < 350; c++) {
   const count = (next() % 40) + 1;
   let s = "";
   for (let j = 0; j < count; j++) s += tokens[next() % tokens.length];

   const html = marked.parse(s, { async: false }) as string;
   for (const match of html.matchAll(slotPathRe)) {
    const rawAttr = match[1]!;
    const decoded = rawAttr
     .replace(/&quot;/g, '"')
     .replace(/&lt;/g, "<")
     .replace(/&gt;/g, ">")
     .replace(/&amp;/g, "&");
    const norm = normalizeLocalImagePath(decoded);
    expect(norm).not.toBeNull();
    expect(norm!.includes("..")).toBe(false);
    expect(/^(https?|javascript|data):/i.test(norm!)).toBe(false);
   }
  }

  // Adversarial linear-time checks on unclosed tags/comments (with and without trailing `>`).
  expect(rewriteLocalHtmlImgTags("<img src=".repeat(20_000))).toContain("<img src=");
  expect(rewriteLocalHtmlImgTags("<img src=".repeat(20_000) + ">")).toContain("<img src=");
  expect(rewriteLocalHtmlImgTags("<!--".repeat(20_000))).toContain("<!--");

  expect(performance.now() - start).toBeLessThan(5000);
 });
});
