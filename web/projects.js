// Projects are folders on the computer that runs the server. See server/projects.py.

async function call(path, method = "GET", body) {
  const response = await fetch(`/api/projects${path}`, {
    method,
    headers: body && { "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(typeof data.detail === "string" ? data.detail : `The server answered ${response.status}.`);
  return data;
}

export const listProjects = () => call("");
export const createProject = (name) => call("", "POST", { name });
export const readProject = (name) => call(`/${encodeURIComponent(name)}`);
export const renameProject = (name, to) => call(`/${encodeURIComponent(name)}`, "PATCH", { name: to });
export const removeProject = (name) => call(`/${encodeURIComponent(name)}`, "DELETE");
export const saveChanges = (name, changes) => call(`/${encodeURIComponent(name)}`, "PUT", changes);

// "Build a shop for "Nilam Batik"..." -> "Nilam Batik". Without a quoted name, the first words.
export function projectName(request) {
  const quoted = request.match(/["“]([^"”\n]{2,40})["”]/)?.[1];
  const words = (quoted ?? request.replace(/^(please\s+)?(build|create|make|write|develop|generate)\s+(me\s+)?(an?\s+|the\s+)?/i, "").split(/\s+/).slice(0, 5).join(" "));
  const clean = words.replace(/[^\p{L}\p{N} -]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 50).replace(/^[-\s]+|[-\s]+$/g, "");
  return clean ? clean[0].toUpperCase() + clean.slice(1) : "Project";
}
