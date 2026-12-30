// Test a generated page: open it in a hidden sandbox at phone width, press its
// buttons, and collect what goes wrong in words that a model can act on.

import { buildPage, mainPage } from "./page.js";

const TIMEOUT = 10_000;

// Runs inside the sandbox, before the page's own scripts.
function probe(token) {
  const problems = new Map(); // text -> line number in the page, or 0
  let when = "while the page loads";
  const add = (text, line = 0) => { if (problems.size < 10 && !problems.has(text)) problems.set(text.slice(0, 300), line); };
  addEventListener("error", (event) => {
    const element = event.target;
    if (element instanceof Element) {
      add(`<${element.localName}> can't load ${element.getAttribute("src") ?? element.getAttribute("href")}`);
    } else {
      add(`${event.message} (${when})`, event.lineno);
    }
  }, true);
  addEventListener("unhandledrejection", (event) => add(`${event.reason} (${when})`));
  // What a visitor can see, for the check that nothing is missing.
  const takeInventory = () => {
    const words = (text) => (text ?? "").trim().replace(/\s+/g, " ").slice(0, 80);
    const items = [];
    for (const element of document.querySelectorAll("h1, h2, h3, summary, a, button, input, select, textarea, form")) {
      if (element.closest(".drawer, dialog, [hidden]")) continue;
      const label = words(element.labels?.[0]?.textContent) || words(element.getAttribute("aria-label")) || words(element.placeholder);
      const tag = element.localName;
      if (/^h\d$/.test(tag)) items.push(`heading: ${words(element.textContent)}`);
      else if (tag === "summary") items.push(`question that opens: ${words(element.textContent)}`);
      else if (tag === "a") items.push(`link: ${words(element.textContent)}`);
      else if (tag === "button") items.push(`button: ${words(element.textContent) || label}`);
      else if (tag === "input") items.push(`${element.type} input: ${label}`);
      else if (tag === "select") items.push(`menu: ${label} with choices ${[...element.options].map((option) => words(option.text)).join(", ")}`);
      else items.push(`${tag}: ${label}`);
    }
    return [...new Set(items)].slice(0, 80);
  };
  let inventory = [];
  addEventListener("load", () => setTimeout(() => {
    inventory = takeInventory();
    const width = document.documentElement.scrollWidth;
    if (width > innerWidth + 4) add(`On a ${innerWidth}px wide phone the page is ${width}px wide, so it scrolls sideways`);
    for (const element of document.querySelectorAll("main .grid, main [id]")) {
      const holdsItems = element.matches(".grid") || /product|item|list|grid|filter|gallery|card/i.test(element.id);
      if (holdsItems && element.matches("div, ul, section") && !element.textContent.trim() && !element.children.length) {
        add(`${element.id ? `#${element.id}` : "A grid"} is empty after the page loads`);
      }
    }
    const addToCart = [...document.querySelectorAll("button")].find((button) => /add to (cart|bag|basket)/i.test(button.textContent));
    const header = document.querySelector("header");
    if (addToCart && /cart|bag|basket/i.test(header?.textContent)) {
      when = 'after pressing "Add to cart"';
      const before = header.textContent;
      addToCart.click();
      if (header.textContent === before) add('Pressing "Add to cart" does not change the cart count in the header');
    }
    for (const button of [...document.querySelectorAll("button")].slice(0, 40)) {
      const name = (button.textContent.trim() || button.getAttribute("aria-label") || "a button").replace(/\s+/g, " ").slice(0, 40);
      when = `after pressing "${name}"`;
      button.click();
    }
    setTimeout(() => parent.postMessage({ token, problems: [...problems], inventory }, "*"), 300);
  }, 300));
}

// One missing element stops a script, and hides every later one. So list them all.
export function missingElements(files, pageName) {
  const html = files[pageName];
  const scripts = Object.keys(files).filter((name) => name.endsWith(".js") && html.includes(name));
  const everything = [html, ...scripts.map((name) => files[name])].join("\n");
  const known = new Set([...everything.matchAll(/\bid\s*=\s*\\?["'`]([\w-]+)/g)].map((match) => match[1]));
  const problems = [];
  for (const name of scripts) {
    const js = files[name];
    const used = [...js.matchAll(/getElementById\(\s*["'`]([\w-]+)["'`]/g), ...js.matchAll(/querySelector(?:All)?\(\s*["'`]#([\w-]+)/g)];
    if (/\$\s*=\s*\(?\w+\)?\s*=>\s*document\.getElementById/.test(js)) used.push(...js.matchAll(/\$\(\s*["'`]([\w-]+)["'`]/g));
    for (const id of new Set(used.map((match) => match[1]))) {
      if (!known.has(id)) problems.push(`${name} uses #${id}, but no element has id="${id}"`);
    }
  }
  return problems;
}

// Small models sometimes answer with only the lines they changed, which would
// replace a whole file with a fragment.
export function shrunkFiles(before, after) {
  return Object.keys(before).filter((name) =>
    /\.(js|html?)$/i.test(name) && before[name].length > 600 && (after[name] ?? "").length < before[name].length * 0.45);
}

// Returns { problems, inventory }, or null if the page couldn't be tested.
export async function checkPage(files, signal) {
  const name = mainPage(files);
  if (!name) return null;
  const token = crypto.randomUUID();
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-scripts");
  frame.setAttribute("aria-hidden", "true");
  frame.tabIndex = -1;
  frame.className = "test-frame";
  frame.srcdoc = buildPage(files, name, `(${probe})(${JSON.stringify(token)})`);
  const lines = frame.srcdoc.split("\n");
  const describe = ([text, line]) => {
    const code = lines[line - 1]?.trim();
    return code && code.length < 200 ? `${text}, at this line: ${code}` : text;
  };
  let finish;
  const found = await new Promise((resolve) => {
    finish = (event) => {
      if (event.source === frame.contentWindow && event.data?.token === token) resolve({ problems: event.data.problems.map(describe), inventory: event.data.inventory });
    };
    addEventListener("message", finish);
    signal?.addEventListener("abort", () => resolve(null));
    setTimeout(() => resolve(null), TIMEOUT);
    document.body.append(frame);
  });
  removeEventListener("message", finish);
  frame.remove();
  if (signal?.aborted) return null;
  const missing = missingElements(files, name);
  if (!found && !missing.length) return null;
  return { problems: [...missing, ...(found?.problems ?? [])], inventory: found?.inventory ?? [] };
}
