// A plan: {goal, steps: [{title, detail, state}], state, why}
// plan.state: draft (the user can change it), going, paused, done or dropped
// step.state: undefined, working or done

// A long list of wishes with a backend is too much for one reply of a small model.
// Web pages without a backend are not: those work better in one piece.
export function isBigTask(request) {
  const wishes = request.split("\n").filter((line) => /^\s*([-*•]|\d+[.)])\s+\S/.test(line)).length;
  const backend = /\b(back-?end|api|database|sqlite|sql server|postgres\w*|mysql|fastapi|flask|django|express|asp\.?net|laravel|node(\.?js)?)\b|\.net\b/i;
  return wishes >= 4 && request.length > 400 && backend.test(request);
}

const MARKS = { done: "[done]", working: "[now]" };

export const planText = (plan) => `Plan:\n${plan.steps.map(({ title, detail }, index) => `${index + 1}. ${title}: ${detail}`).join("\n")}`;

export const nextStep = (plan) => plan.steps.findIndex((step) => step.state !== "done");

// What the checks compare the result with. It names no other steps, so the model stays with this one.
export const stepRequest = ({ title, detail }) => (detail ? `${title}: ${detail}` : title);

export function stepPrompt(plan, index) {
  const lines = plan.steps.map((step, at) => `${at + 1}. ${at === index ? "[now]" : MARKS[step.state] ?? "[later]"} ${stepRequest(step)}`);
  return `The goal of the whole project: ${plan.goal}\n\nThe plan:\n${lines.join("\n")}\n\n` +
    `Do only step ${index + 1} now: ${stepRequest(plan.steps[index])}\n\nKeep everything that the earlier steps made, and use its names. ` +
    'If this step can\'t do what the goal asks without a change to an earlier file, ' +
    'change that file too. Never leave a part out, and never return a placeholder such as 0 for something that isn\'t there. Don\'t start on later steps. If the files already have everything for this step, answer only "Already done."';
}

function make(tag, className, ...children) {
  const node = Object.assign(document.createElement(tag), { className });
  node.append(...children);
  return node;
}

// buttons: [{text, action, main}]. changed() is called after the user edits the draft.
export function drawPlan(plan, buttons, changed) {
  const draft = plan.state === "draft";
  const list = make("ol", "steps");
  plan.steps.forEach((step, index) => {
    const item = make("li", step.state ?? "");
    if (draft) {
      const text = Object.assign(make("textarea", ""), { value: stepRequest(step), rows: 1, ariaLabel: `Step ${index + 1}` });
      text.oninput = () => {
        const [title, ...rest] = text.value.split(":");
        Object.assign(step, { title: title.trim(), detail: rest.join(":").trim() });
        changed(false);
      };
      const remove = Object.assign(make("button", "icon", "×"), { type: "button", ariaLabel: `Take out step ${index + 1}` });
      remove.onclick = () => { plan.steps.splice(index, 1); changed(true); };
      item.append(text, remove);
    } else {
      item.append(make("strong", "", step.title));
      if (step.detail && step.state !== "done") item.append(make("span", "", step.detail));
    }
    list.append(item);
  });
  const finished = plan.steps.filter((step) => step.state === "done").length;
  const words = {
    draft: `${plan.steps.length} steps. You can change them first.`,
    going: `${finished} of ${plan.steps.length} done`,
    paused: plan.why ?? "Paused",
    done: `All ${plan.steps.length} steps are done`,
    dropped: "Not started",
  };
  const row = make("div", "commandrow", make("span", "commandstate", words[plan.state]));
  for (const { text, action, main } of buttons) {
    row.append(Object.assign(make("button", main ? "main" : "soft", text), { type: "button", onclick: action }));
  }
  return make("div", `plan ${plan.state}`, list, row);
}
