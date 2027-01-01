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
    for (const element of document.querySelectorAll("header, section, footer, img, h1, h2, h3, summary, a, button, input, select, textarea, form, table")) {
      // A closed section is a page that the menu opens, so it counts.
      if (element.closest(".drawer, dialog, [hidden]:not(section, .view)")) continue;
      const label = words(element.labels?.[0]?.textContent) || words(element.getAttribute("aria-label")) || words(element.placeholder);
      const tag = element.localName;
      if (tag === "header") items.push("section: header at the top");
      else if (tag === "section" || tag === "footer") items.push(`section: ${element.id || element.classList[0] || words(element.querySelector("h2")?.textContent)}`);
      else if (tag === "img") items.push(`photo: ${words(element.alt)}`);
      else if (/^h\d$/.test(tag)) items.push(`heading: ${words(element.textContent)}`);
      else if (tag === "table") items.push(`table with columns ${[...element.querySelectorAll("th")].map((cell) => words(cell.textContent)).join(", ")}, ${element.tBodies[0]?.rows.length ?? 0} rows`);
      else if (tag === "summary") items.push(`question that opens: ${words(element.textContent)}`);
      else if (tag === "a") items.push(`link: ${words(element.textContent)}`);
      else if (tag === "button") items.push(`button: ${words(element.textContent) || label}`);
      else if (tag === "input") items.push(`${element.type} input: ${label}`);
      else if (tag === "select") items.push(`menu: ${label} with choices ${[...element.options].map((option) => words(option.text)).join(", ")}`);
      else items.push(`${tag}: ${label}`);
    }
    // The text of each card, so that prices and types are in the list too.
    for (const card of [...document.querySelectorAll("main article, main .card")].slice(0, 12)) items.push(`item in a list: ${words(card.innerText)}`);
    return [...new Set(items)].slice(0, 90);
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

  // Notice whether an action has any effect: a change to the page, a scroll or a message.
  let effects = 0;
  const noted = () => { effects += 1; };
  new MutationObserver(noted).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  for (const name of ["confirm", "prompt", "scrollTo", "scrollBy", "scroll", "print", "open"]) window[name] = noted;
  let messages = 0;
  window.alert = () => { messages += 1; noted(); };
  Element.prototype.scrollIntoView = noted;
  HTMLFormElement.prototype.submit = noted;
  addEventListener("submit", (event) => {
    if (event.defaultPrevented) return;
    event.preventDefault();
    add(`Sending the form ${event.target.id ? `#${event.target.id}` : ""} reloads the page. Handle its "submit" event and call event.preventDefault()`);
  });
  async function hasEffect(action) {
    await pause(30);
    effects = 0;
    action();
    await pause(40);
    return effects > 0;
  }

  const SAMPLES = { email: "nimal@example.com", tel: "0771234567", number: "2", date: "2030-01-15", url: "https://example.com", password: "Sample-123" };
  function fillIn(field) {
    if (field.type === "checkbox" || field.type === "radio") field.checked = true;
    else if (field.localName === "select") field.value = [...field.options].find((option) => option.value)?.value ?? field.value;
    else if (/phone|mobile|tel/i.test(field.name + field.id)) field.value = SAMPLES.tel;
    else if (/mail/i.test(field.name + field.id)) field.value = SAMPLES.email;
    else field.value = SAMPLES[field.type] ?? (/address|street/i.test(field.name + field.id) ? "12 Main Street" : "Nimal Perera");
    for (const type of ["input", "change", "blur"]) field.dispatchEvent(new Event(type, { bubbles: type !== "blur" }));
  }

  async function tryForms() {
    for (const form of [...document.forms].slice(0, 4)) {
      const fields = [...form.elements].filter((field) => field.matches("input, textarea, select") && !["hidden", "submit", "button", "search"].includes(field.type));
      if (!fields.length) continue;
      const name = form.id ? `The form #${form.id}` : "The form";
      const send = [...form.elements].find((field) => field.matches("button:not([type=button], [type=reset]), input[type=submit]"))
        ?? [...form.elements, ...form.querySelectorAll("button")].find((field) => /send|submit|order|subscribe|sign|save|book|confirm|pay/i.test(field.textContent));
      if (!send) { add(`${name} has no button to send it. Add <button type="submit"> inside the form`); continue; }
      if (fields.every((field) => field.closest(".grid, article"))) continue;
      const header = document.querySelector("header")?.textContent ?? "";
      const isOrder = /checkout|order/i.test(form.id + form.className + send.textContent) && /(cart|bag|basket)\D*[1-9]/i.test(header);
      fields.forEach(fillIn);
      when = `after sending ${name.toLowerCase()} with good values`;
      if (!form.noValidate && !form.checkValidity()) continue; // it wants something that this test can't guess
      messages = 0;
      if (!await hasEffect(() => send.click())) add(`Sending ${name.toLowerCase()} with good values does nothing. Handle its "submit" event and show a message`);
      await pause(200);
      if (messages > 1) add(`${name} shows its message ${messages} times when it is sent once, because both the button's click and the form's "submit" event handle it. Keep only the "submit" handler`);
      if (isOrder && document.querySelector("header").textContent === header) add("After a complete order the cart still has the items. Empty the cart when the order is done");
    }
  }

  const quiet = /^(close|cancel|back|all|\W+)$|\d/i; // may rightly have nothing to do
  async function tryButtons() {
    for (const button of [...document.querySelectorAll("button")].slice(0, 40)) {
      if (!button.isConnected) continue;
      const name = words(button.textContent) || words(button.getAttribute("aria-label")) || "a button";
      when = `after pressing "${name}"`;
      const works = await hasEffect(() => button.click());
      const excused = quiet.test(name) || button.disabled || button.form || button.ariaPressed === "true" || button.matches(".active");
      if (!works && !excused) add(`Pressing "${name}"${button.id ? ` (#${button.id})` : ""} does nothing. Add its code in the script`);
    }
  }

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
  let photos = [];
  const visit = async () => {
    await pause(300);
    inventory = takeInventory();
    photos = [...document.images].map((image) => [image.getAttribute("src"), image.closest("[id]")?.id]);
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
    await tryForms();
    await tryButtons();
    await pause(300);
  };
  addEventListener("load", async () => {
    try {
      await visit();
    } catch (error) {
      add(`${error} (${when})`);
    }
    parent.postMessage({ token, problems: [...problems], inventory, photos }, "*");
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

// Photos that the request gives an address for, but that no file uses.
export function unusedPhotos(request, files) {
  const everything = Object.values(files).join("\n");
  return request.split("\n").flatMap((line) => {
    const address = line.match(/https?:\/\/[^\s"'<>)]+/)?.[0].replace(/[.,;]$/, "");
    const isPhoto = address && (/picsum|unsplash|pexels|placehold|\.(jpe?g|png|webp|gif|avif|svg)\b/i.test(address));
    return isPhoto && !everything.includes(address) ? [`This photo from the request is not used: ${line.replace(/^[-*\s]+/, "")}`] : [];
  });
}

// "shown" has [address, id of its part] for each photo on the loaded page.
// Photos that are in the HTML but gone once the page has loaded, because a script draws that part again.
export function lostPhotos(html, shown) {
  const images = [...new DOMParser().parseFromString(html, "text/html").images];
  const isShown = (image) => shown.some(([source, part]) => source === image.getAttribute("src") || part === image.closest("[id]").id);
  const lost = images.filter((image) => image.closest("[id]") && !isShown(image));
  if (!lost.length) return [];
  const names = lost.slice(0, 6).map((image) => image.alt || image.getAttribute("src")).join(", ");
  return [`These photos are in the HTML but visitors don't see them: ${names}. The script draws #${lost[0].closest("[id]").id} again without them. ` +
    "Give every item in the script's array an image field with its address, show it in the script's template with <img>, and remove the copies from the HTML"];
}

// Returns { problems, inventory }, or null if the page couldn't be tested.
export async function checkPage(files, signal) {
  const name = mainPage(files);
  if (!name) return null;
  const token = crypto.randomUUID();
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-scripts allow-forms");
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
      if (event.source === frame.contentWindow && event.data?.token === token) resolve({ problems: event.data.problems.map(describe), inventory: event.data.inventory, photos: event.data.photos });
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
  return { problems: [...missing, ...(found?.problems ?? []), ...(found?.photos ? lostPhotos(files[name], found.photos) : [])], inventory: found?.inventory ?? [] };
}
