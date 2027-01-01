import { checkPage, unusedPhotos } from "./check.js";
import { checkFor, drawCommand, follow, shorten, updateOutput } from "./commands.js";
import { setUpCompare } from "./compare.js";
import { highlight } from "./highlight.js";
import { renderMarkdown } from "./markdown.js";
import { buildPage, mainPage, needsServer } from "./page.js";
import { compareFiles, drawDiff } from "./diff.js";
import { designText, readPicture } from "./picture.js";
import { drawPlan, isBigTask, nextStep, planText, stepPrompt, stepRequest } from "./plan.js";
import { createProject, listProjects, projectName, readProject, removeProject, renameProject, saveChanges } from "./projects.js";
import { streamReply } from "./stream.js";

const $ = (id) => document.getElementById(id);
const OLD_STORE = "fastcoder-session"; // work from before projects were folders
const PROJECT_STORE = "fastcoder-project";
const APP_TITLE = "Fastcoder AI Engineer";
const MODEL_STORE = "fastcoder-model";
const SETTINGS_STORE = "fastcoder-settings"; // think, mode, autoTest, sidebar
const IMPROVE = "Improve this page. Rewrite index.html only: make the headline shorter and more specific, " +
  "replace general phrases with concrete details, and use hero, split, photo and dark so that no two sections " +
  "next to each other look alike. Keep every id, every script and every feature. " +
  "Change style.css only if the colours don't suit the subject.";
const MOST_PICTURES = 2;
const FIX_ROUNDS = 3;
const MOST_STEPS = 8; // automatic replies to command results, for one request
const STARTERS = [
  "Build a website for a small coffee shop",
  "Write a Python script that totals a CSV column by group",
];

// messages: {role, text, files, commands, error}. files: name -> {content, history: [earlier versions]}
const emptyState = () => ({ project: null, messages: [], files: {}, active: null });
let state = emptyState();
let onDisk = {};         // name -> text, as last read or saved
let chatOnDisk = "[]";
let running = null;      // AbortController while a reply is streaming
let writing = null;      // name of the file being written now
let previewing = false;
let demo = false;
let models = [];
let server = null;       // the last answer of /api/status, or null if it is away
let projects = [];       // {name, modified}, newest first
let attached = [];       // {name, content} to add with the next message
let pictures = [];       // {name, picture, thumb, colours} of designs, for the next message
let settings = { think: false, mode: "agent", autoTest: true, sidebar: true };
let paintQueued = false;
const jobs = new Map();  // command -> AbortController, while it runs
const versions = new WeakMap(); // diff -> {before, after}, the whole texts, for Undo
const cards = new WeakMap(); // command -> its card on the page
let thinkingSince = 0;   // 0 when the model is not thinking

function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}

function button(text, onclick, className = "") {
  const node = Object.assign(document.createElement("button"), { type: "button", className, onclick });
  node.append(text);
  return node;
}

// Shown below the message box, and beside the moving dots while the agent works.
function status(text) {
  $("speed").textContent = text;
  const beside = document.querySelector(".activity span");
  if (beside) beside.textContent = text;
}

// Three waving dots. The message is drawn again many times a second, so each new set
// of dots starts where the last one was, or they would never get to move.
function activity() {
  const node = document.createElement("div");
  node.className = "activity";
  node.ariaHidden = "true"; // the status line says the same to screen readers
  node.style.setProperty("--now", `${-(performance.now() % 1300)}ms`);
  node.append(...[0, 1, 2].map(() => document.createElement("i")), Object.assign(document.createElement("span"), { textContent: $("speed").textContent }));
  return node;
}

// ---------- Project ----------

let saving = Promise.resolve();
let saveTimer = null;

// Save what changed to the project folder. Saves run one after the other.
function save() {
  clearTimeout(saveTimer);
  saving = saving.then(async () => {
    const { project } = state;
    if (!project) return;
    const texts = fileTexts();
    const files = Object.entries(texts).filter(([name, text]) => onDisk[name] !== text).map(([name, content]) => ({ name, content }));
    const deleted = Object.keys(onDisk).filter((name) => !(name in texts));
    const chat = JSON.stringify(state.messages);
    if (!files.length && !deleted.length && chat === chatOnDisk) return;
    try {
      await saveChanges(project, { files, deleted, chat: JSON.parse(chat) });
      onDisk = texts;
      chatOnDisk = chat;
    } catch (error) {
      status(`Not saved to the folder: ${error.message}`);
    }
  });
  return saving;
}

function saveSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(save, 600);
}

function remember(project) {
  try {
    if (project) localStorage.setItem(PROJECT_STORE, project);
    else localStorage.removeItem(PROJECT_STORE);
  } catch { /* not remembered */ }
}

async function openProject(name) {
  stopJobs();
  await save();
  const project = await readProject(name);
  const files = Object.fromEntries(project.files.map(({ name: file, content }) => [file, { content, history: [] }]));
  state = { project: name, messages: project.chat, files, active: mainPage(fileNames(files)) ?? Object.keys(files)[0] ?? null };
  onDisk = fileTexts();
  chatOnDisk = JSON.stringify(state.messages);
  // A command ends with the page that started it.
  for (const command of state.messages.flatMap((message) => message.commands ?? [])) {
    if (["running", "serving"].includes(command.state)) command.state = "stopped";
  }
  const plan = activePlan();
  if (plan) Object.assign(plan, { state: "paused", why: "Paused when the page closed" });
  remember(name);
  setPreview(false);
  status(project.left_out.length ? `Left out ${project.left_out.length} large or binary files` : "");
  await drawProjects();
  drawChat();
  drawCode();
  $("log").scrollTop = $("log").scrollHeight;
  showCode(Boolean(state.active) && !narrow());
}

const fileNames = (files) => Object.fromEntries(Object.keys(files).map((name) => [name, ""]));

// Take in changes that another editor or browser made to the folder.
async function refresh() {
  if (!state.project || running) return;
  await save();
  const project = await readProject(state.project).catch(() => null);
  if (!project || project.name !== state.project || running) return;
  const texts = Object.fromEntries(project.files.map(({ name, content }) => [name, content]));
  let changed = false;
  for (const [name, text] of Object.entries(texts)) {
    if (state.files[name]?.content !== text) { replaceFile(name, text); changed = true; }
  }
  for (const name of Object.keys(onDisk)) {
    if (!(name in texts) && !project.left_out.includes(name)) { delete state.files[name]; changed = true; }
  }
  onDisk = texts;
  const chat = JSON.stringify(project.chat);
  if (chat !== chatOnDisk && !jobs.size) {
    state.messages = project.chat;
    chatOnDisk = chat;
    drawChat();
  }
  if (!changed) return;
  if (!state.files[state.active]) state.active = Object.keys(state.files)[0] ?? null;
  if (previewing) setPreview(Boolean(state.files[state.active]));
  drawCode();
}

async function startProject(request) {
  state.project = (await createProject(projectName(request))).name;
  onDisk = {};
  chatOnDisk = "[]";
  remember(state.project);
  await drawProjects();
}

// "Today", "Yesterday" and so on, for the headings of the list.
function dayOf(seconds) {
  const midnight = new Date().setHours(0, 0, 0, 0);
  const days = Math.ceil((midnight - seconds * 1000) / 86_400_000);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  return days <= 7 ? "Previous 7 days" : "Earlier";
}

async function drawProjects() {
  try {
    const answer = await listProjects();
    projects = answer.projects;
    $("root").textContent = answer.root;
  } catch { /* the server is away, so keep the list that is there */ }
  drawHistory();
}

function drawHistory() {
  const search = $("find").value.trim().toLowerCase();
  const found = projects.filter(({ name }) => name.toLowerCase().includes(search));
  const nodes = [];
  let day = null;
  for (const { name, modified } of found) {
    if (dayOf(modified) !== day) {
      day = dayOf(modified);
      nodes.push(Object.assign(document.createElement("h3"), { textContent: day }));
    }
    const row = document.createElement("div");
    row.className = `chatlink${name === state.project ? " current" : ""}`;
    const open = button(name, () => switchTo(name));
    open.disabled = Boolean(running);
    if (name === state.project) open.ariaCurrent = "true";
    const more = button(icon("more"), () => openMenu(name, more), "icon");
    more.ariaLabel = `Options for ${name}`;
    more.disabled = Boolean(running);
    row.append(open, more);
    nodes.push(row);
  }
  if (!found.length) nodes.push(Object.assign(document.createElement("p"), { textContent: search ? "Nothing found" : "Your chats appear here." }));
  $("history").replaceChildren(...nodes);
  $("title").textContent = state.project ?? APP_TITLE;
}

async function switchTo(name) {
  if (running) return;
  if (narrow()) showSidebar(false);
  try {
    await openProject(name);
  } catch (error) {
    status(error.message);
    await drawProjects();
  }
}

let menuFor = null;
function openMenu(name, anchor) {
  menuFor = name;
  $("menu").showPopover();
  const box = anchor.getBoundingClientRect();
  $("menu").style.left = `${Math.min(box.left, innerWidth - 150)}px`;
  $("menu").style.top = `${Math.min(box.bottom + 4, innerHeight - 90)}px`;
}

// Work from earlier versions is only in this browser. Move it to a folder, once.
async function moveOldWork() {
  let old;
  try { old = JSON.parse(localStorage.getItem(OLD_STORE)); } catch { return; }
  if (!old?.files || !Object.keys(old.files).length) return;
  Object.assign(state, { messages: old.messages ?? [], files: old.files, active: old.active });
  await startProject(old.messages?.find((message) => message.role === "user")?.text ?? "Earlier work");
  await save();
  if (Object.keys(onDisk).length) localStorage.removeItem(OLD_STORE);
}

// ---------- Chat panel ----------

function drawMessage(message) {
  const node = document.createElement("div");
  const isUser = message.role === "user";
  node.className = `message ${message.role}${message.error ? " error" : ""}${message.label ? " auto" : ""}`;
  if (isUser || message.error) node.append(message.label ?? message.text);
  else node.append(...renderMarkdown(message.text.trim()));
  if (message.seen) node.append(seenCard(message.seen));
  if (message.files?.length) {
    const links = document.createElement("div");
    links.className = "filelinks";
    for (const name of message.files) {
      const live = name === writing && message === state.messages.at(-1);
      const places = message.changes?.[name];
      const link = button(icon("code"), () => openFile(name), `filelink${live ? " writing" : ""}`);
      if (message.diffs?.[name]) {
        node.append(diffCard(name, message.diffs[name]));
        continue;
      }
      if (name === "base.css") link.title = "Ready-made styles that Fastcoder adds to every website";
      link.append(name === "base.css" ? "base.css, ready-made styles" : places ? `${name}, ${places} ${places === 1 ? "place" : "places"} changed` : name);
      links.append(link);
    }
    if (links.children.length) node.append(links);
  }
  if (!isUser && !message.error && !running) node.append(...buildOffer(message));
  if (message.choice && !running) node.append(choiceCard(message));
  if (message.plan) node.append(planCard(message.plan));
  for (const command of message.commands ?? []) node.append(commandCard(message, command));
  const notes = [message.fixes?.length && `Fixed automatically\n${message.fixes.join("\n")}`, message.check].filter(Boolean);
  for (const text of notes) {
    node.append(Object.assign(document.createElement("p"), { className: "fixes", textContent: text }));
  }
  if (running && message === state.messages.at(-1) && !isUser && !message.error) node.append(activity());
  return node;
}

const sentPictures = () => (pictures.length ? { thumbs: pictures.map(({ thumb }) => thumb) } : undefined);

// The attached pictures, and what the model saw in them.
function seenCard({ thumbs, text }) {
  const card = Object.assign(document.createElement("div"), { className: "seen" });
  card.append(...thumbs.map((src) => Object.assign(new Image(), { src, alt: "Attached design" })));
  if (!text) return card; // the model is still looking
  const details = document.createElement("details");
  details.append(Object.assign(document.createElement("summary"), { textContent: "What I saw in the picture" }),
    Object.assign(document.createElement("p"), { textContent: text }));
  card.append(details);
  return card;
}

function diffCard(name, diff) {
  const buttons = [{ text: "Open", action: () => openFile(name) }];
  const texts = versions.get(diff);
  const now = state.files[name]?.content;
  const swap = (to, undone) => () => {
    replaceFile(name, to);
    diff.undone = undone;
    state.active = name;
    setPreview(false);
    drawChat();
    drawCode();
    save();
  };
  if (texts && !running && texts.before !== undefined) {
    if (!diff.undone && now === texts.after) buttons.push({ text: "Undo", action: swap(texts.before, true) });
    if (diff.undone && now === texts.before) buttons.push({ text: "Put back", action: swap(texts.after, false) });
  }
  return drawDiff(name, diff, buttons);
}

// Show what a reply changed. The styles that Fastcoder adds itself are not worth reading.
function noteChanges(reply, before) {
  const now = fileTexts();
  for (const name of reply.files) {
    if (name === "base.css" || now[name] === undefined) continue;
    const diff = compareFiles(before[name], now[name]);
    if (!diff) continue;
    versions.set(diff, { before: before[name], after: now[name] });
    reply.diffs = { ...reply.diffs, [name]: diff };
  }
}

// After an earlier version is back, say which changes of this request no longer count.
function markUndone() {
  const now = fileTexts();
  const settled = new Set();
  for (const message of state.messages.slice(state.messages.findLastIndex(isRequest)).reverse()) {
    for (const [name, diff] of Object.entries(message.diffs ?? {})) {
      if (settled.has(name)) continue;
      if (versions.get(diff)?.after === now[name]) settled.add(name);
      else diff.undone = true;
    }
  }
}

// Chat mode only shows code. If an answer has a real amount of it, offer to make the files.
function buildOffer(message) {
  if (message !== state.messages.at(-1) || message.files?.length || message.plan) return [];
  const blocks = [...message.text.matchAll(/^\s*```([\w+#-]*)[^\n]*\n([\s\S]*?)^\s*```\s*$/gm)]
    .filter(([, language, code]) => !/^(bash|sh|shell|zsh|console|text)$/i.test(language) && code.trim().split("\n").length > 4);
  const lines = blocks.reduce((total, [, , code]) => total + code.trim().split("\n").length, 0);
  const at = state.messages.indexOf(message);
  const request = state.messages.slice(0, at).findLast(({ role, label }) => role === "user" && !label)?.text;
  if (lines < 12 || !request) return [];
  const row = document.createElement("div");
  row.className = "buildoffer";
  row.append("This code isn't saved or tested yet.", button("Build this", () => {
    // Several files are a big task, so they get a plan first.
    remembered({ mode: blocks.length > 1 ? "plan" : "agent" });
    drawMode();
    generate(request, { kind: "work" });
  }, "main"));
  return [row];
}

function drawChat() {
  const log = $("log");
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
  document.body.classList.toggle("fresh", !state.messages.length);
  log.replaceChildren(...state.messages.map(drawMessage));
  drawProgress();
  if (atBottom) log.scrollTop = log.scrollHeight;
}

function drawLastMessage() {
  const log = $("log");
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
  log.lastElementChild.replaceWith(drawMessage(state.messages.at(-1)));
  if (atBottom) log.scrollTop = log.scrollHeight;
}

// ---------- Files ----------

const currentFiles = () => Object.entries(state.files).map(([name, { content }]) => ({ name, content }));

const fileTexts = () => Object.fromEntries(Object.entries(state.files).map(([name, { content }]) => [name, content]));

function replaceFile(name, content) {
  const old = state.files[name];
  const history = old ? [...old.history, old.content].slice(-10) : [];
  state.files[name] = { content, history };
}

function saveAs(blob, name) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

// ---------- Code panel ----------

function openFile(name) {
  if (!state.files[name]) return;
  state.active = name;
  setPreview(false);
  drawCode();
  if (name !== writing) $("source").scrollTop = 0;
  showCode(true);
}

function drawTabs() {
  $("tabs").replaceChildren(...Object.keys(state.files).map((name) => {
    const tab = document.createElement("button");
    tab.type = "button";
    tab.role = "tab";
    tab.textContent = name;
    tab.ariaSelected = String(name === state.active);
    tab.classList.toggle("writing", name === writing);
    tab.onclick = () => openFile(name);
    return tab;
  }));
}

function drawCode() {
  const file = state.files[state.active];
  $("empty").hidden = Boolean(file);
  $("show-code").hidden = !file || document.body.classList.contains("with-code");
  if (!file) showCode(false);
  $("editor").hidden = !file || previewing;
  $("frame").hidden = !file || !previewing;
  $("copy").disabled = $("download").disabled = !file;
  $("improve").hidden = !Object.keys(state.files).some((name) => /\.html?$/i.test(name));
  $("improve").disabled = Boolean(running);
  $("download-all").hidden = Object.keys(state.files).length < 2;
  $("undo").disabled = !file?.history.length || Boolean(running);
  $("preview").disabled = !file || !/\.html?$/i.test(state.active) || state.active === writing;
  drawTabs();
  if (file) paint();
}

function paint() {
  const { content } = state.files[state.active];
  const source = $("source");
  const live = state.active === writing;
  const follow = source.scrollHeight - source.scrollTop - source.clientHeight < 80;
  if (source.value !== content) source.value = content;
  source.readOnly = live;
  $("paint").innerHTML = highlight(content, state.active) + (live ? '<span class="head"></span>' : "") + "\n";
  const lines = content.split("\n").length;
  $("gutter").textContent = Array.from({ length: lines }, (_, i) => i + 1).join("\n") + "\n\n";
  if (live && follow) source.scrollTop = source.scrollHeight;
  syncScroll();
}

function syncScroll() {
  const source = $("source");
  $("paint").scrollTop = $("gutter").scrollTop = source.scrollTop;
  $("paint").scrollLeft = source.scrollLeft;
}

// The model can send hundreds of pieces a second, so draw once per screen frame.
function queuePaint() {
  if (paintQueued) return;
  paintQueued = true;
  requestAnimationFrame(() => {
    paintQueued = false;
    drawLastMessage();
    if (state.files[state.active]) paint();
  });
}

function setPreview(on) {
  previewing = on;
  $("preview").ariaPressed = String(on);
  if (!on) { $("frame").removeAttribute("srcdoc"); return; }
  $("frame").srcdoc = buildPage(fileTexts(), state.active);
}

// ---------- Speed trace ----------

const trace = { buckets: [], started: 0 };

function drawTrace() {
  const canvas = $("trace");
  const context = canvas.getContext("2d");
  context.clearRect(0, 0, canvas.width, canvas.height);
  const recent = trace.buckets.slice(-60);
  const top = Math.max(1, ...recent);
  context.fillStyle = "#ffb938";
  recent.forEach((count, index) => {
    const height = Math.max(1, (count / top) * canvas.height);
    context.fillRect(index * 4, canvas.height - height, 3, height);
  });
}

function countPiece(length) {
  const slot = Math.floor((performance.now() - trace.started) / 100);
  while (trace.buckets.length <= slot) trace.buckets.push(0);
  trace.buckets[slot] += length;
}

// ---------- Generation ----------

function setRunning(controller) {
  running = controller;
  $("send").replaceChildren(icon(running ? "stop" : "send"));
  $("send").ariaLabel = running ? "Stop" : "Send";
  $("send").classList.toggle("stop", Boolean(running));
  for (const id of ["clear", "compare", "model", "mode", "think", "attach"]) $(id).disabled = Boolean(running);
  document.body.classList.toggle("working", Boolean(running));
  drawAttached(); // pictures that are being sent show in the message instead
  drawHistory();
  drawChat();
}

function handle(event, reply) {
  switch (event.type) {
    case "thinking":
      thinkingSince = performance.now();
      break;
    case "chat":
      if (thinkingSince) { thinkingSince = 0; status("Writing"); }
      countPiece(event.text.length);
      reply.text += event.text;
      break;
    case "file_start":
      thinkingSince = 0;
      // One reply is one step for Undo, even if it changes the file several times.
      if (reply.files.includes(event.name) && state.files[event.name]) state.files[event.name].content = "";
      else replaceFile(event.name, "");
      if (!reply.files.includes(event.name)) reply.files.push(event.name);
      writing = state.active = event.name;
      setPreview(false);
      drawCode();
      if (!narrow()) showCode(true); // on a phone it would hide the chat
      break;
    case "code":
      countPiece(event.text.length);
      state.files[writing].content += event.text;
      break;
    case "file_end":
      writing = null;
      drawCode();
      break;
    case "file_edit":
      if (event.content === null) {
        delete state.files[event.name];
        reply.files = reply.files.filter((name) => name !== event.name);
        state.active = reply.files.at(-1) ?? Object.keys(state.files)[0] ?? null;
      } else {
        if (reply.files.includes(event.name)) state.files[event.name].content = event.content;
        else { // the model forgot the name, and the server found the file
          replaceFile(event.name, event.content);
          reply.files.push(event.name);
          state.active = event.name;
        }
        reply.changes = { ...reply.changes, [event.name]: (reply.changes?.[event.name] ?? 0) + event.applied };
      }
      reply.failed = [...(reply.failed ?? []), ...event.failed];
      drawCode();
      break;
    case "file_fix":
      if (state.files[event.name]) state.files[event.name].content = event.content;
      else { // a file that the repair adds
        replaceFile(event.name, event.content);
        reply.files.push(event.name);
      }
      reply.fixes = [...(reply.fixes ?? []), `${event.name}: ${event.notes.join(", ")}`];
      drawCode();
      break;
    case "command":
      reply.commands = [...(reply.commands ?? []), { text: event.text }];
      break;
    case "error":
      state.messages.push({ role: "assistant", text: event.message, error: true });
      drawChat();
      status("Stopped by an error");
      break;
    case "done":
      if (event.finish === "length") {
        reply.text += "\n\nThe reply hit the length limit, so the last file may be incomplete. Ask for a smaller piece, or raise MAX_TOKENS.";
      } else if (event.finish === "interrupted") {
        reply.text += "\n\nThe model server closed the connection early, so the last file may be incomplete.";
      }
      $("speed").textContent = demo
        ? "Demo playback, not a real model speed"
        : `${event.tokens_per_second} tokens per second, ${event.tokens} tokens, first after ${event.first_token_seconds} s`;
  }
}

// If the first word takes long, say why. Returns a function that stops the explanations.
function explainWait(reading = "The model is reading the request") {
  const wanted = $("model").value || server?.model;
  const timer = setInterval(async () => {
    const { loaded } = await fetch("/api/loaded").then((response) => response.json()).catch(() => ({}));
    if (!loaded || over) return;
    if (loaded.includes(wanted)) status(reading);
    else if (loaded.length) status(`Waiting: another program is using ${loaded.join(", ")} in Ollama. Close it, or choose that model here`);
    else status(`Loading ${wanted} into memory`);
  }, 8000);
  let over = false;
  return () => { over = true; clearInterval(timer); };
}

// Make sure that there is a project folder, and add the attached files.
async function prepare(text) {
  if (!state.project) {
    try {
      await startProject(text);
    } catch (error) {
      status(`Couldn't make a project folder: ${error.message}`);
      return false;
    }
  }
  for (const { name, content } of attached) replaceFile(name, content);
  attached = [];
  drawAttached();
  return true;
}

// Ask the model once. Returns "done", "partial", "stopped" or "failed".
// ask: for a step of a plan, the step in short. The step starts with a clean history,
// because the files and the plan say all that matters, and a small model has little room.
async function askModel(text, { polish = false, label, ask, mode = "agent", think = settings.think && !activePlan(), remind = true, talk, seen } = {}) {
  let outcome = "failed";
  if (!await prepare(text)) return outcome;
  // For a conversation the last few messages are enough, and automatic fixes only distract.
  const from = talk ? Math.max(0, state.messages.length - 8) : ask ? state.messages.length : label ? Math.max(0, state.messages.findLastIndex((message) => message.ask)) : 0;
  // Errors are only for the person. The code itself is sent below, as the current files.
  const history = state.messages.slice(from)
    .filter((message) => !message.error && !(talk && message.label) && (message.text || message.plan || message.files?.length || message.commands?.length))
    .map(({ role, text: said, plan, commands = [], seen: saw }) => ({
      role,
      content: [said.trim(), saw?.design, plan && planText(plan), ...commands.map(({ text: line }) => `\`\`\`run\n${line}\n\`\`\``)].filter(Boolean).join("\n\n") || "Done.",
    }));
  const reply = { role: "assistant", text: "", files: [] };
  const before = fileTexts();
  state.messages.push({ role: "user", text, label, ask, talk, seen }, reply);
  const body = {
    messages: [...history, { role: "user", content: [text, seen?.design].filter(Boolean).join("\n\n") }],
    files: talk === "talk" ? [] : currentFiles(),
    model: $("model").value || null, // empty means the default model
    mode,
    think,
    polish,
    remind,
    about: ask,
  };
  setRunning(new AbortController());
  Object.assign(trace, { buckets: [], started: performance.now() });
  thinkingSince = 0;
  const ticker = setInterval(() => {
    drawTrace();
    if (thinkingSince) status(`Thinking, ${Math.round((performance.now() - thinkingSince) / 1000)} s`);
  }, 100);
  status("Reading the request");
  const explained = explainWait();
  drawChat();
  $("log").scrollTop = $("log").scrollHeight;
  drawCode();
  try {
    for await (const event of streamReply(body, running.signal)) {
      if (!["error", "done"].includes(event.type) && event.name !== "base.css") explained();
      if (event.type === "file_start") status(`Writing ${event.name}`);
      handle(event, reply);
      if (event.type === "done") outcome = ["length", "interrupted"].includes(event.finish) ? "partial" : "done";
      if (event.type !== "error") queuePaint();
    }
  } catch (error) {
    if (error.name === "AbortError") {
      outcome = "stopped";
      reply.text += writing ? `\n\nStopped. ${writing} is incomplete.` : "\n\nStopped.";
      status("Stopped");
    } else {
      handle({ type: "error", message: `${error.message} Check that the Fastcoder server is running, then try again.` }, reply);
    }
  } finally {
    clearInterval(ticker);
    explained();
    if (!reply.text.trim() && !reply.files.length && !reply.commands) {
      if (state.messages.at(-1).error) state.messages.splice(state.messages.indexOf(reply), 1);
      else reply.text = "The model sent an empty reply. Try rewording the request.";
    }
    writing = null;
    noteChanges(reply, before);
    setRunning(null);
    drawTrace();
    drawChat();
    drawCode();
    save();
  }
  return outcome;
}

// Test the page. Returns what checkPage does.
async function testPage(files = fileTexts()) {
  const controller = new AbortController();
  setRunning(controller);
  status("Testing the page");
  try {
    return await checkPage(files, controller.signal);
  } finally {
    setRunning(null);
    status(controller.signal.aborted ? "Stopped" : "Tested the page");
    drawCode();
  }
}

function note(text) {
  if (!text) return;
  lastReply().check = text;
  drawChat();
  save();
}

const list = (problems) => problems.map((problem) => `- ${problem}`).join("\n");

function restore(files) {
  state.files = files;
  if (!files[state.active]) state.active = Object.keys(files)[0];
  markUndone();
  drawCode();
}

// Ask the model what the request wanted that isn't on the page.
async function findMissing(request, inventory) {
  const controller = new AbortController();
  setRunning(controller);
  status("Checking that nothing is missing");
  const unsure = { missing: [], sure: false }; // the page works, so a failed review only means less is known
  try {
    const response = await fetch("/api/review", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ request, inventory, model: $("model").value || null }),
      signal: controller.signal,
    });
    if (!response.ok) return unsure;
    const { missing, finished } = await response.json();
    return { missing: missing.map((thing) => `Missing from the page: ${thing}`), sure: finished };
  } catch {
    return unsure;
  } finally {
    setRunning(null);
    status(controller.signal.aborted ? "Stopped" : "Checked the page");
    drawCode();
  }
}

const lastReply = () => state.messages.findLast((message) => message.role === "assistant" && !message.error);

const IS_FIX = /^\W*(please |kindly |now |can you |could you )*(fix|repair|correct|solve)\b/i;
// Line numbers move when the page changes, so they don't count.
const sameProblem = (problem) => problem.replace(/\d+/g, "");
const ABOUT_FIXING = /\b(fix|repair|bug|error|broken|break|work|wrong|problem|issue|crash|fail|empty|complete|finish|nothing happens)/i;
const COMMON_WORDS = /^(products?|items?|pages?|button|input|click|change|list|text)$/;
const wordsOf = (text) => (text.toLowerCase().match(/[a-z]{4,}/g) ?? []).filter((word) => !COMMON_WORDS.test(word));

// The parts of the page that a problem names: #ids and quoted labels
const partsOf = (problem) => (problem.match(/#[\w-]+|"[^"]*"/g) ?? []).join(" ");

// Problems that the page had before this change and that the request isn't about.
// "before" has the files from before the change.
async function oldProblems(request, before, problems) {
  if (!before || !problems.length || !mainPage(before) || ABOUT_FIXING.test(request)) return [];
  const tested = await testPage(before);
  const had = new Set((tested?.problems ?? []).map(sameProblem));
  const asked = new Set(wordsOf(request));
  return problems.filter((problem) => had.has(sameProblem(problem)) && !wordsOf(partsOf(problem)).some((word) => asked.has(word)));
}

// Look at the last reply: which edits didn't fit, what fails on the page, what is missing.
// "skip" has the old problems that aren't part of this request.
async function inspect(request, skip = new Map(), before) {
  const failed = lastReply().failed ?? [];
  if (!mainPage(state.files) || !settings.autoTest || needsServer(state.files)) {
    return { problems: [], failed, works: true, sure: true, page: false };
  }
  const tested = await testPage();
  if (!tested) return null;
  if (before) for (const problem of await oldProblems(request, before, tested.problems)) skip.set(sameProblem(problem), problem);
  tested.problems = tested.problems.filter((problem) => !skip.has(sameProblem(problem)));
  const works = !tested.problems.length;
  if (request) tested.problems.push(...unusedPhotos(request, fileTexts()));
  if (tested.problems.length || failed.length || !request) return { problems: tested.problems, failed, works, sure: true, page: true };
  // A list of what is on the page can't show whether a fault is gone, so don't let the model guess.
  if (IS_FIX.test(request)) return { problems: [], failed, works, sure: true, page: true, fix: true };
  const { missing, sure } = await findMissing(request, tested.inventory);
  return { problems: missing, failed, works, sure, page: true };
}

// A script with a syntax error does not run at all, which also hides its other problems.
const isBrokenScript = (problems) => problems.some((problem) => problem.includes("SyntaxError"));
const isEmptyPage = (problems) => problems.some((problem) => problem.includes("is empty after"));

function verdict(result, again) {
  if (!result.page) return again ? "All changes are made now." : "";
  const start = again ? "Tested again: it works" : "Tested the page: it works";
  if (result.fix) return `${start} without errors. I can't check every fix in your list, so try them yourself.`;
  return result.sure ? `${start} and nothing is missing.` : `${start}. The check for missing parts didn't finish, so compare it with your request yourself.`;
}

// Write, test, and let the model repair what the test finds. One crash hides the
// next, so a repair counts as progress when an old problem is gone, even if a new
// one shows up. Repairs that make no progress, or that empty the page, are undone.
// Ask the server what a message wants: talk, question, new or work.
async function intentOf(text) {
  // The person sees the message at once, while the model may need a second.
  const shown = [{ role: "user", text, seen: sentPictures() }, { role: "assistant", text: "", files: [] }];
  state.messages.push(...shown);
  const controller = new AbortController();
  setRunning(controller);
  status("Reading your message");
  $("log").scrollTop = $("log").scrollHeight;
  try {
    const response = await fetch("/api/intent", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, has_files: Object.keys(state.files).some((name) => name !== "base.css"), model: $("model").value || null }),
      signal: controller.signal,
    });
    return (await response.json()).kind ?? "work";
  } catch {
    return controller.signal.aborted ? null : "work";
  } finally {
    state.messages = state.messages.filter((message) => !shown.includes(message));
    setRunning(null);
    status("");
  }
}

function choiceCard(message) {
  const row = document.createElement("div");
  row.className = "buildoffer";
  const request = message.choice;
  const settle = () => { state.messages.splice(state.messages.indexOf(message) - 1, 2); };
  row.append("Is this a new project?", button("Start a new project", async () => {
    settle();
    await $("clear").onclick();
    generate(request, { kind: "work" });
  }, "main"), button("Change this one", () => {
    settle();
    generate(request, { kind: "work" });
  }, "soft"));
  return row;
}

// Let the model describe the attached pictures. Returns { thumbs, text, design },
// undefined if there are none, or null if it was stopped or failed.
async function lookAtPictures(request) {
  if (!pictures.length) return undefined;
  const now = pictures;
  const shown = [{ role: "user", text: request, seen: sentPictures() }, { role: "assistant", text: "", files: [] }];
  state.messages.push(...shown);
  const controller = new AbortController();
  setRunning(controller);
  drawChat();
  $("log").scrollTop = $("log").scrollHeight;
  status("Looking at the picture");
  const colours = now.map((one) => one.colours).join("; second picture: ");
  const explained = explainWait("The model is looking at the picture");
  let problem = "";
  try {
    const response = await fetch("/api/look", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ request, pictures: now.map((one) => one.picture), colours, model: $("model").value || null }),
      signal: controller.signal,
    });
    const answer = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(typeof answer.detail === "string" ? answer.detail : `The server answered ${response.status}.`);
    pictures = [];
    drawAttached();
    return { thumbs: now.map((one) => one.thumb), text: `${answer.text}\n\nColours: ${colours}`, design: designText(answer.text, colours) };
  } catch (error) {
    if (!controller.signal.aborted) problem = error.message;
    $("prompt").value = request; // the picture is still attached, so the person can try again
    return null;
  } finally {
    explained();
    state.messages = state.messages.filter((message) => !shown.includes(message));
    if (problem) state.messages.push({ role: "assistant", text: problem, error: true });
    setRunning(null);
    status(controller.signal.aborted ? "Stopped" : "");
    drawChat();
  }
}

// kind: what the message wants, if that is known already
async function generate(text, { polish = false, inOneGo = false, kind } = {}) {
  text = text.trim();
  if (!text || running) return;
  if (settings.mode !== "chat" && !polish && !inOneGo) {
    kind ??= await intentOf(text);
    if (!kind) { $("prompt").value = text; return; } // stopped
    if (kind === "talk" || kind === "question") {
      const seen = await lookAtPictures(text);
      if (seen !== null) await askModel(text, { mode: "chat", talk: seen ? "question" : kind, seen });
      return;
    }
    if (kind === "new") {
      state.messages.push({ role: "user", text, talk: "choice" }, { role: "assistant", text: `This looks like a new project, and "${state.project}" already has files.`, files: [], choice: text });
      drawChat();
      $("log").scrollTop = $("log").scrollHeight;
      save();
      return;
    }
  }
  const seen = await lookAtPictures(text);
  if (seen === null) return;
  const plan = activePlan();
  if (plan) pausePlan("Paused, because you sent a message");
  await refresh();
  const big = settings.mode === "agent" && !inOneGo && !Object.keys(state.files).length && isBigTask(text);
  if ((settings.mode === "plan" || big) && !polish) {
    await makePlan(text, big ? "This is a big task, so I split it into steps. Each step is tested before the next one starts." : "", seen);
    return;
  }
  const start = state.messages.length;
  if (await writeAndTest(text, { polish, seen }) && settings.mode === "agent") offerCheck(start);
  bringDown(start);
}

// Returns true if the result is good, as far as the checks can tell.
async function writeAndTest(text, { polish = false, label, ask, seen } = {}) {
  if (settings.mode === "chat" && !polish && !ask) return await askModel(text, { mode: "chat", seen }) === "done";
  const isChange = Object.keys(state.files).length > 0 && !text.endsWith("?");
  const before = isChange && !ask && !polish ? fileTexts() : undefined;
  if (await askModel(text, { polish, label, ask, seen }) !== "done") return false;
  if (demo || (ask && /already (done|there|in place|complete)/i.test(lastReply().text))) return true;
  if (isChange && !lastReply().files?.length && !lastReply().failed?.length && !lastReply().commands) {
    const retry = `You didn't write any code. Do this request now, with edit blocks for the files that change:\n${text}`;
    if (await askModel(retry, { polish, label: "Automatic retry, because the reply had no code" }) !== "done") return false;
  }
  if (!lastReply().files?.length && !lastReply().failed?.length) return true;
  return checkAndRepair(ask ?? text, polish, before);
}

async function checkAndRepair(text, polish = false, before) {
  const goal = polish ? "" : text;
  const skip = new Map(); // old problems, without line numbers -> as shown
  let result = await inspect(goal, skip, before);
  if (!result) return false;
  let { problems, failed } = result;
  let working = result.works ? structuredClone(state.files) : null; // the last version without errors
  if (!problems.length && !failed.length) {
    note(skip.size ? `Your change is made. I left these older problems alone, because you didn't ask about them:\n${list([...skip.values()])}\n\nTo repair them, write: Fix these problems` : verdict(result, false));
    return true;
  }
  let rejected = ""; // why the last fix was undone
  for (let round = 1; round <= FIX_ROUNDS && (problems.length || failed.length); round += 1) {
    const todo = [...failed, ...problems];
    note(rejected ? `${lastReply().check}\n\nStill to fix:\n${list(todo)}` : `Checked the result and found:\n${list(todo)}`);
    const saved = structuredClone(state.files);
    const outcome = await askModel(
      `I checked the result of this request: "${text}"\n\nI found these problems:\n${list(todo)}\n\nFix them all, so that ` +
      "the request is fully done. Use edit blocks, and copy the FIND lines from the current files above, because they may " +
      "have changed. The ids in the HTML and in the JavaScript must match. Keep every other feature and the design." + rejected,
      // Quick first. If that didn't work, take the time to think.
      { label: `Automatic fix, try ${round} of ${FIX_ROUNDS}`, think: (settings.think && !activePlan()) || round > 1 },
    );
    if (outcome !== "done") {
      restore(saved);
      note("The fix didn't finish, so the version before it is back.");
      return false;
    }
    result = await inspect(goal, skip);
    if (!result) return false;
    failed = result.failed;
    const left = result.problems;
    const progress = result.works || problems.some((problem) => !left.includes(problem));
    if (!progress || (isEmptyPage(left) && !isEmptyPage(problems)) || (isBrokenScript(left) && !isBrokenScript(problems))) {
      const causes = left.filter((problem) => !problems.includes(problem));
      rejected = `\n\nYour last fix was undone, so its code is not in the files. ${causes.length ? `It caused this:\n${list(causes)}` : "It changed nothing about these problems."}\nTry a different way.`;
      restore(saved);
      note(`This fix didn't help, so the version before it is back.${causes.length ? ` It caused:\n${list(causes)}` : ""}`);
    } else {
      problems = left;
      rejected = "";
      if (result.works) working = structuredClone(state.files);
      if (!left.length && !failed.length) note(verdict(result, true));
    }
  }
  if (problems.length || failed.length) {
    const wasWorking = working && JSON.stringify(working) !== JSON.stringify(state.files) && !result.works;
    if (wasWorking) restore(working);
    const kept = wasWorking ? "\n\nThe last version that runs without errors is back." : "";
    state.messages.push({ role: "assistant", text: `I couldn't fix everything:\n${list([...failed, ...problems])}${kept}\n\nAsk again with a smaller request, or choose a stronger model below.`, error: true });
    drawChat();
    save();
    return false;
  }
  return true;
}

// ---------- Commands ----------

function commandCard(message, command) {
  const buttons = [];
  const add = (text, action, main) => buttons.push({ text, action, main });
  if (jobs.has(command)) {
    if (command.url) add("Open", () => open(command.url, "_blank", "noreferrer"), true);
    add("Stop", () => jobs.get(command)?.abort());
  } else if (!running) {
    if (command.state === "failed") add("Fix it", async () => { await sendResult(command); await advance(); }, true);
    add(command.state ? "Run again" : "Run", () => runCommand(message, command), !command.state);
    if (!command.state) add("Skip", () => { command.state = "skipped"; drawChat(); save(); advance(); });
  }
  const card = drawCommand(command, buttons);
  cards.set(command, card);
  return card;
}

function stopJobs() {
  for (const controller of jobs.values()) controller.abort();
}

// If the model wrote code with tests but didn't offer to run them, offer it here.
function offerCheck(start) {
  const fresh = state.messages.slice(start);
  if (demo || fresh.some((message) => message.commands?.length)) return;
  const check = checkFor(fileTexts(), fresh.flatMap((message) => message.files ?? []));
  if (check) lastReply().commands = [{ text: check }];
}

// Commands from before the page tests belong under the newest reply.
function bringDown(start) {
  const fresh = state.messages.slice(start);
  const waiting = fresh.flatMap(({ commands = [] }) => commands.filter((command) => !command.state));
  const target = fresh.findLast((message) => message.role === "assistant" && !message.error);
  if (!waiting.length || !target) return;
  for (const message of fresh) {
    if (message.commands) message.commands = message.commands.filter((command) => command.state);
  }
  const texts = new Set();
  target.commands = [...(target.commands ?? []), ...waiting.filter(({ text }) => !texts.has(text) && texts.add(text))];
  drawChat();
  $("log").scrollTop = $("log").scrollHeight;
  save();
}

// Run one approved command. A server keeps running while the chat goes on.
async function runCommand(message, command) {
  if (running || jobs.has(command)) return;
  const controller = new AbortController();
  setRunning(controller);
  jobs.set(command, controller);
  await save();
  let next;
  const settled = new Promise((resolve) => { next = resolve; });
  follow(state.project, command, controller.signal, (what) => {
    if (what === "output") { updateOutput(cards.get(command), command); return; }
    if (command.state !== "running") {
      if (command.state !== "serving") jobs.delete(command);
      next();
    }
    drawChat();
    saveSoon();
  });
  status("Running the command");
  await settled;
  setRunning(null);
  status("");
  await refresh(); // the command may have changed files
  drawChat();
  drawCode();
  const waiting = message.commands.some(({ state: now }) => !now);
  if (command.state === "failed" || (command.state === "done" && !waiting)) {
    if (!await sendResult(command) && activePlan()) { pausePlan("Paused, because the last answer didn't finish"); return; }
  } else if (command.state === "serving") status(`It is running at ${command.url}`);
  await advance();
}

// A request from the user, or a step of a plan. Other messages are automatic follow-ups.
// Small talk in between is not a request, so the work before it goes on.
const isRequest = (message) => message.role === "user" && !message.talk && (!message.label || message.ask);

function lastRequest() {
  const message = state.messages.findLast(isRequest);
  return message?.ask ?? message?.text ?? "";
}

// Tell the model how a command went. It fixes what failed, or does what is left.
// Returns false if the model's answer didn't finish.
async function sendResult(command) {
  if (running) return false;
  const steps = state.messages.length - 1 - state.messages.findLastIndex(isRequest);
  if (steps / 2 > MOST_STEPS) {
    note(`I stopped after ${MOST_STEPS} automatic steps. Read the last output, then tell me how to go on.`);
    return false;
  }
  const start = state.messages.length;
  const result = `\n$ ${command.text}\n${shorten(command.output)}\n`;
  const failed = command.state !== "done";
  const text = failed
    ? `This command failed (exit code ${command.code ?? "unknown"}):\n${result}\nThe request is: "${lastRequest()}"\n\nFind the cause in the output, ` +
      "and fix it. If a test fails, first work out whether the program or the test is wrong. Never loosen or remove a correct test to make it pass. " +
      "Look for the same mistake in the rest of the file, and correct every place at once. " +
      "Then write the run block for the command again. If the cause is a wrong command and not the files, write only the corrected run block."
    : `This command worked:\n${result}\nThe request is: "${lastRequest()}"\n\nIf the whole request is done now, answer with one or two sentences ` +
      "about the result, and write no code and no run block. If a part of it is still missing, do only that part. Don't add things that the request doesn't ask for.";
  const label = failed ? "The command failed, so I'm fixing the cause" : "The command worked, so I'm checking what is left";
  if (await askModel(text, { label, remind: failed }) !== "done") return false;
  const misfits = lastReply().failed ?? [];
  if (misfits.length) {
    await askModel(`These changes could not be made:\n${list(misfits)}\n\nSend them again. Copy the FIND lines from the current files above.`,
      { label: "Some changes didn't fit, so I'm sending them again" });
  }
  // Small models like to repeat a command that just worked. If no file changed, it proves nothing new.
  const wroteFiles = state.messages.slice(start).some((message) => message.files?.length);
  if (!failed && !wroteFiles) {
    const reply = lastReply();
    reply.commands = reply.commands?.filter(({ text: line }) => !command.text.includes(line));
    if (!reply.text.trim() && !reply.commands?.length) reply.text = "Done.";
    drawChat();
    save();
  }
  bringDown(start);
  const reply = lastReply();
  if (failed && !reply.commands?.length && wroteFiles) {
    reply.commands = [{ text: command.text }]; // the fix still has to prove itself
    drawChat();
    save();
  }
  return true;
}

// ---------- Plans ----------

const activePlan = () => state.messages.findLast((message) => message.plan?.state === "going")?.plan;

async function makePlan(text, reason = "", seen) {
  if (!await prepare(text)) return;
  const message = { role: "assistant", text: "", files: [] };
  const goal = [text, seen?.design].filter(Boolean).join("\n\n");
  state.messages.push({ role: "user", text, seen }, message);
  const controller = new AbortController();
  setRunning(controller);
  drawChat();
  $("log").scrollTop = $("log").scrollHeight;
  status("Planning the steps");
  const explained = explainWait();
  try {
    const response = await fetch("/api/plan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ request: goal, names: Object.keys(state.files), model: $("model").value || null }),
      signal: controller.signal,
    });
    const answer = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(typeof answer.detail === "string" ? answer.detail : `The server answered ${response.status}.`);
    message.text = reason;
    message.plan = { goal, steps: answer.steps, state: "draft" };
    remembered({ mode: "agent" }); // the next message is about this work, not a new plan
    drawMode();
    status("Check the plan, then start it");
  } catch (error) {
    const stopped = controller.signal.aborted;
    Object.assign(message, { text: stopped ? "Stopped." : error.message, error: !stopped });
    status(stopped ? "Stopped" : "There is no plan yet");
  }
  explained();
  setRunning(null);
  drawChat();
  $("log").scrollTop = $("log").scrollHeight;
  save();
}

function planCard(plan) {
  const buttons = [];
  const add = (text, action, main) => buttons.push({ text, action, main });
  if (plan.state === "draft" && !running) {
    add("Start", () => startPlan(plan), true);
    add("Do it in one go", () => { plan.state = "dropped"; generate(plan.goal, { inOneGo: true }); });
    add("Add a step", () => { plan.steps.push({ title: "", detail: "" }); drawChat(); });
    add("Cancel", () => { plan.state = "dropped"; drawChat(); save(); });
  } else if (plan.state === "paused" && !running) {
    add(`Do step ${nextStep(plan) + 1}`, () => startPlan(plan), true);
    add("Mark it as done and go on", () => { plan.steps[nextStep(plan)].state = "done"; startPlan(plan); });
  }
  return drawPlan(plan, buttons, (redraw) => { if (redraw) drawChat(); saveSoon(); });
}

function drawProgress() {
  const plan = state.messages.findLast((message) => ["going", "paused"].includes(message.plan?.state))?.plan;
  $("progress").hidden = !plan;
  if (!plan) return;
  const index = nextStep(plan);
  $("progress").textContent = index < 0 ? "Checking the whole result"
    : `${plan.state === "paused" ? "Paused at step" : "Step"} ${index + 1} of ${plan.steps.length}: ${plan.steps[index].title}`;
  $("progress").style.setProperty("--done", `${(100 * (index < 0 ? plan.steps.length : index)) / plan.steps.length}%`);
}

function pausePlan(why) {
  const plan = activePlan();
  if (!plan) return;
  Object.assign(plan, { state: "paused", why });
  drawChat();
  save();
}

function startPlan(plan) {
  if (running) return;
  plan.steps = plan.steps.filter((step) => step.title);
  if (!plan.steps.length) return;
  for (const { plan: other } of state.messages) if (other?.state === "going") other.state = "dropped";
  Object.assign(plan, { state: "going", why: undefined });
  drawChat();
  doStep();
}

async function doStep() {
  stopJobs(); // a server from an earlier step would run old code and keep its port
  await refresh();
  const plan = activePlan();
  if (!plan || running) return;
  const index = nextStep(plan);
  if (index < 0) { await finishPlan(plan); return; }
  plan.steps[index].state = "working";
  const start = state.messages.length;
  const label = `Step ${index + 1} of ${plan.steps.length}: ${plan.steps[index].title}`;
  const good = await writeAndTest(stepPrompt(plan, index), { label, ask: stepRequest(plan.steps[index]) });
  if (good) offerCheck(start);
  bringDown(start);
  if (good) await advance();
  else pausePlan(`Step ${index + 1} isn't finished. Read the messages below`);
}

// Go to the next step when nothing of this one is open.
async function advance() {
  const plan = activePlan();
  if (!plan || running) return;
  const commands = state.messages.slice(state.messages.findLastIndex((message) => message.ask)).flatMap((message) => message.commands ?? []);
  if (commands.some((command) => !command.state)) { status("The plan goes on after you run or skip the command"); return; }
  const last = commands.findLast((command) => command.state !== "skipped");
  if (state.messages.at(-1).error || ["failed", "stopped"].includes(last?.state)) {
    pausePlan(last ? "Paused, because the last command didn't work" : "Paused after a problem");
    return;
  }
  plan.steps[nextStep(plan)].state = "done";
  drawChat();
  save();
  await doStep();
}

async function finishPlan(plan) {
  // Each step passed its own checks. Now compare the page with the whole goal.
  const start = state.messages.length;
  const good = !mainPage(state.files) || needsServer(state.files) || await checkAndRepair(plan.goal);
  bringDown(start);
  plan.state = "done";
  state.messages.push({ role: "assistant", text: good ? `All ${plan.steps.length} steps are done. ${needsServer(state.files)
    ? "The page needs its server, so I couldn't try it out myself. Start the server, open the page, then tell me what to change."
    : "Try the result, then tell me what to change."}`
    : `All ${plan.steps.length} steps are done, but the last check found something. Read the message above.` });
  status("");
  drawChat();
  $("log").scrollTop = $("log").scrollHeight;
  save();
}

$("progress").onclick = () => $("log").querySelector(".plan:is(.going, .paused)")?.scrollIntoView({ block: "center" });

// ---------- Layout ----------

const narrow = () => matchMedia("(max-width: 1100px)").matches;

function showSidebar(open) {
  document.body.classList.toggle("no-sidebar", !open);
  if (!narrow()) remembered({ sidebar: open });
}

function showCode(open) {
  document.body.classList.toggle("with-code", open);
  $("show-code").hidden = open || !state.files[state.active];
}

function resize(width) {
  const value = Math.round(Math.max(360, Math.min(1100, width, innerWidth - 640)));
  document.documentElement.style.setProperty("--code-width", `${value}px`);
  $("divider").ariaValueNow = String(value);
}

$("divider").addEventListener("pointerdown", (event) => event.target.setPointerCapture(event.pointerId));
$("divider").addEventListener("pointermove", (event) => {
  if (event.target.hasPointerCapture(event.pointerId)) resize(innerWidth - event.clientX - 3);
});
$("divider").addEventListener("keydown", (event) => {
  const step = { ArrowLeft: 30, ArrowRight: -30 }[event.key];
  if (step) resize(Number(event.target.ariaValueNow) + step);
});
$("hide-sidebar").onclick = $("shade").onclick = () => showSidebar(false);
$("show-sidebar").onclick = () => showSidebar(true);
$("hide-code").onclick = () => showCode(false);
$("show-code").onclick = () => { drawCode(); showCode(true); };

// ---------- Settings ----------

function remembered(changes) {
  Object.assign(settings, changes);
  try { localStorage.setItem(SETTINGS_STORE, JSON.stringify(settings)); } catch { /* not remembered */ }
}

function drawMode() {
  $("mode").value = settings.mode;
  $("think").ariaPressed = String(settings.think);
}

$("mode").onchange = () => {
  remembered({ mode: $("mode").value });
  status({
    agent: "Agent writes, tests and repairs files",
    plan: "Plan splits a big task into steps, and you approve them first",
    chat: "Chat only answers, and leaves your files alone",
  }[settings.mode]);
};
$("think").onclick = () => {
  remembered({ think: !settings.think });
  drawMode();
  status(settings.think ? "The model thinks first, which can take minutes" : "The model answers at once");
};
$("auto-test").onchange = () => remembered({ autoTest: $("auto-test").checked });
$("open-settings").onclick = async () => {
  await loadModels();
  $("model-list").textContent = models.length ? models.join("\n") : "No model is connected. Start Ollama, then restart this server.";
  $("settings").showModal();
};
$("close-settings").onclick = () => $("settings").close();

// ---------- Attached files ----------

function drawAttached() {
  $("attached").replaceChildren(...[...(running ? [] : pictures), ...attached].map((one) => {
    const chip = button(`${one.name} ×`, () => {
      attached = attached.filter((file) => file !== one);
      pictures = pictures.filter((file) => file !== one);
      drawAttached();
    });
    if (one.thumb) chip.prepend(Object.assign(new Image(), { src: one.thumb, alt: "" }));
    chip.ariaLabel = `Take ${one.name} off`;
    return chip;
  }));
}

async function attach(files) {
  const refused = [];
  for (const file of files) {
    const picture = await readPicture(file);
    if (picture) { pictures = [...pictures.filter(({ name }) => name !== picture.name), picture].slice(-MOST_PICTURES); continue; }
    const text = file.size <= 200_000 ? await file.text() : "\0";
    if (text.includes("\0") || text.includes("\uFFFD")) { refused.push(file.name); continue; }
    attached = [...attached.filter(({ name }) => name !== file.name), { name: file.name, content: text }];
  }
  drawAttached();
  if (refused.length) status(`Only pictures, and text and code files up to 200 KB, work: ${refused.join(", ")} was left out`);
}

$("attach").onclick = () => $("file").click();
$("file").onchange = async () => { await attach($("file").files); $("file").value = ""; };
for (const type of ["dragover", "dragleave", "drop"]) {
  $("chat").addEventListener(type, (event) => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    $("composer").classList.toggle("drop", type === "dragover");
    if (type === "drop" && !running) attach(event.dataTransfer.files);
  });
}

$("prompt").addEventListener("paste", (event) => {
  const files = [...event.clipboardData.files];
  if (!files.length || running) return;
  event.preventDefault();
  attach(files);
});

// ---------- Controls ----------

$("composer").addEventListener("submit", (event) => {
  event.preventDefault();
  if (running) { running.abort(); return; }
  const text = $("prompt").value.trim() || (pictures.length ? "Build a web page with the design in this picture." : "");
  if (!text) return;
  $("prompt").value = "";
  generate(text);
});
$("prompt").addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
  event.preventDefault();
  if (!running) $("composer").requestSubmit();
});
$("source").addEventListener("scroll", syncScroll);
$("source").addEventListener("input", () => {
  state.files[state.active].content = $("source").value;
  paint();
  saveSoon();
});
$("undo").onclick = () => {
  const file = state.files[state.active];
  file.content = file.history.pop();
  setPreview(false);
  drawCode();
  save();
};
$("preview").onclick = () => { setPreview(!previewing); drawCode(); };
$("improve").onclick = () => { if (narrow()) showCode(false); generate(IMPROVE, { polish: true }); };
$("copy").onclick = async () => {
  try {
    await navigator.clipboard.writeText(state.files[state.active].content);
    $("copy").textContent = "Copied";
  } catch {
    $("copy").textContent = "Copy failed";
  }
  setTimeout(() => { $("copy").textContent = "Copy"; }, 1500);
};
$("download").onclick = () => {
  const content = new Blob([state.files[state.active].content], { type: "text/plain" });
  saveAs(content, state.active.split("/").pop());
};
$("download-all").onclick = async () => {
  try {
    const response = await fetch("/api/zip", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ files: currentFiles() }),
    });
    if (!response.ok) throw new Error();
    saveAs(await response.blob(), `${state.project ?? "fastcoder-files"}.zip`);
  } catch {
    status("Download failed. Check that the Fastcoder server is running.");
  }
};
$("model").onchange = () => {
  try { localStorage.setItem(MODEL_STORE, $("model").value); } catch { /* not remembered */ }
  drawPlace();
  warmUp();
};
$("clear").onclick = async () => {
  stopJobs();
  await save();
  state = emptyState();
  onDisk = {};
  chatOnDisk = "[]";
  remember(null);
  setPreview(false);
  status("");
  $("find").value = "";
  if (narrow()) showSidebar(false);
  await drawProjects();
  drawChat();
  drawCode();
  $("prompt").focus();
};
$("find").oninput = drawHistory;
$("rename").onclick = async () => {
  $("menu").hidePopover();
  const old = menuFor;
  const name = prompt("New name", old)?.trim();
  if (!name || name === old) return;
  try {
    if (state.project === old) await save();
    await renameProject(old, name);
    if (state.project === old) { state.project = name; remember(name); }
  } catch (error) { status(error.message); }
  await drawProjects();
};
$("remove").onclick = async () => {
  $("menu").hidePopover();
  const name = menuFor;
  if (!confirm(`Remove "${name}" from the list? Its folder moves to ".removed" in your projects folder, so nothing is erased.`)) return;
  try {
    if (state.project === name) await save();
    await removeProject(name);
    if (state.project === name) { state.project = null; $("clear").click(); }
  } catch (error) { status(error.message); }
  await drawProjects();
};
addEventListener("focus", refresh);
addEventListener("pagehide", save);

// Where the chosen model runs: on this computer or somewhere else.
function drawPlace() {
  const name = $("model").value || server?.model || "";
  const cloud = Boolean(server) && (!server.local || /[:-]cloud$/.test(name));
  $("place").textContent = !server ? "Offline" : demo ? "Demo" : cloud ? "Cloud" : "Local";
  $("place").className = `badge${!server ? " off" : cloud ? " cloud" : ""}`;
  $("place").title = !server ? "The server is not running" : cloud ? "Your messages and files are sent to this model over the internet" : "The model runs on this computer";
  $("tagline").textContent = !server ? "Start the server, then reload this page"
    : demo ? "No model is connected yet, so replies are scripted"
    : cloud ? "Your AI assistant, using a cloud model" : "Your private, local AI assistant";
}

// Load the model into memory before it is needed. Only on this computer, because a
// request to a cloud model can cost money.
function warmUp() {
  if (!server || demo || running || $("place").textContent !== "Local") return;
  fetch("/api/warm", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: $("model").value || server.model }),
  }).catch(() => { /* the first message will say what is wrong */ });
}

async function loadModels() {
  const select = $("model");
  let wanted = select.value;
  try { wanted = localStorage.getItem(MODEL_STORE) ?? wanted; } catch { /* use the default */ }
  try {
    server = await (await fetch("/api/status")).json();
    demo = server.provider === "demo";
    models = demo ? [] : server.models;
  } catch {
    server = null;
    models = [];
  }
  const auto = new Option(models.length ? `Auto model (${server.model})` : "Auto model", "");
  select.replaceChildren(auto, ...models.map((name) => new Option(name)));
  if (models.includes(wanted)) select.value = wanted;
  drawPlace();
}

const openCompare = setUpCompare({
  currentFiles,
  useFiles(files) {
    for (const { name, content } of files) replaceFile(name, content);
    openFile(files.at(-1).name);
    save();
  },
});
$("compare").onclick = async () => {
  $("settings").close();
  await loadModels(); // a model may have been installed since the page opened
  const last = state.messages.findLast((message) => message.role === "user")?.text;
  openCompare({ models, demo, chosen: $("model").value || server?.model, prompt: $("prompt").value.trim() || last || STARTERS[1] });
};
try { Object.assign(settings, JSON.parse(localStorage.getItem(SETTINGS_STORE))); } catch { /* use the defaults */ }
$("auto-test").checked = settings.autoTest;
$("starters").replaceChildren(...STARTERS.map((text) => button(text, () => generate(text))));
showSidebar(settings.sidebar && !narrow());
drawMode();
drawChat();
drawCode();
await loadModels();
warmUp();
try {
  await moveOldWork();
  let last = null;
  try { last = localStorage.getItem(PROJECT_STORE); } catch { /* none */ }
  if (last) await openProject(last);
} catch {
  remember(null); // the folder is gone
}
await drawProjects();
drawChat();
drawCode();
$("prompt").focus();
