Reply in exactly this form. This example is for a different business, so copy the structure and class names, not the words, colours or products.

```html index.html
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Harbour Clay, tableware from Galle</title>
  <link rel="stylesheet" href="base.css">
  <link rel="stylesheet" href="style.css">
</head>
<body>
  <header class="site-header">
    <div class="container">
      <a class="logo" href="#top">Harbour Clay</a>
      <nav class="nav"><a href="#shop">Shop</a><a href="#story">Our story</a></nav>
      <div class="row">
        <button class="btn small outline menu-button" id="open-menu">Menu</button>
        <button class="btn small" id="open-cart">Cart <span id="count">0</span></button>
      </div>
    </div>
  </header>
  <main id="top">
    <section class="hero">
      <div class="container split">
        <div class="stack">
          <h1>Plates made to be used every day</h1>
          <p class="lead muted">Thrown by hand in Galle, safe in the dishwasher, and replaced free if one cracks in the first year.</p>
          <a class="btn" href="#shop">Shop tableware</a>
        </div>
        <div class="photo" style="--c1:#9fb8c4;--c2:#2f5468"></div>
      </div>
    </section>
    <section class="section" id="shop">
      <div class="container">
        <div class="section-head">
          <h2>This month's kiln</h2>
          <div class="row" id="filters"></div>
        </div>
        <div class="grid" id="products"></div>
      </div>
    </section>
    <section class="section dark" id="story">
      <div class="container split">
        <h2>Two potters and one very old kiln</h2>
        <p class="lead">Nimal and Ruwani fire forty pieces a week. When a glaze sells out, it is gone until the next firing.</p>
      </div>
    </section>
  </main>
  <footer class="site-footer">
    <div class="container"><p>14 Church Street, Galle Fort</p><p>Open Tuesday to Sunday, 9 to 5</p></div>
  </footer>
  <div class="overlay" id="overlay"></div>
  <aside class="drawer" id="drawer" aria-label="Cart">
    <div class="section-head"><h3>Your cart</h3><button class="btn small outline" id="close-cart">Close</button></div>
    <div class="stack" id="items"></div>
    <p>Total: <strong id="total"></strong></p>
  </aside>
  <script src="app.js" defer></script>
</body>
</html>
```

```css style.css
:root {
  --bg: #eef3f5;
  --surface: #ffffff;
  --text: #14262f;
  --muted: #4d626c;
  --line: #cfdbe0;
  --accent: #1f5a75;
  --on-accent: #ffffff;
  --radius: 2px;
  --font-display: "Optima", "Gill Sans", sans-serif;
}
```

```javascript app.js
const products = [
  { id: 1, name: "Dinner plate", note: "Sea glaze, 27 cm", type: "Plates", price: 3200, c1: "#a9c4cf", c2: "#3e6a7e" },
  { id: 2, name: "Tea bowl", note: "Unglazed foot, 300 ml", type: "Bowls", price: 1900, c1: "#d8cdb8", c2: "#8b7a5c" },
];
const cart = new Map(); // product id -> quantity
let filter = "All";
const $ = (id) => document.getElementById(id);
const money = (amount) => `LKR ${amount.toLocaleString()}`;

function drawProducts() {
  const types = ["All", ...new Set(products.map((p) => p.type))];
  $("filters").innerHTML = types.map((t) => `<button class="chip" aria-pressed="${t === filter}" data-type="${t}">${t}</button>`).join("");
  $("products").innerHTML = products.filter((p) => filter === "All" || p.type === filter).map((p) => `
    <article class="card">
      <div class="photo" style="--c1:${p.c1};--c2:${p.c2}"></div>
      <div class="card-info"><h3>${p.name}</h3><span class="price">${money(p.price)}</span></div>
      <p class="muted">${p.note}</p>
      <button class="btn small outline" data-add="${p.id}">Add to cart</button>
    </article>`).join("");
}

function drawCart() {
  const lines = [...cart].map(([id, quantity]) => ({ ...products.find((p) => p.id === id), quantity }));
  $("count").textContent = lines.reduce((sum, line) => sum + line.quantity, 0);
  $("total").textContent = money(lines.reduce((sum, line) => sum + line.quantity * line.price, 0));
  $("items").innerHTML = lines.map((line) => `
    <div class="row"><span>${line.name}</span>
      <button class="chip" data-less="${line.id}" aria-label="One less ${line.name}">-</button>${line.quantity}
      <button class="chip" data-add="${line.id}" aria-label="One more ${line.name}">+</button></div>`).join("") || "Your cart is empty.";
}

function change(id, by) {
  const quantity = (cart.get(id) ?? 0) + by;
  if (quantity > 0) cart.set(id, quantity); else cart.delete(id);
  drawCart();
}

function showCart(open) {
  $("drawer").classList.toggle("open", open);
  $("overlay").classList.toggle("open", open);
}

document.addEventListener("click", (event) => {
  const { add, less, type } = event.target.dataset;
  if (add) change(Number(add), 1);
  if (less) change(Number(less), -1);
  if (type) { filter = type; drawProducts(); }
});
$("open-menu").onclick = () => document.querySelector(".nav").classList.toggle("open");
$("open-cart").onclick = () => showCart(true);
$("close-cart").onclick = $("overlay").onclick = () => showCart(false);
document.addEventListener("keydown", (event) => { if (event.key === "Escape") showCart(false); });
drawProducts();
drawCart();
```
