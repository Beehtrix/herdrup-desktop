import { expect, test } from "bun:test";
import { filterGramFiles, mergeGramFiles } from "../src/chatToolFiles";
import type { GramAgentFile } from "../src/mygo";

function item(overrides: Partial<GramAgentFile> & { id: string; name: string }): GramAgentFile {
 return {
  mime: "text/plain",
  size: 120,
  sizeLabel: "120 B",
  typeLabel: "Text",
  createdUnixMs: 1_700_000_000_000,
  fromAgent: true,
  previewKind: "text",
  previewable: true,
  openable: true,
  ...overrides,
 };
}

test("mergeGramFiles preserves newest-first order and deduplicates overlapping page cursors by message ID", () => {
 const page1 = [item({ id: "g-3", name: "report.md" }), item({ id: "g-2", name: "chart.png", typeLabel: "PNG" })];
 const page2 = [item({ id: "g-2", name: "chart.png", typeLabel: "PNG" }), item({ id: "g-1", name: "archive.zip", typeLabel: "ZIP", previewKind: "none", previewable: false })];
 const merged = mergeGramFiles(page1, page2);
 expect(merged.map(f => f.id)).toEqual(["g-3", "g-2", "g-1"]);
});

test("filterGramFiles matches filename, type label, direction, and expired status without dropping case-insensitive hits", () => {
 const files = [
  item({ id: "g-1", name: "architecture-notes.md", typeLabel: "Markdown", mime: "text/markdown", fromAgent: true }),
  item({ id: "g-2", name: "screenshot.png", typeLabel: "PNG", mime: "image/png", fromAgent: false }),
  item({ id: "g-3", name: "bundle.zip", typeLabel: "ZIP", mime: "application/zip", expired: true, previewKind: "none", previewable: false, openable: false }),
 ];

 expect(filterGramFiles(files, "NOTES").map(f => f.id)).toEqual(["g-1"]);
 expect(filterGramFiles(files, "png").map(f => f.id)).toEqual(["g-2"]);
 expect(filterGramFiles(files, "sent").map(f => f.id)).toEqual(["g-2"]);
 expect(filterGramFiles(files, "expired").map(f => f.id)).toEqual(["g-3"]);
 expect(filterGramFiles(files, "").map(f => f.id)).toEqual(["g-1", "g-2", "g-3"]);
});
