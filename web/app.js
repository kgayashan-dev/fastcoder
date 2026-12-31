import { checkPage } from "./check.js";
import { setUpCompare } from "./compare.js";
import { highlight } from "./highlight.js";
import { buildPage, mainPage } from "./page.js";
import { createProject, listProjects, projectName, readProject, saveChanges } from "./projects.js";
import { streamReply } from "./stream.js";

const $ = (id) => document.getElementById(id);
const OLD_STORE = "fastcoder-session"; // work from before projects were folders
const PROJECT_STORE = "fastcoder-project";
const MODEL_STORE = "fastcoder-model";
const IMPROVE = "Improve this page. Rewrite index.html only: make the headline shorter and more specific, " +
  "replace general phrases with concrete details, and use hero, split, photo and dark so that no two sections " +
  "next to each other look alike. Keep every id, every script and every feature. " +
  "Change style.css only if the colours don't suit the subject.";
const FIX_ROUNDS = 3;
const STARTERS = [
  "Build a focus timer as a web page",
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
let paintQueued = false;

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
      $("speed").textContent = `Not saved to the folder: ${error.message}`;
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
  $("speed").textContent = project.left_out.length ? `Left out ${project.left_out.length} large or binary files` : `Saved in ${project.path}`;
  await drawProjects();
  drawChat();
  drawCode();
  $("log").scrollTop = $("log").scrollHeight;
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

async function drawProjects() {
  const select = $("project");
  let projects = [];
  try { ({ projects } = await listProjects()); } catch { /* the server is away */ }
  const options = projects.map((name) => new Option(name));
  if (!state.project) options.unshift(new Option("New project", ""));
  select.replaceChildren(...options);
  select.value = state.project ?? "";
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
  node.className = `message ${message.role}${message.error ? " error" : ""}`;
  (message.label ?? message.text).trim().replace(/\n{3,}/g, "\n\n").split(/(`[^`\n]+`)/).forEach((part, index) => {
    if (index % 2) {
      const code = document.createElement("code");
      code.textContent = part.slice(1, -1);
      node.append(code);
    } else {
      node.append(part);
    }
  });
  for (const name of message.files ?? []) {
    const link = document.createElement("button");
    link.type = "button";
    link.className = "filelink";
    const places = message.changes?.[name];
    const what = places ? `Open ${name}, ${places} ${places === 1 ? "place" : "places"} changed` : `Open ${name}`;
    link.textContent = name === writing && message === state.messages.at(-1) ? `Writing ${name}` : what;
    link.onclick = () => openFile(name);
    node.append(link);
  }
  if (message.fixes?.length) {
    const note = document.createElement("p");
    note.className = "fixes";
    note.textContent = `Fixed automatically\n${message.fixes.join("\n")}`;
    node.append(note);
  }
  if (message.check) {
    const note = document.createElement("p");
    note.className = "fixes";
    note.textContent = message.check;
    node.append(note);
  }
  if (!node.childNodes.length) node.textContent = "Waiting for the first word";
  return node;
}

function drawChat() {
  const log = $("log");
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
  if (state.messages.length) {
    log.replaceChildren(...state.messages.map(drawMessage));
  } else {
    const box = document.createElement("div");
    box.className = "starters";
    const intro = document.createElement("p");
    intro.textContent = "Say what the code should do. For example:";
    box.append(intro, ...STARTERS.map((text) => {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = text;
      button.onclick = () => generate(text);
      return button;
    }));
    log.replaceChildren(box);
  }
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
  show("code");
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
  $("send").textContent = running ? "Stop" : "Generate";
  $("send").classList.toggle("stop", Boolean(running));
  $("clear").disabled = $("compare").disabled = $("project").disabled = Boolean(running);
  $("model").disabled = Boolean(running) || models.length < 2;
}

function handle(event, reply) {
  switch (event.type) {
    case "thinking":
      $("speed").textContent = "Thinking";
      break;
    case "chat":
      countPiece(event.text.length);
      reply.text += event.text;
      break;
    case "file_start":
      // One reply is one step for Undo, even if it changes the file several times.
      if (reply.files.includes(event.name) && state.files[event.name]) state.files[event.name].content = "";
      else replaceFile(event.name, "");
      if (!reply.files.includes(event.name)) reply.files.push(event.name);
      writing = state.active = event.name;
      setPreview(false);
      drawCode();
      show("code");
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
      $("speed").textContent = "Stopped by an error";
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
async function askModel(text, { polish = false, label } = {}) {
  let outcome = "failed";
  if (!state.project) {
    try {
      await startProject(text);
    } catch (error) {
      $("speed").textContent = `Couldn't make a project folder: ${error.message}`;
      return outcome;
    }
  }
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
    model: demo ? null : $("model").value,
    polish,
  };
  setRunning(new AbortController());
  Object.assign(trace, { buckets: [], started: performance.now() });
  const ticker = setInterval(drawTrace, 100);
  $("speed").textContent = "Reading the request";
  drawChat();
  $("log").scrollTop = $("log").scrollHeight;
  drawCode();
  try {
    for await (const event of streamReply(body, running.signal)) {
      if (event.type === "file_start") $("speed").textContent = `Writing ${event.name}`;
      handle(event, reply);
      if (event.type === "done") outcome = ["length", "interrupted"].includes(event.finish) ? "partial" : "done";
      if (event.type !== "error") queuePaint();
    }
  } catch (error) {
    if (error.name === "AbortError") {
      outcome = "stopped";
      reply.text += writing ? `\n\nStopped. ${writing} is incomplete.` : "\n\nStopped.";
      $("speed").textContent = "Stopped";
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
  $("speed").textContent = "Testing the page";
  try {
    return await checkPage(fileTexts(), controller.signal);
  } finally {
    setRunning(null);
    $("speed").textContent = controller.signal.aborted ? "Stopped" : "Tested the page";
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
  $("speed").textContent = "Checking that nothing is missing";
  const unsure = { missing: [], sure: false }; // the page works, so a failed review only means less is known
  try {
    const response = await fetch("/api/review", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ request, inventory, model: $("model").value }),
      signal: controller.signal,
    });
    if (!response.ok) return unsure;
    const { missing, finished } = await response.json();
    return { missing: missing.map((thing) => `Missing from the page: ${thing}`), sure: finished };
  } catch {
    return unsure;
  } finally {
    setRunning(null);
    $("speed").textContent = controller.signal.aborted ? "Stopped" : "Checked the page";
    drawCode();
  }
}

const lastReply = () => state.messages.findLast((message) => message.role === "assistant" && !message.error);

// Look at the last reply: which edits didn't fit, what fails on the page, what is missing.
async function inspect(request) {
  const failed = lastReply().failed ?? [];
  if (!mainPage(state.files)) return { problems: [], failed, works: true, sure: true, page: false };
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
      { label: `Automatic fix, try ${round} of ${FIX_ROUNDS}` },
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

function show(view) {
  document.body.dataset.view = view;
  for (const button of document.querySelectorAll("[data-show]")) {
    button.ariaPressed = String(button.dataset.show === view);
  }
}

function resize(width) {
  const value = Math.round(Math.min(720, Math.max(280, Math.min(width, innerWidth - 360))));
  document.documentElement.style.setProperty("--chat-width", `${value}px`);
  $("divider").ariaValueNow = String(value);
}

$("divider").addEventListener("pointerdown", (event) => event.target.setPointerCapture(event.pointerId));
$("divider").addEventListener("pointermove", (event) => {
  if (event.target.hasPointerCapture(event.pointerId)) resize(event.clientX - 4);
});
$("divider").addEventListener("keydown", (event) => {
  const step = { ArrowLeft: -20, ArrowRight: 20 }[event.key];
  if (step) resize(Number(event.target.ariaValueNow) + step);
});
document.querySelectorAll("[data-show]").forEach((button) => {
  button.onclick = () => show(button.dataset.show);
});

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
$("improve").onclick = () => { show("chat"); generate(IMPROVE, true); };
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
    $("speed").textContent = "Download failed. Check that the Fastcoder server is running.";
  }
};
$("model").onchange = () => {
  try { localStorage.setItem(MODEL_STORE, $("model").value); } catch { /* not remembered */ }
};
$("clear").onclick = async () => {
  await save();
  state = emptyState();
  onDisk = {};
  chatOnDisk = "[]";
  remember(null);
  setPreview(false);
  $("speed").textContent = "Ready";
  await drawProjects();
  drawChat();
  drawCode();
  $("prompt").focus();
};
$("project").onchange = async () => {
  if (!$("project").value) return;
  try {
    await openProject($("project").value);
  } catch (error) {
    $("speed").textContent = error.message;
    await drawProjects();
  }
};
addEventListener("focus", refresh);
addEventListener("pagehide", save);

async function loadModels() {
  const select = $("model");
  try {
    const status = await (await fetch("/api/status")).json();
    demo = status.provider === "demo";
    models = demo ? [] : status.models;
    let wanted = select.value;
    try { wanted = localStorage.getItem(MODEL_STORE) ?? wanted; } catch { /* use the default */ }
    select.replaceChildren(...(demo ? ["Demo, no model connected"] : models).map((name) => new Option(name)));
    if (models.includes(wanted)) select.value = wanted;
  } catch {
    models = [];
    select.replaceChildren(new Option("Server not reachable"));
  }
  select.disabled = Boolean(running) || models.length < 2;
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
  await loadModels(); // a model may have been installed since the page opened
  const last = state.messages.findLast((message) => message.role === "user")?.text;
  openCompare({ models, demo, chosen: $("model").value, prompt: $("prompt").value.trim() || last || STARTERS[1] });
};
await loadModels();

drawChat();
drawCode();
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
