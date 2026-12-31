// Draw a model's Markdown as page elements. Text is never read as HTML, so a reply
// can't put its own scripts or tags on the page.

import { highlight } from "./highlight.js";

const EXTENSIONS = { javascript: "js", python: "py", csharp: "cs", typescript: "ts", bash: "sh", shell: "sh", yaml: "yml" };

function make(tag, ...children) {
  const node = document.createElement(tag);
  node.append(...children);
  return node;
}

function inline(text) {
  return text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\(https?:\/\/[^\s)]+\))/).filter(Boolean).map((part) => {
    if (part.length > 2 && part.startsWith("`") && part.endsWith("`")) return make("code", part.slice(1, -1));
    if (part.length > 4 && part.startsWith("**") && part.endsWith("**")) return make("strong", part.slice(2, -2));
    const link = part.match(/^\[([^\]]+)\]\((https?:[^\s)]+)\)$/);
    if (link) return Object.assign(make("a", link[1]), { href: link[2], target: "_blank", rel: "noreferrer" });
    return part;
  });
}

function codeBlock(language, code) {
  const copy = Object.assign(make("button", "Copy"), { type: "button" });
  copy.onclick = async () => {
    try { await navigator.clipboard.writeText(code); copy.textContent = "Copied"; } catch { copy.textContent = "Copy failed"; }
    setTimeout(() => { copy.textContent = "Copy"; }, 1500);
  };
  const body = make("pre");
  body.tabIndex = 0;
  body.innerHTML = highlight(code, `a.${EXTENSIONS[language] ?? (language || "txt")}`); // highlight() escapes the code
  const block = make("div", make("div", make("span", language || "text"), copy), body);
  block.className = "codeblock";
  return block;
}

function table(lines) {
  const cells = (line) => line.trim().replace(/^\||\|$/g, "").split("|").map((cell) => cell.trim());
  const [head, , ...rows] = lines;
  const result = make("table", make("thead", make("tr", ...cells(head).map((cell) => make("th", ...inline(cell))))),
    make("tbody", ...rows.map((row) => make("tr", ...cells(row).map((cell) => make("td", ...inline(cell)))))));
  const wrap = make("div", result);
  wrap.className = "tablewrap";
  return wrap;
}

export function renderMarkdown(text) {
  const lines = text.replace(/\r/g, "").split("\n");
  const nodes = [];
  let index = 0;
  const take = (test) => {
    const taken = [];
    while (index < lines.length && test(lines[index])) taken.push(lines[index++]);
    return taken;
  };
  while (index < lines.length) {
    const line = lines[index];
    const fence = line.match(/^\s*(`{3,})\s*([\w+#-]*)/);
    const heading = line.match(/^(#{1,6})\s+(.*)/);
    if (!line.trim()) {
      index += 1;
    } else if (fence) {
      index += 1;
      const code = take((next) => !new RegExp(`^\\s*${fence[1]}\`*\\s*$`).test(next));
      index += 1;
      nodes.push(codeBlock(fence[2].toLowerCase(), code.join("\n")));
    } else if (heading) {
      index += 1;
      nodes.push(make(heading[1].length < 3 ? "h3" : "h4", ...inline(heading[2])));
    } else if (/^\s*[-*+]\s+/.test(line)) {
      nodes.push(make("ul", ...take((next) => /^\s*[-*+]\s+/.test(next)).map((item) => make("li", ...inline(item.replace(/^\s*[-*+]\s+/, ""))))));
    } else if (/^\s*\d+[.)]\s+/.test(line)) {
      const list = make("ol", ...take((next) => /^\s*\d+[.)]\s+/.test(next)).map((item) => make("li", ...inline(item.replace(/^\s*\d+[.)]\s+/, "")))));
      list.start = Number(line.match(/\d+/)[0]);
      nodes.push(list);
    } else if (line.includes("|") && /^[\s|:-]*-[\s|:-]*$/.test(lines[index + 1] ?? "")) {
      nodes.push(table(take((next) => next.includes("|"))));
    } else {
      const first = lines[index++];
      const rest = take((next) => next.trim() && !/^(\s*```|#{1,6}\s|\s*[-*+]\s|\s*\d+[.)]\s)/.test(next));
      nodes.push(make("p", ...inline([first, ...rest].join("\n"))));
    }
  }
  return nodes;
}
