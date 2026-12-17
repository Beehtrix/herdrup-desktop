import { expect, test } from "bun:test";
import { PreviewHistory, toolPrompts } from "../src/chatToolsModel";
import { paneAttachmentPrompt } from "../src/chatAttachments";

function file(text: string) {
 return { name: "page.html", mime: "text/html", dataBase64: btoa(text), size: text.length };
}

test("back and forward preserve the selected bytes, and opening another file branches the trail", () => {
 const h = new PreviewHistory();
 h.record("page.html", file("first"));
 h.record("page.html", file("first"));
 h.record("page.html", file("second"));
 h.move(-1);
 expect(h.current?.file).toEqual(file("first"));
 expect(h.canBack).toBe(false);
 expect(h.latest("page.html")?.file).toEqual(file("second"));
 h.move(1);
 expect(h.current?.file).toEqual(file("second"));
 h.move(-1);
 h.record("another/page.html", file("other"));
 expect(h.canForward).toBe(false);
 expect(h.latest("page.html")?.file).toEqual(file("second"));
});

test("history pressure never lets Back resurrect evicted file data", () => {
 const h = new PreviewHistory();
 for (const version of ["removed", "earlier", "recent", "current"]) {
  h.record("page.html", { ...file(version), size: 10 * 1024 * 1024 });
 }
 h.move(-1); h.move(-1); h.move(-1);
 expect(h.current?.file.dataBase64).toBe(btoa("earlier"));
 expect(h.canBack).toBe(false);
 expect(h.files.some(s => s.file.dataBase64 === btoa("removed"))).toBe(false);
});

test("reuse keeps multiline text, not attachment instructions or another author's prompt or reply", () => {
 const text = `Keep the lines\n  ${"x".repeat(240)}`;
 const prompt = { kind: "user", id: "me", text: paneAttachmentPrompt(text, [{ name: "card.png", messageID: "gram-1", isImage: true }]), ts_ms: 100, origin: "mine" };
 const reply = { kind: "reply", id: "answer", text: "Here", ts_ms: 101 };
 expect(toolPrompts([prompt, reply, { ...prompt, id: "guest", author: "guest" }, { ...prompt, id: "bot", origin: "other" }]))
  .toEqual([{ id: "me", time: 100, text, reply: "answer" }]);
 expect(toolPrompts([prompt, { ...prompt, id: "typed", origin: undefined }, reply]))
  .toEqual([{ id: "typed", time: 100, text, reply: "answer" }, { id: "me", time: 100, text }]);
});
