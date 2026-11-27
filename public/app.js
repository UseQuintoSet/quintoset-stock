// Plain JS, no build. Everything that touches data goes through /api (netlify/functions/api.mjs).
// Text coming from the sheet is always written with textContent, never as HTML.
const $ = (id) => document.getElementById(id);
const KEY = "5set-stock-signed-in";
// Product text fields. Same names as the input ids and as FIELDS in the function.
const FIELDS = ["name", "collection", "color", "size", "logo", "material", "model"];
// "Verão 26 · Preto · M": what tells two products with the same name apart.
const details = (product) => FIELDS.slice(1).map((field) => product[field]).filter(Boolean).join(" · ");
// "Camiseta · Verão 26 · Preto · M": one product in one line of text.
const full = (product) => [product.name, details(product)].filter(Boolean).join(" · ");
// Money as "R$ 1.234,56". A product without a price has no total either, and both show as nothing.
const brl = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
const money = (value) => (value == null ? "" : brl.format(value));
// The number in a field the masks format: "1.000,50" is 1000.5, and an empty field is null.
const amount = (text) => (text ? Number(text.replaceAll(".", "").replace(",", ".")) : null);
// What the units in stock are worth. Worked out in cents, so 3 x 0,10 is 0,30 and not 0,30000000000000004.
// The + 0 turns the -0 of "no price charged, stock under zero" into a plain 0.
const total = (product) => (product.price == null ? null : (Math.round(product.price * 100) * product.stock) / 100 + 0);

// The session is a cookie this script cannot read, and the password is never kept. This only
// remembers that a login happened, so the right screen shows before the API answers. It gives
// no access: without a good cookie the first call comes back 401 and the login shows.
let signedIn = false;
try {
  signedIn = localStorage.getItem(KEY) === "1";
  localStorage.removeItem("5set-stock-password"); // older versions kept the password here
} catch { /* storage blocked, ask every visit */ }
let products = []; // [{ sku, ...FIELDS, price, stock }], price is a number of reais or null
let current = null; // product on the scan screen waiting for a quantity
let editing = null; // product in the stock and price dialog
let picked = null; // product the ⋯ menu was opened for
let camera = null; // ZXing controls while the camera is on
let skip = { sku: "", until: 0 }; // the label is still in front of the camera right after a read

async function api(body) {
  const res = await fetch("/api", {
    method: body ? "POST" : "GET",
    // The browser sends the session cookie by itself.
    headers: body && { "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    // Wrong password, or the session ended. The login screen says which.
    signedIn = false;
    try { localStorage.removeItem(KEY); } catch {}
    say("login-status", data.error ?? "", true);
    route();
  }
  if (!res.ok) throw new Error(data.error ?? "Algo deu errado. Tente de novo.");
  return data;
}

// Opens a dialog with the focus on the dialog itself, not on a button inside it. A button that the
// page focuses gets a focus ring before anyone touched it, which shows on phones, and in the
// confirmations it would let the Enter of a USB scanner press it.
function show(id) {
  $(id).showModal();
  $(id).focus();
}

// A product's fields other than the name, as chips, the empty ones left out.
// Every panel that shows one product uses it.
function tags(id, product) {
  $(id).replaceChildren(
    ...FIELDS.slice(1).filter((field) => product[field]).map((field) => {
      const chip = document.createElement("span");
      chip.className = "chip";
      chip.textContent = product[field];
      return chip;
    }),
  );
}

function say(id, text, isError = false) {
  $(id).textContent = text;
  $(id).classList.toggle("err", isError);
}

// Says what an action just did: a title and a line or two of detail, gone after a few seconds.
// The toast is a popover, so it also shows above a dialog that is open (the label of a new product).
// ponytail: above an open dialog the toast is outside it, and a screen reader skips what is outside.
// Only the new product toast shows that way, and that dialog names the product itself.
let toastTimer;
function toast(...lines) {
  const el = $("toast");
  el.hidePopover(); // showing it again puts it above any dialog opened since the last one
  el.showPopover();
  // Filled once it is on screen, which is what makes a screen reader announce it.
  el.replaceChildren(...lines.map((text, i) => Object.assign(document.createElement(i ? "span" : "strong"), { textContent: text })));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.hidePopover(), 8000);
}

// Formats a text field while it is typed in, with one of the masks of mask.js. The mask gets the
// text as the key left it and the text from before the key, and says what to show and where the caret goes.
function masked(input, mask) {
  // beforeinput has the text from before the key even when the page changed the field in between
  // (a form reset, a dialog opening). Not every change fires it, so the last text shown is kept too.
  let last = "";
  input.addEventListener("beforeinput", () => { last = input.value; });
  input.addEventListener("input", (event) => {
    const { text, caret } = mask(input.value, input.selectionStart, last, event.data);
    input.value = last = text;
    input.setSelectionRange(caret, caret);
  });
}
masked($("price"), maskMoney);
masked($("qty"), maskInt);
masked($("stock-price"), maskMoney);

// Runs a form action with the submit button off, so a double tap cannot register twice.
async function guard(event, statusId, action) {
  event.preventDefault();
  const button = event.target.querySelector("[type=submit]");
  button.disabled = true;
  try {
    await action();
  } catch (err) {
    say(statusId, err.message, true);
  } finally {
    button.disabled = false;
  }
}

function route() {
  const view = !signedIn ? "login" : location.hash === "#baixa" ? "baixa" : "produtos";
  for (const section of document.querySelectorAll("main > section")) section.hidden = section.id !== view;
  document.querySelector(".nav-links").hidden = !signedIn;
  for (const link of document.querySelectorAll(".nav-links a")) {
    if (link.hash === `#${view}`) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  // Leaving the scan screen ends the scan: the camera goes off, and the product and the message
  // that were on it are gone when the person comes back.
  if (view !== "baixa") {
    stopCamera();
    setCurrent(null);
    say("scan-status", "");
  }
}

async function load() {
  products = await api();
  say("product-status", ""); // the only thing shown there is a failed load
  render();
}

// The first load after the page opens or a login.
const start = () => load().catch((err) => say("product-status", err.message, true));

// Column filters: the controls in the table header. data-filter is the product field each one tests.
const filters = [...document.querySelectorAll("[data-filter]")];
const sameText = (a, b) => a.localeCompare(b, "pt-BR", { numeric: true });

function matches(product) {
  return filters.every(({ dataset: { filter }, value }) => {
    if (!value) return true;
    if (filter === "sku") return product.sku.includes(value.trim());
    if (filter === "stock") return value === "in" ? product.stock > 0 : product.stock <= 0;
    return product[filter] === value;
  });
}

// The products changed: sort them and refill the filter options, then draw.
function render() {
  const key = (product) => `${product.name} ${details(product)}`;
  products.sort((a, b) => sameText(key(a), key(b)));
  // Options are the values the products really have, so anything typed by hand in the sheet can be filtered too.
  for (const select of filters) {
    const field = select.dataset.filter;
    if (!FIELDS.includes(field)) continue;
    const picked = select.value;
    const values = [...new Set(products.map((product) => product[field]).filter(Boolean))].sort(sameText);
    select.replaceChildren(new Option("Todos", ""), ...values.map((value) => new Option(value)));
    select.value = values.includes(picked) ? picked : "";
  }
  draw();
}

const PAGE = 50; // products per page of the table
let page = 0; // page on screen, counted from 0

// Draws one page of the rows that pass the filters. A filter or page change calls only this.
function draw() {
  for (const filter of filters) filter.classList.toggle("on", filter.value !== "");
  // On a small screen the filters are closed behind this button, so it says how many are in use.
  const inUse = filters.filter((filter) => filter.value !== "").length;
  $("filters-toggle").textContent = inUse ? `Filtros (${inUse})` : "Filtros";
  $("filters-toggle").hidden = products.length === 0;
  const shown = products.filter(matches);
  // The numbers above the list are about everything the filters let through, not only this page.
  // Only what is really there has a value: a stock at zero or under it counts as nothing, and a
  // product without a price cannot be added up, so the small line says how many of those have stock.
  const stocked = shown.filter((product) => product.stock > 0);
  const priced = stocked.filter((product) => product.price != null);
  $("s-value").textContent = money(priced.reduce((cents, product) => cents + Math.round(product.price * 100) * product.stock, 0) / 100);
  $("s-unpriced").textContent = priced.length < stocked.length ? `Sem preço: ${stocked.length - priced.length}` : "";
  $("s-units").textContent = stocked.reduce((units, product) => units + product.stock, 0).toLocaleString("pt-BR");
  $("s-count").textContent = shown.length.toLocaleString("pt-BR");
  $("s-of").textContent = shown.length < products.length ? `de ${products.length.toLocaleString("pt-BR")}` : "";
  $("s-out").textContent = (shown.length - stocked.length).toLocaleString("pt-BR");
  $("stats").hidden = products.length === 0;
  // A delete or a filter can leave the current page past the end.
  page = Math.min(page, Math.max(0, Math.ceil(shown.length / PAGE) - 1));
  const start = page * PAGE;
  const end = Math.min(start + PAGE, shown.length);
  // The page buttons are there twice, above and under the list.
  for (const pager of document.querySelectorAll(".pager")) {
    pager.hidden = shown.length <= PAGE;
    pager.querySelector(".mute").textContent = `${start + 1}–${end} de ${shown.length}`;
  }
  for (const button of document.querySelectorAll("[data-step]")) {
    button.disabled = button.dataset.step < 0 ? page === 0 : end === shown.length;
  }
  $("list").replaceChildren(
    ...shown.slice(start, end).map((product) => {
      const row = $("row").content.cloneNode(true);
      const text = { ...product, price: money(product.price), total: money(total(product)) };
      for (const cell of row.querySelectorAll("[data-field]")) cell.textContent = text[cell.dataset.field];
      // A stock under zero is red, and so is the total that comes out of it.
      for (const field of ["stock", "total"]) row.querySelector(`[data-field=${field}]`).classList.toggle("neg", product.stock < 0);
      row.querySelector("button").addEventListener("click", (event) => openMenu(product, event.currentTarget));
      return row;
    }),
  );
  // The table stays up when the filters match nothing, its header is where the filters are.
  $("table").hidden = products.length === 0;
  $("empty").hidden = shown.length > 0;
  $("empty").textContent = products.length ? "Nenhum produto com esses filtros." : "Nenhum produto cadastrado ainda.";
}

// A new filter starts again from the first page. turn(±1) is the Anterior and Próxima buttons.
function turn(step) {
  page = step ? page + step : 0;
  draw();
  if (step) scrollTo({ top: 0 }); // the next page starts at its first row, not at the buttons
}

$("table").addEventListener("input", () => turn(0));
$("clear").addEventListener("click", () => {
  for (const filter of filters) filter.value = "";
  turn(0);
});
for (const button of document.querySelectorAll("[data-step]")) {
  button.addEventListener("click", () => turn(Number(button.dataset.step)));
}
// Only does something on a small screen, where the filters are closed until asked for.
$("filters-toggle").addEventListener("click", () => {
  $("filters-toggle").setAttribute("aria-expanded", $("table").classList.toggle("filters-open"));
});

function showLabel(product) {
  $("label-name").textContent = product.name;
  tags("label-details", product);
  $("label-sku").textContent = product.sku;
  // Bars only: the SVG is stretched to fit, which would distort digits drawn inside it.
  // The side margins are the quiet zone the reader needs around the bars.
  JsBarcode("#barcode", product.sku, { format: "CODE128", width: 2, height: 40, displayValue: false, margin: 0, marginLeft: 10, marginRight: 10 });
  show("etiqueta");
  // On screen the label is drawn bigger than life, as wide as the dialog allows, so it can be read.
  // Paper gets the real size, the print rules in style.css undo this zoom.
  const dialog = $("etiqueta");
  const label = dialog.querySelector(".label");
  label.style.zoom = 1;
  label.style.zoom = (dialog.clientWidth - 2 * parseFloat(getComputedStyle(dialog).paddingLeft)) / label.offsetWidth;
}

// ---- Login

$("login-form").addEventListener("submit", (event) =>
  guard(event, "login-status", async () => {
    await api({ action: "login", password: $("password").value });
    $("password").value = "";
    signedIn = true;
    try { localStorage.setItem(KEY, "1"); } catch {}
    say("login-status", "");
    route();
    start();
  }),
);

$("logout").addEventListener("click", async () => {
  try {
    await api({ action: "logout" });
  } catch {
    // Still signed in means the request did not get there, so the cookie is still in the browser.
    if (signedIn) return toast("Não foi possível sair", "Confira a conexão e tente de novo.");
  }
  try { localStorage.removeItem(KEY); } catch {}
  location.reload(); // also drops the products this page has in memory
});

// ---- Products

$("add").addEventListener("click", () => {
  say("form-status", ""); // an error from the last try, a duplicate for example, does not come back
  show("novo");
});

// Errors show inside the drawer, next to the form. On success the drawer closes and the label opens.
$("product-form").addEventListener("submit", (event) =>
  guard(event, "form-status", async () => {
    const fields = Object.fromEntries(FIELDS.map((field) => [field, $(field).value]));
    // A price left empty is no price.
    const product = await api({ action: "product", ...fields, price: amount($("price").value), qty: amount($("qty").value) });
    products.push(product);
    render();
    event.target.reset();
    $("novo").close();
    say("form-status", "");
    showLabel(product);
    toast("Produto cadastrado", full(product), `Código ${product.sku} · Em estoque: ${product.stock}`);
  }),
);

$("print").addEventListener("click", () => window.print());

// ---- Row menu

// The ⋯ button opens the menu by itself (popovertarget in the HTML). This only says which
// product it is for and puts it under that button, or above it near the bottom of the screen.
function openMenu(product, button) {
  picked = product;
  const { top, bottom, right } = button.getBoundingClientRect();
  const { clientWidth, clientHeight } = document.documentElement;
  const below = clientHeight - bottom > 170; // room for the three options
  Object.assign($("menu").style, {
    top: below ? `${bottom + 4}px` : "auto",
    bottom: below ? "auto" : `${clientHeight - top + 4}px`,
    right: `${clientWidth - right}px`,
  });
}

const actions = { stock: showStock, label: showLabel, delete: showDelete };
$("menu").addEventListener("click", (event) => {
  const action = actions[event.target.dataset.do];
  if (!action) return;
  $("menu").hidePopover();
  action(picked);
});
// The menu is fixed on the screen, so close it when anything scrolls instead of letting it drift from its row.
addEventListener("scroll", () => $("menu").hidePopover(), true);

// ---- Delete

function showDelete(product) {
  $("del-name").textContent = product.name;
  tags("del-details", product);
  $("del-sku").textContent = `Código ${product.sku}`;
  // The dialog has no title, so the text itself says what is about to happen.
  $("del-warning").textContent = `Excluir este produto? ${product.stock > 0 ? `Ainda há ${product.stock} em estoque. ` : ""}Isso não pode ser desfeito.`;
  say("del-status", "");
  show("excluir");
}

$("del-cancel").addEventListener("click", () => $("excluir").close());

// picked is still the product whose menu opened this dialog, nothing behind a modal can change it.
$("del-form").addEventListener("submit", (event) =>
  guard(event, "del-status", async () => {
    await api({ action: "delete", sku: picked.sku });
    products = products.filter((p) => p !== picked);
    if (current === picked) setCurrent(null);
    render();
    $("excluir").close();
    toast("Produto excluído", full(picked), `Código ${picked.sku}`);
  }),
);

// ---- Stock and price update

// Stock, unit price and total of a product, written to the three places whose ids start with
// `prefix`. The stock dialog and the Baixa card both show what the product has now this way,
// and the Baixa card also shows what it will have after.
function facts(prefix, product) {
  $(`${prefix}-stock`).textContent = product.stock;
  if ($(`${prefix}-price`)) $(`${prefix}-price`).textContent = money(product.price);
  $(`${prefix}-total`).textContent = money(total(product));
  for (const part of ["stock", "total"]) $(`${prefix}-${part}`).classList.toggle("neg", product.stock < 0);
}

// The total the product will have with what is in the two fields right now.
function preview() {
  $("new-total").textContent = money(total({ price: amount($("stock-price").value), stock: Number($("stock-qty").value) }));
}

function showStock(product) {
  editing = product;
  $("stock-sku").textContent = `Código ${product.sku}`;
  $("stock-name").textContent = product.name;
  tags("stock-details", product);
  facts("now", product);
  $("stock-qty").value = Math.max(0, product.stock); // the field takes the new total, never under 0
  // The mask writes the price the way the field shows it while it is typed: 1000.5 -> "1.000,50".
  $("stock-price").value = product.price == null ? "" : maskMoney(product.price.toFixed(2).replace(".", ","), 0).text;
  preview();
  say("stock-status", "");
  show("estoque");
}

$("stock-form").addEventListener("input", preview); // typing in either field, and the − and + buttons
$("stock-cancel").addEventListener("click", () => $("estoque").close());

$("stock-form").addEventListener("submit", (event) =>
  guard(event, "stock-status", async () => {
    const qty = Number($("stock-qty").value);
    const price = amount($("stock-price").value);
    const worded = (value) => money(value) || "sem preço";
    // Each of the two is sent only when its field no longer says what the product has, so changing
    // the price never touches the stock, and the other way round. Decided here, before any answer
    // from the server brings newer numbers.
    const send = { stock: qty !== editing.stock, price: price !== editing.price };
    const changes = [];
    try {
      if (send.stock) {
        const before = editing.stock;
        // The new total, not the difference. The server works the difference out when it saves,
        // so a page that sat open with an old number still ends at what was typed.
        Object.assign(editing, await api({ action: "set", sku: editing.sku, qty })); // same object as in the list
        changes.push(`Estoque: de ${before} para ${editing.stock}`);
      }
      if (send.price) {
        const before = editing.price;
        Object.assign(editing, await api({ action: "price", sku: editing.sku, price }));
        changes.push(`Preço unitário: de ${worded(before)} para ${worded(editing.price)}`);
      }
    } finally {
      // Also when the second save fails after the first went through: the list and the numbers on
      // top of the dialog show what was saved, and the error shows under the form.
      render();
      facts("now", editing);
    }
    $("estoque").close();
    toast(changes.length ? "Produto atualizado" : "Nenhuma alteração", full(editing), ...changes);
  }),
);

// ---- Stock out

function setCurrent(product) {
  current = product;
  $("out-form").hidden = !product;
  if (!product) return;
  $("found-sku").textContent = `Código ${product.sku}`;
  $("found-name").textContent = product.name;
  tags("found-details", product);
  facts("found", product);
  $("out-qty").value = 1;
  previewOut();
  say("scan-status", "");
  $("out-form").scrollIntoView({ block: "nearest" }); // on a phone it opens below the camera
}

// What the product will have once the quantity in the field has left.
// Not named after: mask.js has a function with that name, and the two scripts share their names.
function previewOut() {
  facts("after", { price: current.price, stock: current.stock - Number($("out-qty").value) });
}
$("out-form").addEventListener("input", previewOut); // typing in the field, and the − and + buttons

// typed = came from the text field (or a USB scanner), not from the camera
async function pick(sku, typed) {
  if (!typed) {
    // The camera keeps reading: ignore other barcodes, the label just handled, and reads while one is open.
    if (current || !/^\d{6}$/.test(sku) || (sku === skip.sku && Date.now() < skip.until)) return;
  } else if (!/^\d{6}$/.test(sku)) {
    return say("scan-status", "O código tem 6 números.", true);
  }
  skip = { sku, until: Date.now() + 3000 };
  try {
    // Not in this page's list yet? It may have been registered on another device.
    if (!products.some((p) => p.sku === sku)) await load();
  } catch (err) {
    return say("scan-status", err.message, true);
  }
  const product = products.find((p) => p.sku === sku);
  if (!product) return say("scan-status", `Código ${sku} não encontrado.`, true);
  navigator.vibrate?.(60);
  setCurrent(product);
}

$("sku-form").addEventListener("submit", (event) => {
  event.preventDefault();
  pick($("sku").value.trim(), true);
  $("sku").value = "";
});

// Every − [n] + stepper on the page, stock out and stock in.
for (const { children: [minus, input, plus] } of document.querySelectorAll(".stepper")) {
  // stepUp and stepDown change the number without telling anyone, so the input event is sent by
  // hand. The stock dialog listens for it to work out the new total.
  const step = (way) => {
    input[way]();
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  minus.addEventListener("click", () => step("stepDown"));
  plus.addEventListener("click", () => step("stepUp"));
}
$("cancel").addEventListener("click", () => setCurrent(null));

// Registers the quantity on the scan screen for the current product.
async function moveOut() {
  // Kept here because current can be cleared while the request is on its way, by Cancelar or by
  // leaving the screen. The baixa is saved either way, so the list still gets the new stock.
  const product = current;
  const qty = Number($("out-qty").value);
  const updated = await api({ action: "move", sku: product.sku, qty });
  Object.assign(product, updated); // same object as in the list
  render();
  skip = { sku: updated.sku, until: Date.now() + 3000 };
  if (current === product) setCurrent(null);
  say("scan-status", ""); // clears an error left by a failed first try
  toast("Baixa registrada", full(updated), `Quantidade: ${qty} · Em estoque: ${updated.stock}`);
}

$("out-form").addEventListener("submit", (event) =>
  guard(event, "scan-status", async () => {
    const qty = Number($("out-qty").value);
    if (qty <= current.stock) return moveOut();
    // More than the stock has: the modal asks first, and its own button registers it.
    $("over-text").textContent = `Só há ${current.stock} em estoque. Registrar ${qty} mesmo assim?`;
    say("over-status", "");
    show("acima");
  }),
);

$("over-cancel").addEventListener("click", () => $("acima").close());

// The quantity is still in the field behind the modal, nothing can change it while the modal is open.
$("over-form").addEventListener("submit", (event) =>
  guard(event, "over-status", async () => {
    await moveOut();
    $("acima").close();
  }),
);

function stopCamera() {
  camera?.stop();
  camera = null;
  $("video").hidden = true;
  $("cam").classList.remove("on");
  $("camera").textContent = "Abrir câmera";
}

$("camera").addEventListener("click", async () => {
  if (camera) return stopCamera();
  try {
    $("video").hidden = false;
    // Back camera, and more pixels than the default so thin bars stay readable.
    camera = await new ZXingBrowser.BrowserMultiFormatOneDReader().decodeFromConstraints(
      { video: { facingMode: "environment", width: { ideal: 1280 }, height: { ideal: 720 } } },
      $("video"),
      (result) => result && pick(result.getText(), false),
    );
    $("cam").classList.add("on");
    $("camera").textContent = "Fechar câmera";
  } catch {
    stopCamera();
    say("scan-status", "Não foi possível abrir a câmera. Confira a permissão do navegador.", true);
  }
});

// ---- Start

addEventListener("hashchange", route);
route();
if (signedIn) start();
