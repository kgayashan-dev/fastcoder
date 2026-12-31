// Build one self-contained page from the project's files, because the preview has no server.

export const isPage = (name) => /\.html?$/i.test(name);

export function mainPage(files) {
  const names = Object.keys(files).filter(isPage);
  return names.find((name) => name.endsWith("index.html")) ?? names[0];
}

// A page that gets its data from the project's own backend can't work in the sandbox,
// and a test there would report errors that aren't real.
export function needsServer(files) {
  const entries = Object.entries(files).map(([name, { content }]) => [name, content]);
  const backend = entries.some(([name, text]) => /\.(py|cs|php|go|rb|java)$|(^|\/)package\.json$/i.test(name)
    || (/\.[cm]?js$/i.test(name) && /\brequire\(["'](express|http|node:http)["']\)|from ["'](express|http|node:http)["']/.test(text)));
  const asks = entries.some(([name, text]) => /\.([cm]?js|html?)$/i.test(name) && /\bfetch\s*\(|\baxios\b|XMLHttpRequest/.test(text));
  return backend && asks;
}

// files: name -> text. firstScript: optional code that runs before anything else.
export function buildPage(files, name, firstScript = "") {
  const page = new DOMParser().parseFromString(files[name], "text/html");
  const local = (path) => files[path?.replace(/^\.?\//, "")];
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
    if (script.type) inline.type = script.type;
    inline.textContent = js.replaceAll("</script", "<\\/script");
    // Inline scripts can't be deferred, so a deferred one moves to the end instead.
    if (script.defer) {
      script.remove();
      page.body.append(inline);
    } else {
      script.replaceWith(inline);
    }
  }
  if (firstScript) {
    const script = page.createElement("script");
    script.textContent = firstScript;
    page.head.prepend(script);
  }
  return `<!doctype html>${page.documentElement.outerHTML}`;
}
