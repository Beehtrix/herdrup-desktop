import { ChatFilePreview } from "./chatFilePreview";
import { filesInEntries } from "./chatFiles";
import { PreviewHistory, toolPrompts, type PreviewFile, type Snapshot } from "./chatToolsModel";
import type { Entry } from "./interactionModel";
import { errorText } from "./errors";
import "./chatTools.css";

const tabs = { preview: "Preview", terminal: "Terminal", prompts: "Prompts", files: "Files" };
type Tab = keyof typeof tabs;
interface Actions {
 changed(): void;
 read(path: string): Promise<PreviewFile>;
 jump(id: string): void;
 latest(): void;
 reuse(text: string): void;
 earlier(): Promise<void>;
 reconnect(): void;
 expandTerminal(): void;
}
function part<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string) {
 const node = document.createElement(tag);
 node.className = cls;
 if (text) node.textContent = text;
 return node;
}
function action(label: string, click: () => void, icon?: string, compact = false) {
 const b = part("button", "tool-action");
 b.type = "button";
 if (icon) b.append(part("span", `tool-icon ti-${icon}`));
 if (compact) { b.title = label; b.setAttribute("aria-label", label); }
 else b.append(part("span", "tool-label", label));
 b.onclick = click;
 return b;
}
function time(ms: number) {
 if (!ms) return "";
 const d = new Date(ms);
 return d.toLocaleString(undefined, { ...(d.toDateString() === new Date().toDateString() ? {} : { month: "short", day: "numeric" }), hour: "numeric", minute: "2-digit" });
}
function nameOf(path: string) { return path.slice(path.lastIndexOf("/") + 1); }
function typeOf(path: string) {
 const extension = path.split(".").pop()!.toLowerCase();
 if (extension === "md" || extension === "markdown") return "Markdown";
 return extension === "htm" ? "HTML" : extension.toUpperCase();
}

/** Owned by one Detail. Keep each tool mounted: switching tabs must not reload a
 *  document, drop a search, or create a second terminal stream. */
export class ChatTools {
 readonly element = part("aside", "chat-tools");
 readonly terminal = part("div", "tool-terminal");
 private readonly header = part("nav", "tool-tabs");
 private readonly preview = part("section", "tool-pane");
 private readonly panels = { preview: this.preview, terminal: part("section", "tool-pane"), prompts: part("section", "tool-pane"), files: part("section", "tool-pane") };
 private readonly viewer = new ChatFilePreview();
 private readonly search = { prompts: part("input", "tool-search"), files: part("input", "tool-search") };
 private readonly results = { prompts: part("div", "tool-results"), files: part("div", "tool-results tool-grid") };
 private readonly counts = { prompts: part("span", "tool-count"), files: part("span", "tool-count") };
 private readonly earlier = action("Load earlier messages", () => void this.loadEarlier());
 private tab: Tab = "preview";
 private history = new PreviewHistory();
 private request = 0;
 private entries: readonly Entry[] = [];
 private ownerMarked = false;
 private more = false;
 private failed = false;

 constructor(private readonly actions: Actions, title: string) {
  this.element.setAttribute("aria-label", "Chat tools");
  this.element.hidden = true;
  this.element.append(this.header);
  for (const tab of Object.keys(tabs) as Tab[]) {
   const b = action(tabs[tab], () => this.open(tab), tab);
   b.dataset.tool = tab;
   b.setAttribute("aria-label", tabs[tab]);
   this.header.append(b);
   this.panels[tab].hidden = true;
   this.panels[tab].setAttribute("aria-label", tabs[tab]);
   this.element.append(this.panels[tab]);
  }
  this.header.append(action("Close chat tools", () => this.close(), "close", true));
  this.element.addEventListener("keydown", e => {
   if (e.key === "Escape" && !e.defaultPrevented && !this.terminal.contains(e.target as Node)) {
    if (e.target instanceof HTMLInputElement && e.target.value) return;
    e.preventDefault(); this.close();
   }
  });
  const strip = part("div", "tool-strip");
  strip.append(part("span", "tool-icon ti-terminal"), part("span", "tool-name", title), action("Reconnect terminal", actions.reconnect, "reload", true), action("Full terminal", actions.expandTerminal, "expand"));
  this.panels.terminal.append(strip, this.terminal);
  for (const tab of ["prompts", "files"] as const) {
   const top = part("div", "tool-heading"), input = this.search[tab];
   top.append(part("strong", "", tab === "prompts" ? "Prompt history" : "Files in this chat"), this.counts[tab]);
   input.type = "search";
   input.placeholder = tab === "prompts" ? "Search previous prompts" : "Find a file";
   input.setAttribute("aria-label", input.placeholder);
   input.oninput = () => { this.results[tab].scrollTop = 0; this.list(); };
   this.panels[tab].append(top, input, this.results[tab]);
  }
  this.empty();
 }
 get docked() { return !this.element.hidden && this.tab === "terminal"; }
 get overlays() { return !this.element.hidden && getComputedStyle(this.element).getPropertyValue("--tools-overlay").trim() === "1"; }
 toggle() { if (this.element.hidden) this.open(this.tab); else this.close(); }
 close() {
  if (this.element.hidden) return;
  this.element.hidden = true;
  this.actions.changed();
 }
 private open(tab: Tab) {
  this.tab = tab;
  this.element.hidden = false;
  for (const choice of this.header.querySelectorAll<HTMLButtonElement>("[data-tool]")) choice.setAttribute("aria-pressed", String(choice.dataset.tool === tab));
  for (const name of Object.keys(tabs) as Tab[]) this.panels[name].hidden = tab !== name;
  this.list();
  this.actions.changed();
  if (this.overlays && !this.element.contains(document.activeElement)) this.header.querySelector<HTMLButtonElement>(`[data-tool=${tab}]`)?.focus();
 }
 update(entries: readonly Entry[], ownerMarked: boolean, more: boolean) {
  if (this.entries === entries && this.ownerMarked === ownerMarked && this.more === more) return;
  this.entries = entries; this.ownerMarked = ownerMarked; this.more = more;
  this.list();
 }
 reset() {
  this.request++;
  this.history = new PreviewHistory();
  this.viewer.dispose();
  this.empty();
  this.search.files.value = this.search.prompts.value = "";
  this.results.files.replaceChildren(); this.results.prompts.replaceChildren();
  this.update([], false, false);
 }
 dispose() { this.request++; this.viewer.dispose(); }
 private empty() {
  const blank = part("div", "tool-empty");
  blank.append(part("span", "tool-icon ti-preview"), part("strong", "", "Open a file from chat"), part("span", "", "Click a filename to preview it here."), action("Browse files", () => this.open("files"), "files"));
  this.preview.replaceChildren(blank);
 }
 async read(path: string) {
  const request = ++this.request;
  this.open("preview");
  const status = part("div", "tool-empty", `Opening ${nameOf(path)}…`);
  status.setAttribute("role", "status");
  this.preview.replaceChildren(status);
  try {
   const file = await this.actions.read(path);
   if (request !== this.request) return;
   this.history.record(path, file);
   this.renderPreview();
   if (this.tab === "files") this.list();
  } catch (error) {
   if (request !== this.request) return;
   status.replaceChildren(part("strong", "", path), part("span", "", errorText(error)), action("Try again", () => void this.read(path), "reload"), action("Browse files", () => this.open("files"), "files"));
   if (this.history.current) status.append(action("Back to preview", () => this.renderPreview(), "back"));
  }
 }
 private visit(s: Snapshot) {
  this.request++;
  this.history.visit(s);
  this.open("preview"); this.renderPreview();
 }
 private renderPreview() {
  const h = this.history, s = h.current!;
  const nav = part("div", "tool-strip");
  const back = action("Previous preview", () => { h.move(-1); this.renderPreview(); }, "back", true);
  const forward = action("Next preview", () => { h.move(1); this.renderPreview(); }, "next", true);
  back.disabled = !h.canBack; forward.disabled = !h.canForward;
  const name = action(nameOf(s.path), () => this.open("files"), "down");
  name.classList.add("tool-name"); name.title = s.path;
  nav.append(back, forward, name, action("Reload from machine", () => void this.read(s.path), "reload", true), this.viewer.controls);
  const footer = part("footer", "tool-footer");
  const latest = h.latest(s.path)!;
  const previous = h.files.find(other => other.path === s.path && other !== latest);
  footer.append(part("span", "tool-name", `${typeOf(s.path)} · ${s === latest ? "Opened" : "Earlier version"} ${time(s.opened)}`));
  if (s !== latest) footer.append(action("View latest", () => this.visit(latest), "next"));
  else if (previous) footer.append(action("View earlier", () => this.visit(previous), "prompts"));
  this.preview.replaceChildren(nav, this.viewer.element, footer);
  this.viewer.show(s.path, s.file);
 }
 private async loadEarlier() {
  this.earlier.disabled = true;
  try { await this.actions.earlier(); this.failed = false; }
  catch { this.failed = true; }
  finally { this.earlier.disabled = false; this.list(); }
 }
 private list() {
  const tab = this.tab;
  if (this.element.hidden || (tab !== "prompts" && tab !== "files")) return;
  const query = this.search[tab].value.trim().toLowerCase();
  const items: HTMLElement[] = [];
  if (tab === "prompts") {
   for (const p of toolPrompts(this.entries, this.ownerMarked)) {
    if (!p.text.toLowerCase().includes(query)) continue;
    const row = part("article", "tool-prompt");
    const controls = part("div", "tool-actions");
    controls.append(action(p.reply ? "Jump to reply" : "Jump to prompt", () => this.inChat(() => this.actions.jump(p.reply ?? p.id)), "next"), action("Reuse prompt", () => this.inChat(() => this.actions.reuse(p.text)), "expand"));
    row.append(part("time", "", time(p.time)), part("p", "", p.text), controls);
    items.push(row);
   }
  } else {
   const paths = new Set([...filesInEntries(this.entries), ...this.history.files.map(s => s.path)]);
   for (const path of paths) if (path.toLowerCase().includes(query)) items.push(this.fileCard(path));
   for (const s of this.history.files) if (s !== this.history.latest(s.path) && s.path.toLowerCase().includes(query)) items.push(this.fileCard(s.path, s));
  }
  const unit = tab === "prompts" ? "prompt" : "file";
  this.counts[tab].textContent = `${items.length} ${unit}${items.length === 1 ? "" : "s"}`;
  if (!items.length) items.push(part("p", "tool-empty", query ? `No matching ${tab}` : `No ${tab} in the loaded messages`));
  const results = this.results[tab];
  results.replaceChildren(...items);
  if (this.more) {
   this.earlier.textContent = this.earlier.disabled ? "Loading…" : this.failed ? "Couldn’t load earlier messages · Retry" : "Load earlier messages";
   results.append(this.earlier);
  }
  const footer = part("footer", "tool-footer");
  footer.append(part("span", "tool-name", tab === "prompts" ? "This chat" : "Select a file to preview it."));
  if (tab === "prompts") footer.append(action("Latest message", () => this.inChat(this.actions.latest), "down"));
  else if (this.history.current) footer.append(action("Back to preview", () => this.open("preview"), "back"));
  this.panels[tab].querySelector("footer")?.remove();
  this.panels[tab].append(footer);
 }
 private inChat(fn: () => void) { if (this.overlays) this.close(); fn(); }
 private fileCard(path: string, earlier?: Snapshot) {
  const card = part("button", "tool-file");
  card.type = "button"; card.title = path;
  card.onclick = () => earlier ? this.visit(earlier) : void this.read(path);
  const sample = part("span", "tool-sample");
  const file = (earlier ?? this.history.latest(path))?.file;
  if (file?.mime.startsWith("image/") && file.size <= 1024 * 1024) {
   const img = part("img", ""); img.alt = ""; img.loading = "lazy";
   img.src = `data:${file.mime};base64,${file.dataBase64}`; sample.append(img);
  } else if (file && !file.mime.startsWith("image/")) {
   const bytes = Uint8Array.from(atob(file.dataBase64.slice(0, 512)), c => c.charCodeAt(0));
   sample.append(part("code", "", new TextDecoder().decode(bytes).trimStart()));
  } else sample.append(part("span", `tool-icon ti-${earlier ? "prompts" : "document"}`));
  const dir = path.slice(0, path.lastIndexOf("/") + 1);
  card.append(sample, part("strong", "", nameOf(path)), part("small", "", `${typeOf(path)}${earlier ? ` · Earlier · ${time(earlier.opened)}` : dir ? ` · ${dir}` : ""}`));
  return card;
 }
}
