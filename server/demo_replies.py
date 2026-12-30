"""Scripted replies, so the interface can be tried before a model is installed."""

TIMER = """<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Focus timer</title>
  <style>
    body { font: 18px system-ui; display: grid; place-items: center; min-height: 100vh; margin: 0; background: #eef3ea; color: #20301f; }
    main { text-align: center; }
    output { display: block; font-size: 6rem; font-variant-numeric: tabular-nums; }
    button { font: inherit; padding: .6rem 1.4rem; border: 0; border-radius: 6px; background: #2f6b3a; color: white; cursor: pointer; }
  </style>
</head>
<body>
  <main>
    <h1>Focus timer</h1>
    <output id="clock">25:00</output>
    <button id="toggle">Start</button>
  </main>
  <script>
    const LENGTH = 25 * 60;
    let left = LENGTH;
    let timer = null;
    const clock = document.getElementById("clock");
    const toggle = document.getElementById("toggle");

    function draw() {
      const minutes = String(Math.floor(left / 60)).padStart(2, "0");
      const seconds = String(left % 60).padStart(2, "0");
      clock.value = `${minutes}:${seconds}`;
      toggle.textContent = timer ? "Pause" : "Start";
    }

    function stop() {
      clearInterval(timer);
      timer = null;
    }

    toggle.addEventListener("click", () => {
      if (timer) {
        stop();
      } else {
        timer = setInterval(() => {
          left -= 1;
          if (left <= 0) { stop(); left = LENGTH; }
          draw();
        }, 1000);
      }
      draw();
    });
  </script>
</body>
</html>"""

PYTHON = '''"""Add up one column of a CSV file, grouped by another."""

import csv
import sys
from collections import defaultdict


def totals(path, group_by, value):
    result = defaultdict(float)
    with open(path, newline="", encoding="utf-8") as file:
        for row in csv.DictReader(file):
            result[row[group_by]] += float(row[value])
    return dict(result)


if __name__ == "__main__":
    if len(sys.argv) != 4:
        sys.exit("Usage: python totals.py FILE GROUP_COLUMN VALUE_COLUMN")
    for name, amount in sorted(totals(*sys.argv[1:]).items()):
        print(f"{name:<20} {amount:>12,.2f}")
'''

RESET = """
    document.getElementById("reset").addEventListener("click", () => {
      stop();
      left = LENGTH;
      draw();
    });
  </script>"""


def demo_reply(prompt, files):
    note = "This is a scripted demo reply, because no model is connected yet. "
    if "python" in prompt.lower() or "csv" in prompt.lower():
        return f"{note}It shows a Python file.\n\n```python totals.py\n{PYTHON}```\n\nRun it with a CSV file, a group column and a value column."
    if any(file["name"] == "index.html" for file in files):
        page = TIMER.replace(
            '<button id="toggle">Start</button>',
            '<button id="toggle">Start</button>\n    <button id="reset">Reset</button>',
        ).replace("\n  </script>", RESET)
        return f"{note}It rewrites the page with a reset button.\n\n```html index.html\n{page}\n```\n\nUndo in the code panel brings the earlier version back."
    return f"{note}It shows a focus timer.\n\n```html index.html\n{TIMER}\n```\n\nOpen the preview to try it, then ask for a change."
