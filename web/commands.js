// Commands that the model suggests. Nothing runs before the user presses Run.
// A command: {text, state, output, code, seconds, url}
// state: undefined (waits for the user), running, serving, done, failed, stopped or skipped

import { readEvents } from "./stream.js";

const KEPT = 12_000; // characters of output kept in the chat
const SENT = 4_000;  // characters of output sent to the model

const WARNINGS = [
  [/\bsudo\b|\bsu\s/, "Asks for administrator rights. That doesn't work here."],
  [/\brm\s|\brmdir\b|\bunlink\b|\bdel\s|-delete\b|git\s+(clean|reset\s+--hard)|\bdrop\s+(table|database)/i, "Deletes files or data. That can't be undone."],
  [/(curl|wget)[^\n]*\|\s*(ba|z)?sh\b/, "Downloads a script and runs it without a check."],
  [/(^|[\s"'=:])(~|\.\.)(\/|\s|$)|\$\{?HOME\b|(^|[\s"'=])\/(?!dev\/null|tmp\b)\w/, "Uses files outside the project folder."],
  [/\bgit\s+push\b|\b(npm|yarn|pnpm|docker|dotnet nuget)\s+(publish|push)\b|\b(ssh|scp|rsync)\s|\bdeploy\b/, "Sends something to another computer."],
  [/\b(npm|pnpm|yarn|bun)\s+(i|install|add|ci|create|init)\b|\bnpx\s|\bpip3?\s+install\b|\bdotnet\s+(add|restore|tool)\b|\bbrew\s/, "Downloads packages from the internet."],
];

export const warningsFor = (text) => WARNINGS.filter(([pattern]) => pattern.test(text)).map(([, warning]) => warning);

// The command that proves the files just written, or null. files: name -> text.
// A small model often writes tests and then forgets to run them.
export function checkFor(files, written) {
  const names = Object.keys(files);
  const wrote = (pattern) => written.some((name) => pattern.test(name));
  if (wrote(/\.py$/i) && names.some((name) => /(^|\/)(test_[^/]*|[^/]*_test)\.py$/i.test(name))) {
    const needs = files["requirements.txt"] === undefined ? "" : " -r requirements.txt";
    return `python -m pip install -q pytest${needs}\npython -m pytest -q`;
  }
  if (wrote(/\.(cs|csproj|sln)$/i) && names.some((name) => /\.(csproj|sln)$/i.test(name))) {
    return names.some((name) => /tests?\.csproj$/i.test(name)) ? "dotnet test" : "dotnet build";
  }
  if (wrote(/\.([cm]?[jt]sx?|json)$/i) && files["package.json"] !== undefined) {
    let scripts = {};
    try { scripts = JSON.parse(files["package.json"]).scripts ?? {}; } catch { /* not valid yet */ }
    if (scripts.test && !scripts.test.includes("no test specified")) return "npm install\nnpm test";
  }
  return null;
}

// What a terminal would show: no colour codes, and only the last state of a progress line.
export function tidy(raw) {
  return raw
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07|\x1b[()][A-Z0-9]/g, "")
    .replace(/\r+\n/g, "\n")
    .split("\n").map((line) => line.slice(line.lastIndexOf("\r") + 1)).join("\n");
}

// The start says what ran, and the end says what went wrong.
export function shorten(output, most = SENT) {
  const text = output.trim();
  if (text.length <= most) return text || "(no output)";
  return `${text.slice(0, most / 4)}\n[...]\n${text.slice(-most * 3 / 4)}`;
}

// Run it, and call changed("output" or "state") as the command object changes.
export async function follow(project, command, signal, changed) {
  let raw = "";
  Object.assign(command, { state: "running", output: "", code: undefined, seconds: undefined, url: undefined });
  changed("state");
  try {
    const events = readEvents(`/api/projects/${encodeURIComponent(project)}/run`, { command: command.text }, signal);
    for await (const event of events) {
      if (event.type === "output") {
        raw = (raw + event.text).slice(-KEPT * 3);
        command.output = tidy(raw).slice(-KEPT);
        changed("output");
      } else if (event.type === "serving") {
        Object.assign(command, { state: "serving", url: event.url });
        changed("state");
      } else if (event.type === "exit") {
        Object.assign(command, { state: event.code === 0 ? "done" : "failed", code: event.code, seconds: event.seconds });
      }
    }
  } catch (error) {
    command.state = signal.aborted ? "stopped" : "failed";
    if (!signal.aborted) command.output = `${command.output}\n${error.message}`.trim();
  }
  changed("state");
}

const STATES = {
  running: () => "Running",
  serving: () => "Running in the background",
  done: ({ seconds }) => `Worked, ${seconds} s`,
  failed: ({ code }) => (code === undefined ? "Failed" : `Failed with code ${code}`),
  stopped: () => "Stopped",
  skipped: () => "Skipped",
};

// buttons: [{text, action, main}] from the app, which knows what can be done now
export function drawCommand(command, buttons) {
  const node = document.createElement("div");
  node.className = `command ${command.state ?? "waiting-for-you"}`;
  const add = (parent, tag, text, className = "") => {
    const child = Object.assign(document.createElement(tag), { textContent: text, className });
    parent.append(child);
    return child;
  };
  add(node, "pre", command.text).tabIndex = 0;
  if (!command.state) for (const warning of warningsFor(command.text)) add(node, "p", warning, "warning");
  const row = add(node, "div", "", "commandrow");
  add(row, "span", command.state ? STATES[command.state](command) : "Run this in the project folder?", "commandstate");
  for (const { text, action, main } of buttons) {
    const button = add(row, "button", text, main ? "main" : "soft");
    button.type = "button";
    button.onclick = action;
  }
  if (command.output || command.state === "running") {
    const details = add(node, "details", "");
    details.open = command.state !== "done";
    add(details, "summary", "Output");
    add(details, "pre", command.output, "output").tabIndex = 0;
  }
  return node;
}

// New output goes into the card that is there, so that its buttons keep working.
export function updateOutput(node, command) {
  const box = node?.querySelector(".output");
  if (!box) return;
  const follows = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  box.textContent = command.output;
  if (follows) box.scrollTop = box.scrollHeight;
}
