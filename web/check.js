// Test a generated page: open it in a hidden sandbox at phone width, use it like a
// visitor (search, sort, shop, press every button), and collect what goes wrong in
// words that a model can act on.

import { buildPage, mainPage } from "./page.js";

const TIMEOUT = 30_000;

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
  // Browsers slow down timers in background tabs, but not messages. So wait with messages.
  const pause = async (time = 80) => {
    const end = performance.now() + time;
    while (performance.now() < end) {
      await new Promise((resolve) => {
        const channel = new MessageChannel();
        channel.port1.onmessage = () => { channel.port1.close(); resolve(); };
        channel.port2.postMessage(0);
      });
    }
  };
  const shown = (element) => element && element.getClientRects().length > 0 && getComputedStyle(element).visibility !== "hidden";
  const nameOf = (element) => words(element.labels?.[0]?.textContent) || words(element.getAttribute("aria-label")) || words(element.placeholder) || element.id;
  const inPanel = (element) => element.closest("dialog, .drawer, form");
  // The texts that a visitor sees in the main part, in order.
  const mainText = () => [...(document.querySelector("main") ?? document.body).querySelectorAll("*")]
    .filter((element) => !element.children.length && !element.closest("select, dialog, script, style") && shown(element))
    .map((element) => element.textContent.trim()).filter(Boolean).join("|");
  const words = (text) => (text ?? "").trim().replace(/\s+/g, " ").slice(0, 80);

  async function useControl(element, value) {
    element.value = value;
    const before = mainText();
    for (const type of ["input", "keyup", "change"]) element.dispatchEvent(new Event(type, { bubbles: true }));
    await pause();
    // The page may wait a moment before it redraws, and longer in a background tab.
    if (mainText() === before) await pause(document.hidden ? 1300 : 400);
    return mainText();
  }

  async function trySearchAndSort() {
    const isSearch = (input) => input.type === "search" || /search/i.test(nameOf(input) + input.id);
    const search = [...document.querySelectorAll("input")].find((input) => isSearch(input) && shown(input) && !inPanel(input));
    if (search) {
      const name = nameOf(search);
      const before = mainText();
      if (await useControl(search, "zzqx") === before) {
        add(`Typing in the "${name}" box does nothing. In its "input" event, filter the list by the text in the box and draw the list again`);
      }
      // The page may have drawn the box again, so look it up once more.
      const again = [...document.querySelectorAll("input")].find((input) => isSearch(input) && shown(input));
      if (again) await useControl(again, "");
    }
    const isSort = (select) => /sort|order|price|filter|categor|type/i.test(nameOf(select) + select.id + select.textContent);
    const sort = [...document.querySelectorAll("select")].find((select) => isSort(select) && shown(select) && !inPanel(select));
    if (sort && sort.options.length > 1) {
      const name = nameOf(sort);
      const id = sort.id;
      const use = (choice) => useControl((id && document.getElementById(id)) || sort, choice);
      const choices = [...sort.options].map((option) => option.value);
      const first = await use(choices[0]);
      let works = false;
      for (const choice of choices.slice(1)) {
        // It must make the same difference twice, so that a chance change doesn't count.
        works ||= await use(choice) !== first && await use(choices[0]) === first && await use(choice) !== first;
        await use(choices[0]);
      }
      if (!works) add(`Choosing something in the "${name}" menu does not change the list. In its "change" event, first store the chosen value (event.target.value) in the variable that the list uses, then draw the list again`);
    }
  }

  const isAdd = (button) => /add to (cart|bag|basket)/i.test(button.textContent);
  const cards = () => [...document.querySelectorAll("main article, main .grid > *")].filter((card) => card.querySelector("h2, h3, h4") && [...card.querySelectorAll("button")].some(isAdd));
  const cartText = () => [...document.querySelectorAll(".drawer, aside, [id*=cart i], [class*=cart i]")]
    .filter((part) => !part.closest("main article, main .grid, dialog, header")).map((part) => part.textContent).join(" ");
  const openDialog = () => [...document.querySelectorAll("dialog, [role=dialog], .dialog, .modal")].find((panel) => shown(panel) && !panel.matches(".drawer"));

  async function tryShopping() {
    if (!cards().length) return;
    const title = (card) => card.querySelector("h2, h3, h4");
    const second = cards()[1] ?? cards()[0];
    const secondName = words(title(second).textContent);
    when = `after pressing "Add to cart" on ${secondName}`;
    const header = document.querySelector("header");
    const before = header?.textContent;
    [...second.querySelectorAll("button")].find(isAdd).click();
    await pause();
    if (/cart|bag|basket/i.test(before) && header.textContent === before) add('Pressing "Add to cart" does not change the cart count in the header');
    if (cartText() && !cartText().includes(secondName)) add(`Pressing "Add to cart" on ${secondName} does not put ${secondName} in the cart`);
    // Open the last and the first product by picture, and buy each from its dialog.
    const names = [...new Set([cards().at(-1), cards()[0]].map((card) => words(title(card).textContent)))];
    const find = (name) => cards().find((card) => words(title(card).textContent) === name);
    let opened = false;
    for (const name of names) {
      const card = find(name);
      if (!card) continue;
      when = `after clicking the picture of ${name}`;
      (card.querySelector(".photo, img") ?? card).click();
      await pause();
      const dialog = openDialog();
      if (!dialog) continue;
      opened = true;
      if (!dialog.textContent.includes(name)) add(`Clicking the picture of ${name} opens a dialog about something else`);
      const buy = [...dialog.querySelectorAll("button")].find(isAdd);
      if (buy && !cartText().includes(name)) {
        when = `after pressing "Add to cart" in the dialog of ${name}`;
        buy.click();
        await pause();
        if (cartText() && !cartText().includes(name)) add(`Pressing "Add to cart" in the dialog of ${name} does not put ${name} in the cart. Remember which product the dialog shows`);
      }
      openDialog()?.close?.();
    }
    if (opened && find(names[0])) {
      when = `after clicking the name ${names[0]}`;
      title(find(names[0])).click();
      await pause();
      if (!openDialog()) add(`Clicking the name ${names[0]} does not open its dialog, but clicking its picture does`);
      openDialog()?.close?.();
    }
  }

  let inventory = [];
  const visit = async () => {
    await pause(300);
    inventory = takeInventory();
    const width = document.documentElement.scrollWidth;
    if (width > innerWidth + 4) add(`On a ${innerWidth}px wide phone the page is ${width}px wide, so it scrolls sideways`);
    for (const element of document.querySelectorAll("main .grid, main [id]")) {
      const holdsItems = element.matches(".grid") || /product|item|list|grid|filter|gallery|card/i.test(element.id);
      if (holdsItems && element.matches("div, ul, section") && !element.textContent.trim() && !element.children.length) {
        add(`${element.id ? `#${element.id}` : "A grid"} is empty after the page loads`);
      }
    }
    await trySearchAndSort();
    await tryShopping();
    for (const button of [...document.querySelectorAll("button")].slice(0, 40)) {
      const name = (button.textContent.trim() || button.getAttribute("aria-label") || "a button").replace(/\s+/g, " ").slice(0, 40);
      when = `after pressing "${name}"`;
      button.click();
    }
    await pause(300);
  };
  addEventListener("load", async () => {
    try {
      await visit();
    } catch (error) {
      add(`${error} (${when})`);
    }
    parent.postMessage({ token, problems: [...problems], inventory }, "*");
  });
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
