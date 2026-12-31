// Send one request to the server and yield its events as they arrive.

const LAST = ["done", "error", "exit"];

export const streamReply = (body, signal) => readEvents("/api/generate", body, signal);

export async function* readEvents(path, body, signal) {
  const response = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) {
    const { detail } = await response.json().catch(() => ({}));
    throw new Error(typeof detail === "string" ? detail : `The server answered ${response.status}.`);
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let rest = "";
  let finished = false;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    const lines = (rest + value).split("\n");
    rest = lines.pop();
    for (const line of lines) {
      const event = JSON.parse(line);
      finished ||= LAST.includes(event.type);
      yield event;
    }
  }
  if (!finished) throw new Error("The connection to the server was lost.");
}
