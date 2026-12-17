import { parseAttachmentPrompt } from "./chatAttachments";
import { isMine } from "./chatJumpMine";
import { TURN_START_KINDS, type Entry } from "./interactionModel";

export interface ToolPrompt { id: string; text: string; time: number; reply?: string }

/** Keep the exact reusable text, not the clock popover's clipped single-line excerpt. */
export function toolPrompts(entries: readonly Entry[]): ToolPrompt[] {
 const prompts: ToolPrompt[] = [];
 let current: ToolPrompt | undefined;
 for (const entry of entries) {
  if (TURN_START_KINDS.has(entry.kind) || entry.kind === "turn_end") current = undefined;
  // History includes unmarked prompts typed at the terminal as well as app
  // sends. Only the jump-to-my-last-send shortcut requires an explicit mark.
  if (isMine(entry, false)) {
   const raw = entry.text ?? "";
   const text = parseAttachmentPrompt(raw)?.caption ?? raw;
   if (!text.trim()) continue;
   current = { id: entry.id, time: entry.ts_ms, text };
   prompts.push(current);
  } else if (current && entry.kind === "reply" && !current.reply) current.reply = entry.id;
 }
 return prompts.reverse();
}

export interface PreviewFile { name: string; mime: string; size: number; dataBase64: string }
export interface AttachmentSource { key: string; name: string; load(): Promise<PreviewFile> }
export interface Snapshot { path: string; file: PreviewFile; opened: number; attachment?: AttachmentSource }

/** A version is a read, not a mention. Never persist file contents or pretend a past
 *  mention can retrieve historical bytes from the current filesystem. */
export class PreviewHistory {
 private versions: Snapshot[] = [];
 private trail: Snapshot[] = [];
 private position = -1;
 get current() { return this.trail[this.position]; }
 get canBack() { return this.position > 0; }
 get canForward() { return this.position + 1 < this.trail.length; }
 get files(): readonly Snapshot[] { return this.versions; }
 latest(path: string) { return this.versions.find(s => s.path === path); }
 move(delta: -1 | 1) {
  if (this.trail[this.position + delta]) this.position += delta;
 }
 visit(snapshot: Snapshot) {
  if (snapshot === this.current) return;
  this.trail = this.trail.slice(Math.max(0, this.position - 30), this.position + 1);
  this.position = this.trail.push(snapshot) - 1;
 }
 record(path: string, file: PreviewFile, attachment?: AttachmentSource) {
  const latest = this.latest(path);
  if (latest && latest.file.dataBase64 === file.dataBase64) return this.visit(latest);
  const snapshot = { path, file, opened: Date.now(), attachment };
  this.versions.unshift(snapshot);
  this.visit(snapshot);
  let bytes = 0;
  for (const [i, version] of this.versions.entries()) {
   bytes += version.file.size;
   if (i > 0 && (bytes > 32 * 1024 * 1024 || i >= 16)) {
    const expired = new Set(this.versions.splice(i));
    this.trail = this.trail.filter(s => !expired.has(s));
    this.position = this.trail.length - 1;
    break;
   }
  }
 }
}
