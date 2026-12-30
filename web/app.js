import { checkPage, shrunkFiles } from "./check.js";
import { setUpCompare } from "./compare.js";
import { highlight } from "./highlight.js";
import { buildPage, mainPage } from "./page.js";
import { streamReply } from "./stream.js";

const $ = (id) => document.getElementById(id);
const STORE = "fastcoder-session";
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
let state = { messages: [], files: {}, active: null };
let running = null;      // AbortController while a reply is streaming
let writing = null;      // name of the file being written now
let previewing = false;
let demo = false;
let models = [];
let paintQueued = false;

// ---------- Session ----------

function save() {
  try { localStorage.setItem(STORE, JSON.stringify(state)); } catch { /* storage is full or blocked */ }
}

function load() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE));
    if (Array.isArray(saved?.messages) && saved.files) state = saved;
  } catch { /* start fresh */ }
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
    link.textContent = name === writing && message === state.messages.at(-1) ? `Writing ${name}` : `Open ${name}`;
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
  $("clear").disabled = $("compare").disabled = Boolean(running);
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
      replaceFile(event.name, "");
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
  state.messages.findLast((message) => message.role === "assistant" && !message.error).check = text;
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
  try {
    const response = await fetch("/api/review", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ request, inventory, model: $("model").value }),
      signal: controller.signal,
    });
    if (!response.ok) return [];
    return (await response.json()).missing.map((thing) => `Missing from the page: ${thing}`);
  } catch {
    return []; // the page works, so a failed review doesn't matter
  } finally {
    setRunning(null);
    $("speed").textContent = controller.signal.aborted ? "Stopped" : "Checked the page";
    drawCode();
  }
}

// Put back files that came back as fragments, test the page, then look for missing parts.
async function inspect(before, request) {
  const fragments = shrunkFiles(before, fileTexts());
  for (const name of fragments) {
    state.files[name].content = before[name];
    state.files[name].history.pop();
  }
  const tested = await testPage();
  if (!tested) return null;
  const works = !tested.problems.length;
  const problems = works && !fragments.length && request ? await findMissing(request, tested.inventory) : tested.problems;
  return { problems, fragments, works };
}

const isEmptyPage = (problems) => problems.some((problem) => problem.includes("is empty after"));

// Write, test, and let the model repair what the test finds. One crash hides the
// next, so a repair counts as progress when an old problem is gone, even if a new
// one shows up. Repairs that make no progress, or that empty the page, are undone.
async function generate(text, polish = false) {
  text = text.trim();
  if (!text || running) return;
  const start = fileTexts();
  const isChange = Boolean(mainPage(state.files)) && !text.endsWith("?");
  if (await askModel(text, { polish }) !== "done" || demo) return;
  if (isChange && !state.messages.at(-1).files?.length) {
    const retry = `You didn't write any code. Do this request now, and write the complete files that change:\n${text}`;
    if (await askModel(retry, { polish, label: "Automatic retry, because the reply had no code" }) !== "done") return;
  }
  if (!state.messages.at(-1).files?.length || !mainPage(state.files)) return;
  const goal = polish ? "" : text;
  let result = await inspect(start, goal);
  if (!result) return;
  let { problems, fragments } = result;
  let working = result.works ? structuredClone(state.files) : null; // the last version without errors
  if (!problems.length && !fragments.length) { note("Tested the page: it works and nothing is missing."); return; }
  for (let round = 1; round <= FIX_ROUNDS && (problems.length || fragments.length); round += 1) {
    const whole = fragments.map((name) => `Your last reply had only a part of ${name}, so I didn't use it. Write all of ${name}, from the first line to the last, with the change in it`);
    const todo = [...whole, ...problems];
    note(`Tested the page and found:\n${list(fragments.map((name) => `only a part of ${name} was written, so the earlier file is back`).concat(problems))}`);
    const saved = structuredClone(state.files);
    const before = fileTexts();
    const outcome = await askModel(
      `I tested the page after this request: "${text}"\n\nI found these problems:\n${list(todo)}\n\nFix them all, so that the ` +
      "request is fully done. The ids in the HTML and in the JavaScript must match: add the missing elements to index.html " +
      "if a feature needs them. Keep every feature and the design. For each file you change, write the complete file, not " +
      "only the changed lines, under the same name. Don't write any other code blocks.",
      { label: `Automatic fix, try ${round} of ${FIX_ROUNDS}` },
    );
    if (outcome !== "done") {
      restore(saved);
      note("The fix didn't finish, so the version before it is back.");
      return;
    }
    result = await inspect(before, goal);
    if (!result) return;
    fragments = result.fragments;
    const left = result.problems;
    const progress = result.works || problems.some((problem) => !left.includes(problem));
    if (fragments.length || !progress || (isEmptyPage(left) && !isEmptyPage(problems))) {
      restore(saved);
      note("This fix didn't help, so the version before it is back.");
    } else {
      problems = left;
      if (result.works) working = structuredClone(state.files);
      if (!left.length) note("Tested again: it works and nothing is missing.");
    }
  }
  if (problems.length || fragments.length) {
    const wasWorking = working && JSON.stringify(working) !== JSON.stringify(state.files) && !result.works;
    if (wasWorking) restore(working);
    const open = problems.length ? `I couldn't fix everything:\n${list(problems)}` : "The model kept writing only part of a file, so that change isn't in the page.";
    const kept = wasWorking ? "\n\nThe last version that runs without errors is back." : "";
    state.messages.push({ role: "assistant", text: `${open}${kept}\n\nAsk again with a smaller request, or choose a larger model at the top.`, error: true });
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
  save();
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
    saveAs(await response.blob(), "fastcoder-files.zip");
  } catch {
    $("speed").textContent = "Download failed. Check that the Fastcoder server is running.";
  }
};
$("model").onchange = () => {
  try { localStorage.setItem(MODEL_STORE, $("model").value); } catch { /* not remembered */ }
};
$("clear").onclick = () => {
  if (state.messages.length && !confirm("Start a new chat? This removes the messages and files here.")) return;
  state = { messages: [], files: {}, active: null };
  setPreview(false);
  $("speed").textContent = "Ready";
  drawChat();
  drawCode();
  save();
};

load();
drawChat();
drawCode();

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
