Reply in exactly this form. This example is for a different business, so copy the structure and class names, not the words, colours or items.

```html index.html
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Canal Bikes, rentals</title>
  <link rel="stylesheet" href="base.css">
  <link rel="stylesheet" href="style.css">
</head>
<body>
  <div class="app">
    <aside class="side">
      <a class="logo" href="#">Canal Bikes</a>
      <nav class="nav">
        <button class="active" data-view="overview">Overview</button>
        <button data-view="bikes">Bikes</button>
        <button data-view="repairs">Repairs</button>
      </nav>
    </aside>
    <main class="main">
      <section class="view" id="overview">
        <div class="topbar"><h1>Overview</h1><span class="muted">Today, 14 bikes are out</span></div>
        <div class="stats" id="stats"></div>
        <div class="panels">
          <div class="panel"><h2>Rentals in the last 7 days</h2><div class="bars" id="chart"></div></div>
          <div class="panel"><h2>Due back today</h2><ul class="rows" id="due"></ul></div>
        </div>
      </section>
      <section class="view" id="bikes" hidden>
        <div class="topbar"><h1>Bikes</h1><input class="input" type="search" id="search" placeholder="Search bikes" aria-label="Search bikes"></div>
        <div class="panel"><table><thead><tr><th>Bike</th><th>Place</th><th class="num">Price a day</th></tr></thead><tbody id="bike-rows"></tbody></table></div>
      </section>
      <section class="view" id="repairs" hidden>
        <div class="topbar"><h1>Repairs</h1></div>
        <div class="panel"><ul class="rows" id="repair-rows"><li><span>City bike 12, flat tyre</span><span class="tag">Waiting</span></li><li><span>Cargo bike 3, new brake pads</span><span class="tag">Ready on Friday</span></li></ul></div>
        <div class="panel"><h2>Report a repair</h2>
          <form id="repair-form">
            <label><span>Bike</span><input id="repair-bike" type="text" required></label>
            <button class="btn small" type="submit">Add repair</button>
            <p class="muted" id="repair-message" role="status"></p>
          </form>
        </div>
      </section>
    </main>
  </div>
  <script src="app.js" defer></script>
</body>
</html>
```

```css style.css
:root {
  --bg: #eef3f1;
  --surface: #ffffff;
  --text: #14302a;
  --muted: #566b65;
  --line: #dbe5e1;
  --accent: #0f766e;
  --on-accent: #ffffff;
  --side: #14302a;
  --on-side: #d5e5e0;
  --bar: #7fb5ad;
  --radius: 10px;
}
```

```javascript app.js
const $ = (id) => document.getElementById(id);
const money = (amount) => `EUR ${amount.toLocaleString()}`;
const bikes = [
  { name: "City bike", place: "Canal Street", price: 14, out: 9, due: "16:00" },
  { name: "Cargo bike", place: "Station", price: 32, out: 3, due: "17:30" },
  { name: "Tandem", place: "Station", price: 28, out: 2, due: "18:00" },
];
const week = [["Mon", 18], ["Tue", 22], ["Wed", 19], ["Thu", 27], ["Fri", 34], ["Sat", 51], ["Sun", 46]];

function drawOverview() {
  const out = bikes.reduce((sum, bike) => sum + bike.out, 0);
  const income = bikes.reduce((sum, bike) => sum + bike.out * bike.price, 0);
  const total = week.reduce((sum, [, count]) => sum + count, 0);
  const stats = [["Bikes out", out], ["Income today", money(income)], ["Rentals this week", total]];
  $("stats").innerHTML = stats.map(([label, value]) => `<div class="stat"><span>${label}</span><strong>${value}</strong></div>`).join("");
  const most = Math.max(...week.map(([, count]) => count));
  $("chart").innerHTML = week.map(([day, count]) => `<div class="${count === most ? "best" : ""}"><span>${count}</span><i style="--h:${(count / most) * 100}%"></i><span>${day}</span></div>`).join("");
  $("due").innerHTML = bikes.map((bike) => `<li><span>${bike.name}</span><strong>${bike.due}</strong></li>`).join("");
}

function drawBikes(text = "") {
  const found = bikes.filter((bike) => bike.name.toLowerCase().includes(text.toLowerCase()));
  $("bike-rows").innerHTML = found.map((bike) => `<tr><td>${bike.name}</td><td>${bike.place}</td><td class="num">${money(bike.price)}</td></tr>`).join("") || `<tr><td colspan="3">No bike has that name.</td></tr>`;
}

document.querySelectorAll("[data-view]").forEach((button) => {
  button.onclick = () => {
    document.querySelectorAll(".view").forEach((view) => { view.hidden = view.id !== button.dataset.view; });
    document.querySelectorAll("[data-view]").forEach((other) => other.classList.toggle("active", other === button));
  };
});
$("repair-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const row = document.createElement("li");
  row.textContent = $("repair-bike").value;
  $("repair-rows").append(row);
  $("repair-message").textContent = `Added ${row.textContent}.`;
  event.target.reset();
});
$("search").addEventListener("input", (event) => drawBikes(event.target.value));
drawOverview();
drawBikes();
```
