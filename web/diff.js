// What a reply changed in a file, line by line, with removed lines in red and added ones in green.
// A diff: {added, removed, isNew, rows, more, open, undone}
// A row: [sign, old line number, new line number, text]. The sign is "-", "+", " " or "~" for a gap.

import { highlight } from "./highlight.js";

const AROUND = 3;        // unchanged lines shown around a change
const MOST_ROWS = 400;   // rows kept in the chat for one file
const OPEN_ROWS = 40;    // smaller changes are open from the start
const PEEK_ROWS = 10;    // a longer one shows its first lines
const MOST_CELLS = 4_000_000; // above this, comparing takes too long

const linesOf = (text) => (text === "" ? [] : text.replace(/\n$/, "").split("\n"));

// Returns ["=", "-" or "+"] steps that turn a into b, with as many kept lines as possible.
function steps(a, b) {
  if (a.length * b.length > MOST_CELLS) return [...a.map(() => "-"), ...b.map(() => "+")];
  const width = b.length + 1;
  const kept = new Uint32Array((a.length + 1) * width); // longest common part from here to the end
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      kept[i * width + j] = a[i] === b[j] ? kept[(i + 1) * width + j + 1] + 1
        : Math.max(kept[(i + 1) * width + j], kept[i * width + j + 1]);
    }
  }
  const result = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { result.push("="); i += 1; j += 1; }
    else if (i < a.length && (j === b.length || kept[(i + 1) * width + j] >= kept[i * width + j + 1])) { result.push("-"); i += 1; }
    else { result.push("+"); j += 1; }
  }
  return result;
}

// before is undefined for a new file. Returns null if nothing changed.
export function compareFiles(before, after) {
  if (before === after) return null;
  const a = linesOf(before ?? "");
  const b = linesOf(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end += 1;
  const moves = [
    ...Array(start).fill("="),
    ...steps(a.slice(start, a.length - end), b.slice(start, b.length - end)),
    ...Array(end).fill("="),
  ];
  const all = [];
  let i = 0;
  let j = 0;
  for (const move of moves) {
    if (move === "=") all.push([" ", ++i, ++j, b[j - 1]]);
    else if (move === "-") all.push(["-", ++i, null, a[i - 1]]);
    else all.push(["+", null, ++j, b[j - 1]]);
  }
  const near = new Uint8Array(all.length);
  all.forEach(([sign], at) => {
    if (sign !== " ") near.fill(1, Math.max(0, at - AROUND), at + AROUND + 1);
  });
  const rows = [];
  let hidden = 0;
  all.forEach((row, at) => {
    if (!near[at]) { hidden += 1; return; }
    if (hidden) rows.push(["~", null, null, hidden]);
    hidden = 0;
    rows.push(row);
  });
  if (hidden && rows.length) rows.push(["~", null, null, hidden]);
  const added = all.filter(([sign]) => sign === "+").length;
  const removed = all.filter(([sign]) => sign === "-").length;
  if (!added && !removed) return null; // only the line break at the end
  return {
    added,
    removed,
    isNew: before === undefined,
    rows: rows.slice(0, MOST_ROWS),
    more: Math.max(0, rows.length - MOST_ROWS),
    open: rows.length <= (before === undefined ? PEEK_ROWS + 4 : OPEN_ROWS) || "peek",
  };
}

// If as many lines went as came, they belong together. Mark the part of each that differs.
function marks(rows) {
  const marked = new Map();
  for (let at = 0; at < rows.length;) {
    let middle = at;
    while (rows[middle]?.[0] === "-") middle += 1;
    let end = middle;
    while (rows[end]?.[0] === "+") end += 1;
    const count = middle - at;
    if (count && end - middle === count) {
      for (let k = 0; k < count; k += 1) {
        const [old, now] = [rows[at + k][3], rows[middle + k][3]];
        const most = Math.min(old.length, now.length);
        let head = 0;
        while (head < most && old[head] === now[head]) head += 1;
        let tail = 0;
        while (tail < most - head && old[old.length - 1 - tail] === now[now.length - 1 - tail]) tail += 1;
        if (head + tail > 0.35 * Math.max(old.trim().length, now.trim().length)) {
          marked.set(at + k, [head, old.length - tail]);
          marked.set(middle + k, [head, now.length - tail]);
        }
      }
    }
    at = Math.max(end, at + 1);
  }
  return marked;
}

function make(tag, className, ...children) {
  const node = Object.assign(document.createElement(tag), { className });
  node.append(...children);
  return node;
}

// showAll is called when the user asks for the rest. Without it, all rows are drawn.
function drawRows(diff, name, showAll) {
  const marked = marks(diff.rows);
  const box = make("div", "diffrows");
  box.tabIndex = 0;
  // A long edit may start with lines that didn't change. Show it from its first change.
  const first = Math.max(0, diff.rows.findIndex(([sign]) => sign === "+" || sign === "-") - 1);
  const until = showAll ? first + PEEK_ROWS : diff.rows.length;
  diff.rows.forEach(([sign, old, now, text], at) => {
    if (at >= until || (showAll && at < first)) return;
    if (sign === "~") {
      box.append(make("div", "gap", `${text} unchanged ${text === 1 ? "line" : "lines"}`));
      return;
    }
    const code = make("code", "");
    const part = marked.get(at);
    if (part) code.append(text.slice(0, part[0]), make("mark", "", text.slice(...part)), text.slice(part[1]));
    else code.innerHTML = highlight(text, name);
    const row = make("div", sign === "-" ? "gone" : sign === "+" ? "came" : "", make("i", "", String(now ?? old)), make("b", "", sign === "-" ? "−" : sign), code);
    box.append(row);
  });
  if (showAll) {
    const rest = make("button", "rest", `Show all ${diff.added + diff.removed} changed lines`);
    rest.type = "button";
    rest.onclick = showAll;
    box.append(rest);
  } else if (diff.more) box.append(make("div", "gap", `${diff.more} more rows. Open the file to see everything`));
  return box;
}

// buttons: [{text, action}]
export function drawDiff(name, diff, buttons) {
  const card = make("div", `diff${diff.undone ? " undone" : ""}`);
  const toggle = make("button", "difftitle",
    make("span", "diffname", `${diff.isNew ? "Created" : "Edited"} ${name}`),
    make("span", "plus", `+${diff.added}`));
  if (diff.removed) toggle.append(make("span", "minus", `−${diff.removed}`));
  if (diff.undone) toggle.append(make("span", "", "Undone"));
  toggle.type = "button";
  const show = () => {
    toggle.ariaExpanded = String(Boolean(diff.open));
    card.querySelector(".diffrows")?.remove();
    // open: true for everything, false for nothing, and "peek" for the first lines
    if (diff.open) card.append(drawRows(diff, name, diff.open === "peek" ? () => { diff.open = true; show(); } : null));
  };
  toggle.onclick = () => { diff.open = !diff.open; show(); };
  const head = make("div", "diffhead", toggle);
  for (const { text, action } of buttons) {
    head.append(Object.assign(make("button", "soft", text), { type: "button", onclick: action }));
  }
  card.append(head);
  show();
  return card;
}
