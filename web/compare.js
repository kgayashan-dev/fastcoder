// The "Compare models" window: one request, two models, measured one at a time.

import { highlight } from "./highlight.js";
import { streamReply } from "./stream.js";

const $ = (id) => document.getElementById(id);
const METRICS = [
  { key: "first_token_seconds", label: "First token", unit: " s", best: Math.min },
  { key: "tokens_per_second", label: "Tokens per second", unit: "", best: Math.max },
  { key: "seconds", label: "Total time", unit: " s", best: Math.min },
];

function make(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function createLane(number, useFiles) {
  const select = make("select", { ariaLabel: `Model ${number}` });
  const use = make("button", { type: "button", className: "quiet", textContent: "Use this code", disabled: true });
  const values = Object.fromEntries(METRICS.map(({ key }) => [key, make("dd", { textContent: "–" })]));
  const list = make("dl", {}, ...METRICS.map(({ key, label }) => make("div", {}, make("dt", { textContent: label }), values[key])));
  const status = make("p", { className: "lane-status", role: "status" });
  const code = make("pre", { tabIndex: 0, ariaLabel: `Code from model ${number}` });
  const lane = { select, use, values, status, code, files: [], result: null, queued: false };
  lane.node = make("div", { className: "lane" }, make("div", { className: "lane-top" }, select, use), list, status, code);
  use.onclick = () => { $("arena").close(); useFiles(lane.files); };
  return lane;
}

function reset(lane) {
  Object.assign(lane, { files: [], result: null });
  lane.use.disabled = true;
  lane.status.textContent = "";
  lane.code.textContent = "";
  for (const value of Object.values(lane.values)) {
    value.textContent = "–";
    value.className = "";
  }
}

function drawCode(lane) {
  if (lane.queued) return;
  lane.queued = true;
  requestAnimationFrame(() => {
    lane.queued = false;
    const follow = lane.code.scrollHeight - lane.code.scrollTop - lane.code.clientHeight < 60;
    lane.code.innerHTML = lane.files
      .map(({ name, content }) => (lane.files.length > 1 ? `<span class="c">${highlight(name, "a.txt")}</span>\n` : "") + highlight(content, name))
      .join("\n");
    if (follow && !lane.result) lane.code.scrollTop = lane.code.scrollHeight;
  });
}

async function runLane(lane, prompt, files, signal) {
  const model = lane.select.value;
  lane.status.textContent = "Loading the model into memory";
  const warm = await fetch("/api/warm", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model }),
    signal,
  });
  if (!warm.ok) throw new Error((await warm.json().catch(() => ({}))).detail ?? `The server answered ${warm.status}.`);
  lane.status.textContent = "Reading the request";
  const body = { messages: [{ role: "user", content: prompt }], files, model };
  for await (const event of streamReply(body, signal)) {
    if (event.type === "thinking") {
      lane.status.textContent = "Thinking";
    } else if (event.type === "file_start") {
      lane.files = lane.files.filter(({ name }) => name !== event.name);
      lane.files.push({ name: event.name, content: "" });
      lane.status.textContent = `Writing ${event.name}`;
    } else if (event.type === "code") {
      lane.files.at(-1).content += event.text;
      drawCode(lane);
    } else if (event.type === "file_edit") {
      if (event.content === null) lane.files = lane.files.filter(({ name }) => name !== event.name);
      else lane.files.find(({ name }) => name === event.name).content = event.content;
      drawCode(lane);
    } else if (event.type === "file_fix") {
      lane.files.find(({ name }) => name === event.name).content = event.content;
      drawCode(lane);
    } else if (event.type === "error") {
      throw new Error(event.message);
    } else if (event.type === "done") {
      lane.result = event;
      for (const { key, unit } of METRICS) lane.values[key].textContent = `${event[key]}${unit}`;
      const complete = event.finish === "stop";
      lane.status.textContent = `${event.tokens} tokens${complete ? "" : ", cut off before the end"}${lane.files.length ? "" : ", no code in the reply"}`;
      lane.use.disabled = !lane.files.length;
    }
  }
}

export function setUpCompare({ currentFiles, useFiles }) {
  const lanes = [createLane(1, useFiles), createLane(2, useFiles)];
  let running = null;
  $("lanes").append(...lanes.map((lane) => lane.node));

  function setRunning(controller) {
    running = controller;
    $("arena-run").textContent = running ? "Stop" : "Run comparison";
    $("arena-run").classList.toggle("stop", Boolean(running));
    $("arena-prompt").readOnly = Boolean(running);
    for (const lane of lanes) lane.select.disabled = Boolean(running);
  }

  function markBest() {
    if (!lanes.every((lane) => lane.result)) return;
    for (const { key, best } of METRICS) {
      const [a, b] = lanes.map((lane) => lane.result[key]);
      if (a !== b) lanes[a === best(a, b) ? 0 : 1].values[key].className = "best";
    }
  }

  $("arena-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (running) { running.abort(); return; }
    const prompt = $("arena-prompt").value.trim();
    if (!prompt) return;
    const controller = new AbortController();
    setRunning(controller);
    lanes.forEach(reset);
    lanes[1].status.textContent = "Waits for the first model to finish";
    for (const lane of lanes) {
      try {
        await runLane(lane, prompt, currentFiles(), controller.signal);
      } catch (error) {
        lane.status.textContent = error.name === "AbortError" ? "Stopped" : error.message;
      }
      if (controller.signal.aborted) break;
    }
    if (controller.signal.aborted && !lanes[1].result) lanes[1].status.textContent = "Stopped";
    markBest();
    setRunning(null);
  });
  // Results belong to the models that made them.
  for (const lane of lanes) lane.select.onchange = () => lanes.forEach(reset);
  $("arena-close").onclick = () => $("arena").close();
  $("arena").addEventListener("close", () => running?.abort());

  return function open({ models, demo, chosen, prompt }) {
    const ready = models.length > 1;
    lanes.forEach((lane, index) => {
      const before = lane.select.value;
      lane.select.replaceChildren(...models.map((name) => new Option(name)));
      const fallback = index ? models.find((name) => name !== lanes[0].select.value) : chosen;
      lane.select.value = models.includes(before) ? before : fallback ?? models[0] ?? "";
      lane.node.hidden = !ready;
    });
    if (!running) $("arena-prompt").value = prompt;
    $("arena-run").disabled = !ready;
    const count = currentFiles().length;
    $("arena-note").textContent = demo
      ? "No model is connected. Start Ollama, restart Fastcoder, then open this again."
      : !ready
        ? "You need a second model to compare. In a terminal, run: ollama pull qwen2.5-coder:1.5b. Then open this again."
        : `The models run one after the other so they don't slow each other down.${count ? ` Your open files (${count}) go along with the request.` : ""}`;
    $("arena").showModal();
  };
}
