import { checkPage } from "./check.js";
import { setUpCompare } from "./compare.js";
import { highlight } from "./highlight.js";
import { renderMarkdown } from "./markdown.js";
import { buildPage, mainPage } from "./page.js";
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
const FIX_ROUNDS = 3;
const STARTERS = [
  "Build a website for a small coffee shop",
  "Write a Python script that totals a CSV column by group",
];

// messages: {role, text, files, error}. files: name -> {content, history: [earlier versions]}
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
let settings = { think: false, mode: "agent", autoTest: true, sidebar: true };
let paintQueued = false;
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

const status = (text) => { $("speed").textContent = text; };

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
  await save();
  const project = await readProject(name);
  const files = Object.fromEntries(project.files.map(({ name: file, content }) => [file, { content, history: [] }]));
  state = { project: name, messages: project.chat, files, active: mainPage(fileNames(files)) ?? Object.keys(files)[0] ?? null };
  onDisk = fileTexts();
  chatOnDisk = JSON.stringify(state.messages);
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
  if (chat !== chatOnDisk) {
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
  if (message.files?.length) {
    const links = document.createElement("div");
    links.className = "filelinks";
    for (const name of message.files) {
      const live = name === writing && message === state.messages.at(-1);
      const places = message.changes?.[name];
      const link = button(icon("code"), () => openFile(name), `filelink${live ? " writing" : ""}`);
      link.append(live ? `Writing ${name}` : places ? `${name}, ${places} ${places === 1 ? "place" : "places"} changed` : name);
      links.append(link);
    }
    node.append(links);
  }
  const notes = [message.fixes?.length && `Fixed automatically\n${message.fixes.join("\n")}`, message.check].filter(Boolean);
  for (const text of notes) {
    node.append(Object.assign(document.createElement("p"), { className: "fixes", textContent: text }));
  }
  if (!node.childNodes.length) node.append(Object.assign(document.createElement("div"), { className: "waiting" }));
  return node;
}

function drawChat() {
  const log = $("log");
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
  document.body.classList.toggle("fresh", !state.messages.length);
  log.replaceChildren(...state.messages.map(drawMessage));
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
  drawHistory();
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
        state.files[event.name].content = event.content;
        reply.changes = { ...reply.changes, [event.name]: (reply.changes?.[event.name] ?? 0) + event.applied };
      }
      reply.failed = [...(reply.failed ?? []), ...event.failed];
      drawCode();
      break;
    case "file_fix":
      state.files[event.name].content = event.content;
      reply.fixes = [...(reply.fixes ?? []), `${event.name}: ${event.notes.join(", ")}`];
      drawCode();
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

// Ask the model once. Returns "done", "partial", "stopped" or "failed".
async function askModel(text, { polish = false, label, mode = "agent", think = settings.think } = {}) {
  let outcome = "failed";
  if (!state.project) {
    try {
      await startProject(text);
    } catch (error) {
      status(`Couldn't make a project folder: ${error.message}`);
      return outcome;
    }
  }
  for (const { name, content } of attached) replaceFile(name, content);
  attached = [];
  drawAttached();
  // Errors are only for the person. The code itself is sent below, as the current files.
  const history = state.messages
    .filter((message) => !message.error && (message.text || message.files?.length))
    .map(({ role, text: said }) => ({
      role,
      content: said.trim() || "Done.",
    }));
  const reply = { role: "assistant", text: "", files: [] };
  state.messages.push({ role: "user", text, label }, reply);
  const body = {
    messages: [...history, { role: "user", content: text }],
    files: currentFiles(),
    model: $("model").value || null, // empty means the default model
    mode,
    think,
    polish,
  };
  setRunning(new AbortController());
  Object.assign(trace, { buckets: [], started: performance.now() });
  thinkingSince = 0;
  const ticker = setInterval(() => {
    drawTrace();
    if (thinkingSince) status(`Thinking, ${Math.round((performance.now() - thinkingSince) / 1000)} s`);
  }, 100);
  status("Reading the request");
  drawChat();
  $("log").scrollTop = $("log").scrollHeight;
  drawCode();
  try {
    for await (const event of streamReply(body, running.signal)) {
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
    if (!reply.text.trim() && !reply.files.length) {
      if (state.messages.at(-1).error) state.messages.splice(state.messages.indexOf(reply), 1);
      else reply.text = "The model sent an empty reply. Try rewording the request.";
    }
    writing = null;
    setRunning(null);
    drawTrace();
    drawChat();
    drawCode();
    save();
  }
  return outcome;
}

// Test the page. Returns what checkPage does.
async function testPage() {
  const controller = new AbortController();
  setRunning(controller);
  status("Testing the page");
  try {
    return await checkPage(fileTexts(), controller.signal);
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

// Look at the last reply: which edits didn't fit, what fails on the page, what is missing.
async function inspect(request) {
  const failed = lastReply().failed ?? [];
  if (!mainPage(state.files) || !settings.autoTest) return { problems: [], failed, works: true, sure: true, page: false };
  const tested = await testPage();
  if (!tested) return null;
  const works = !tested.problems.length;
  if (!works || failed.length || !request) return { problems: tested.problems, failed, works, sure: true, page: true };
  const { missing, sure } = await findMissing(request, tested.inventory);
  return { problems: missing, failed, works, sure, page: true };
}

const isEmptyPage = (problems) => problems.some((problem) => problem.includes("is empty after"));

function verdict(result, again) {
  if (!result.page) return again ? "All changes are made now." : "";
  const start = again ? "Tested again: it works" : "Tested the page: it works";
  return result.sure ? `${start} and nothing is missing.` : `${start}. The check for missing parts didn't finish, so compare it with your request yourself.`;
}

// Write, test, and let the model repair what the test finds. One crash hides the
// next, so a repair counts as progress when an old problem is gone, even if a new
// one shows up. Repairs that make no progress, or that empty the page, are undone.
async function generate(text, polish = false) {
  text = text.trim();
  if (!text || running) return;
  await refresh();
  if (settings.mode === "chat" && !polish) { await askModel(text, { mode: "chat" }); return; }
  const isChange = Object.keys(state.files).length > 0 && !text.endsWith("?");
  if (await askModel(text, { polish }) !== "done" || demo) return;
  if (isChange && !lastReply().files?.length && !lastReply().failed?.length) {
    const retry = `You didn't write any code. Do this request now, with edit blocks for the files that change:\n${text}`;
    if (await askModel(retry, { polish, label: "Automatic retry, because the reply had no code" }) !== "done") return;
  }
  if (!lastReply().files?.length && !lastReply().failed?.length) return;
  const goal = polish ? "" : text;
  let result = await inspect(goal);
  if (!result) return;
  let { problems, failed } = result;
  let working = result.works ? structuredClone(state.files) : null; // the last version without errors
  if (!problems.length && !failed.length) { note(verdict(result, false)); return; }
  for (let round = 1; round <= FIX_ROUNDS && (problems.length || failed.length); round += 1) {
    const todo = [...failed, ...problems];
    note(`Checked the result and found:\n${list(todo)}`);
    const saved = structuredClone(state.files);
    const outcome = await askModel(
      `I checked the result of this request: "${text}"\n\nI found these problems:\n${list(todo)}\n\nFix them all, so that ` +
      "the request is fully done. Use edit blocks, and copy the FIND lines from the current files above, because they may " +
      "have changed. The ids in the HTML and in the JavaScript must match. Keep every other feature and the design.",
      // Quick first. If that didn't work, take the time to think.
      { label: `Automatic fix, try ${round} of ${FIX_ROUNDS}`, think: settings.think || round > 1 },
    );
    if (outcome !== "done") {
      restore(saved);
      note("The fix didn't finish, so the version before it is back.");
      return;
    }
    result = await inspect(goal);
    if (!result) return;
    failed = result.failed;
    const left = result.problems;
    const progress = result.works || problems.some((problem) => !left.includes(problem));
    if (!progress || (isEmptyPage(left) && !isEmptyPage(problems))) {
      restore(saved);
      note("This fix didn't help, so the version before it is back.");
    } else {
      problems = left;
      if (result.works) working = structuredClone(state.files);
      if (!left.length && !failed.length) note(verdict(result, true));
    }
  }
  if (problems.length || failed.length) {
    const wasWorking = working && JSON.stringify(working) !== JSON.stringify(state.files) && !result.works;
    if (wasWorking) restore(working);
    const kept = wasWorking ? "\n\nThe last version that runs without errors is back." : "";
    state.messages.push({ role: "assistant", text: `I couldn't fix everything:\n${list([...failed, ...problems])}${kept}\n\nAsk again with a smaller request, or choose a stronger model at the top.`, error: true });
    drawChat();
    save();
  }
}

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
  $("mode").textContent = settings.mode === "agent" ? "Agent" : "Chat";
  $("think").ariaPressed = String(settings.think);
}

$("mode").onclick = () => {
  remembered({ mode: settings.mode === "agent" ? "chat" : "agent" });
  drawMode();
  status(settings.mode === "agent" ? "Agent writes, tests and repairs files" : "Chat only answers, and leaves your files alone");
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
  $("attached").replaceChildren(...attached.map(({ name }) => {
    const chip = button(`${name} ×`, () => { attached = attached.filter((file) => file.name !== name); drawAttached(); });
    chip.ariaLabel = `Take ${name} off`;
    return chip;
  }));
}

async function attach(files) {
  const refused = [];
  for (const file of files) {
    const text = file.size <= 200_000 ? await file.text() : "\0";
    if (text.includes("\0") || text.includes("\uFFFD")) { refused.push(file.name); continue; }
    attached = [...attached.filter(({ name }) => name !== file.name), { name: file.name, content: text }];
  }
  drawAttached();
  if (refused.length) status(`Only text and code files up to 200 KB work: ${refused.join(", ")} was left out`);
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

// ---------- Controls ----------

$("composer").addEventListener("submit", (event) => {
  event.preventDefault();
  if (running) { running.abort(); return; }
  const text = $("prompt").value;
  if (!text.trim()) return;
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
$("improve").onclick = () => { if (narrow()) showCode(false); generate(IMPROVE, true); };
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
