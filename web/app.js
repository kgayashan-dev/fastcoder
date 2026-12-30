import { setUpCompare } from "./compare.js";
import { highlight } from "./highlight.js";
import { streamReply } from "./stream.js";

const $ = (id) => document.getElementById(id);
const STORE = "fastcoder-session";
const MODEL_STORE = "fastcoder-model";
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
  message.text.trim().replace(/\n{3,}/g, "\n\n").split(/(`[^`\n]+`)/).forEach((part, index) => {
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
  // Put the page's own CSS and JS files inline, because the preview has no server.
  const page = new DOMParser().parseFromString(state.files[state.active].content, "text/html");
  const local = (path) => state.files[path?.replace(/^\.?\//, "")]?.content;
  for (const link of page.querySelectorAll('link[rel="stylesheet"]')) {
    const css = local(link.getAttribute("href"));
    if (css === undefined) continue;
    const style = page.createElement("style");
    style.textContent = css;
    link.replaceWith(style);
  }
  for (const script of page.querySelectorAll("script[src]")) {
    const js = local(script.getAttribute("src"));
    if (js === undefined) continue;
    const inline = page.createElement("script");
    // Module scripts wait for the page to be parsed; plain inline ones do not.
    inline.type = script.defer || script.type === "module" ? "module" : "text/javascript";
    inline.textContent = js.replaceAll("</script", "<\\/script");
    script.replaceWith(inline);
  }
  $("frame").srcdoc = `<!doctype html>${page.documentElement.outerHTML}`;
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

async function generate(text) {
  text = text.trim();
  if (!text || running) return;
  // Errors are only for the person. File names stand in for code that is sent below.
  const history = state.messages
    .filter((message) => !message.error && (message.text || message.files?.length))
    .map(({ role, text: said, files }) => ({
      role,
      content: files?.length ? `${said.trim()}\n(Wrote ${files.join(", ")})` : said,
    }));
  const reply = { role: "assistant", text: "", files: [] };
  state.messages.push({ role: "user", text }, reply);
  const body = {
    messages: [...history, { role: "user", content: text }],
    files: currentFiles(),
    model: demo ? null : $("model").value,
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
      if (event.type !== "error") queuePaint();
    }
  } catch (error) {
    if (error.name === "AbortError") {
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
