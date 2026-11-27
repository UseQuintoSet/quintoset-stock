// The only code that talks to the Google Sheet. No dependencies.
//
//   POST /api { action: "login", password }           -> starts a session, the only call that works without one
//   POST /api { action: "logout" }                    -> ends it
//   GET  /api                                         -> [{ sku, ...FIELDS, price, stock }]
//   POST /api { action: "product", ...FIELDS, price, qty } -> creates a product, qty is its opening stock
//   POST /api { action: "move", sku, qty }            -> registers qty units leaving the stock
//   POST /api { action: "set", sku, qty }             -> makes qty the product's stock, up or down
//   POST /api { action: "price", sku, price }         -> changes a product's unit price, null takes it away
//   POST /api { action: "delete", sku }               -> removes a product, its movements stay
//
// Sheet layout (row 1 is a header row in both tabs):
//   Products:  sku | name | collection | color | size | logo | material | model | created_at | price
//   Movements: date | sku | qty        (qty is negative when stock leaves)
//
// price is what one unit costs, in reais, as a number. It is optional: null here, an empty cell there.
// It is the last column so a sheet made before prices existed keeps working as it is.
//
// Stock is never stored. It is the sum of a product's movements, so two people
// scanning at the same moment each append a row and nothing gets overwritten.
//
// The session is a cookie the page's scripts cannot read. The password is typed once and is
// never kept in the browser. Nothing about a session is stored here either: the cookie carries
// when it ends and a signature only this function can make.
import { createHash, createHmac, createSign, randomInt, timingSafeEqual } from "node:crypto";

export const config = {
  path: "/api",
  // Slows down password guessing and protects the monthly function quota.
  // One store shares one IP, so keep this above what the counter really does.
  rateLimit: { windowLimit: 60, windowSize: 60, aggregateBy: ["ip", "domain"] },
};

// Product text fields, in the order of Products columns B to H. Only name is required.
const FIELDS = ["name", "collection", "color", "size", "logo", "material", "model"];

// How long a login lasts. After it the password is asked again.
const SESSION_SECONDS = 7 * 24 * 60 * 60;

// no-store: no browser or proxy keeps a copy of the stock or of a login answer.
// nosniff: the answer is only ever read as JSON. netlify.toml sets it for the pages, not for functions.
const json = (status, body, headers) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers } });
const sha = (text) => createHash("sha256").update(text).digest();
// Compares two secrets without telling, by the time it takes, where they differ.
const same = (a, b) => timingSafeEqual(sha(a), sha(b));
// Readable in the sheet and sortable as text.
const now = () => new Date().toLocaleString("sv-SE", { timeZone: "America/Sao_Paulo" });

// "expiry.signature", the expiry in seconds since 1970. The password is part of what is signed,
// so changing APP_PASSWORD ends every session. Changing SESSION_SECRET does the same.
const session = (expires) =>
  `${expires}.${createHmac("sha256", process.env.SESSION_SECRET).update(`${expires}.${process.env.APP_PASSWORD}`).digest("base64url")}`;

// HttpOnly: scripts cannot read it. Secure: HTTPS only. SameSite=Strict: another site cannot
// make the browser send it. The JSON check at the top of the handler covers the rest.
const cookie = (value, maxAge) => ({
  "Set-Cookie": `session=${value}; Max-Age=${maxAge}; Path=/api; HttpOnly; Secure; SameSite=Strict`,
});

function authorized(req) {
  const sent = (req.headers.get("cookie") ?? "").match(/(?:^|; )session=([^;]*)/)?.[1] ?? "";
  const expires = Number(sent.split(".")[0]);
  return expires > Date.now() / 1000 && same(sent, session(expires));
}

let token; // reused while the function stays warm

async function googleToken() {
  if (token && token.expires > Date.now() + 60_000) return token.value;
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  const iat = Math.floor(Date.now() / 1000);
  const unsigned = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({
    iss: process.env.GOOGLE_CLIENT_EMAIL,
    scope: "https://www.googleapis.com/auth/spreadsheets",
    aud: "https://oauth2.googleapis.com/token",
    iat,
    exp: iat + 3600,
  })}`;
  // The key pasted from the JSON file has literal "\n" in it.
  const key = process.env.GOOGLE_PRIVATE_KEY.replace(/\\n/g, "\n");
  const signature = createSign("RSA-SHA256").update(unsigned).sign(key, "base64url");
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${unsigned}.${signature}`,
    }),
  });
  if (!res.ok) throw new Error(`Google auth ${res.status}: ${await res.text()}`);
  const { access_token, expires_in } = await res.json();
  token = { value: access_token, expires: Date.now() + expires_in * 1000 };
  return access_token;
}

async function sheets(path, body) {
  const res = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${process.env.SHEET_ID}/values${path}`,
    {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${await googleToken()}`, "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
    },
  );
  if (!res.ok) throw new Error(`Sheets ${res.status}: ${await res.text()}`);
  return res.json();
}

// RAW keeps text as text, so a product name starting with "=" never runs as a formula.
const append = (tab, row) =>
  sheets(`/${tab}!A:J:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, { values: [row] });

// ponytail: reads and sums every movement on each call. Fine up to ~50k rows.
// Past that, keep a running total per SKU in the sheet and read only that.
// `stock` has every SKU that ever moved, deleted products included.
async function read() {
  const { valueRanges } = await sheets(
    ":batchGet?ranges=Products!A2:J&ranges=Movements!B2:C&valueRenderOption=UNFORMATTED_VALUE",
  );
  const [rows = [], moves = []] = valueRanges.map((range) => range.values);
  const stock = new Map();
  for (const [sku, qty] of moves) {
    stock.set(String(sku), (stock.get(String(sku)) ?? 0) + (Number(qty) || 0));
  }
  const products = rows
    .filter(([sku]) => sku !== undefined && sku !== "") // a deleted product is a blank row
    .map(([sku, ...cells]) => ({
      sku: String(sku),
      // the API drops empty cells at the end of a row
      ...Object.fromEntries(FIELDS.map((field, i) => [field, String(cells[i] ?? "")])),
      // Column J. Anything there that is not a number, an empty cell included, is no price.
      price: typeof cells[8] === "number" && cells[8] >= 0 ? cells[8] : null,
      stock: stock.get(String(sku)) ?? 0,
    }));
  return { products, stock };
}

// The sheet row a product is on, or 0 when there is none. A row number stays good between
// requests: delete blanks a row instead of removing it, so the rows below never move up.
async function rowOf(sku) {
  const { values = [] } = await sheets("/Products!A2:A?valueRenderOption=UNFORMATTED_VALUE");
  const index = values.findIndex(([cell]) => String(cell) === sku);
  return index < 0 ? 0 : index + 2;
}

// A price as it is saved. null (or nothing) is "no price". Otherwise it has to be a number of reais,
// and it is kept to the cent. Returns undefined for anything else.
function toPrice(value = null) {
  if (value === null) return null;
  if (typeof value !== "number" || !(value >= 0 && value <= 1_000_000)) return undefined;
  return Math.round(value * 100) / 100;
}

export default async (req) => {
  try {
    const { APP_PASSWORD, SESSION_SECRET, SHEET_ID, GOOGLE_CLIENT_EMAIL, GOOGLE_PRIVATE_KEY } = process.env;
    if (!APP_PASSWORD || !SESSION_SECRET || !SHEET_ID || !GOOGLE_CLIENT_EMAIL || !GOOGLE_PRIVATE_KEY) {
      return json(500, { error: "Servidor sem configuração. Confira as variáveis de ambiente no Netlify." });
    }
    // A POST has to say it is JSON. The cookie goes along with any request from the same site, and
    // SameSite=Strict only keeps other sites out, not another subdomain of the same domain. A page
    // on another origin can send a form or a plain text body, but for a JSON one the browser asks
    // this function first (the CORS preflight), and nothing here ever answers yes.
    if (req.method === "POST" && !/^application\/json\b/i.test(req.headers.get("content-type") ?? "")) {
      return json(415, { error: "Formato não aceito." });
    }
    const body = req.method === "POST" ? ((await req.json().catch(() => null)) ?? {}) : {};
    const { action, sku, qty } = body;

    if (action === "login") {
      if (typeof body.password !== "string" || !same(body.password, APP_PASSWORD)) return json(401, { error: "Senha incorreta." });
      return json(200, {}, cookie(session(Math.floor(Date.now() / 1000) + SESSION_SECONDS), SESSION_SECONDS));
    }
    if (!authorized(req)) return json(401, { error: "Sua sessão terminou. Entre de novo." });
    // After the session check, so another site cannot log anyone out.
    // ponytail: this only takes the cookie out of this browser. A copy of it would still work
    // until it expires. To end every session right now, change SESSION_SECRET and redeploy.
    if (action === "logout") return json(200, {}, cookie("", 0));

    if (req.method === "GET") return json(200, (await read()).products);
    if (req.method !== "POST") return json(405, { error: "Método não permitido." });

    if (action === "product") {
      const values = FIELDS.map((field) => (typeof body[field] === "string" ? body[field].trim() : ""));
      if (!values[0]) return json(400, { error: "Informe o nome do produto." });
      if (values.some((value) => value.length > 80)) return json(400, { error: "Cada campo aceita até 80 letras." });
      if (!Number.isInteger(qty) || qty < 0 || qty > 100_000) return json(400, { error: "Quantidade inicial inválida." });
      const unit = toPrice(body.price);
      if (unit === undefined) return json(400, { error: "Preço inválido." });
      // 6 digits, never starting with 0: short enough for wide bars on the label,
      // and it survives someone retyping it in the sheet as a number.
      const { products, stock } = await read();
      // The same seven fields as a product that exists would be a second row for the same thing,
      // whatever the price.
      // ponytail: two people saving the same product in the same second can still both get in,
      // the sheet has no unique rule. Delete one of the two if it ever happens.
      const twin = products.find((p) => FIELDS.every((field, i) => p[field].toLowerCase() === values[i].toLowerCase()));
      if (twin) return json(409, { error: `Esse produto já existe com o código ${twin.sku}. Use Atualizar estoque para mudar a quantidade.` });
      // A code with movements is taken too, so a new product never inherits the stock of a deleted one.
      const taken = new Set([...products.map((p) => p.sku), ...stock.keys()]);
      let fresh;
      do fresh = String(randomInt(100_000, 1_000_000));
      while (taken.has(fresh));
      await append("Products", [fresh, ...values, now(), unit]); // the Sheets API leaves a null cell empty
      if (qty > 0) await append("Movements", [now(), fresh, qty]);
      return json(201, { sku: fresh, ...Object.fromEntries(FIELDS.map((field, i) => [field, values[i]])), price: unit, stock: qty });
    }

    // move: qty units leave the stock. set: the stock becomes qty, whatever it was before.
    if (action === "move" || action === "set") {
      const set = action === "set";
      if (typeof sku !== "string" || !/^\d{6}$/.test(sku)) return json(400, { error: "Código inválido." });
      if (!Number.isInteger(qty) || qty < (set ? 0 : 1) || qty > (set ? 100_000 : 10_000)) return json(400, { error: "Quantidade inválida." });
      const product = (await read()).products.find((p) => p.sku === sku);
      if (!product) return json(404, { error: `Código ${sku} não encontrado.` });
      // For set the difference is worked out here, at the moment of saving, from the stock the sheet
      // has now. A page that sat open with an old number still ends at the total that was typed.
      const change = set ? qty - product.stock : -qty;
      if (change) await append("Movements", [now(), sku, change]);
      return json(200, { ...product, stock: product.stock + change });
    }

    if (action === "price") {
      if (typeof sku !== "string" || !/^\d{6}$/.test(sku)) return json(400, { error: "Código inválido." });
      const unit = toPrice(body.price);
      if (unit === undefined) return json(400, { error: "Preço inválido." });
      const row = await rowOf(sku);
      if (!row) return json(404, { error: `Código ${sku} não encontrado.` });
      // Writes the one cell. "" empties it, a null would leave the old price where it is.
      await sheets(":batchUpdate", { valueInputOption: "RAW", data: [{ range: `Products!J${row}`, values: [[unit ?? ""]] }] });
      return json(200, { sku, price: unit });
    }

    if (action === "delete") {
      if (typeof sku !== "string" || !/^\d{6}$/.test(sku)) return json(400, { error: "Código inválido." });
      const row = await rowOf(sku);
      if (!row) return json(404, { error: `Código ${sku} não encontrado.` });
      // ponytail: blanks the row instead of removing it, so the rows below never shift and
      // two people deleting at the same moment cannot hit the wrong product. It leaves an
      // empty row in the sheet. Movements are kept as history.
      await sheets(`/Products!A${row}:J${row}:clear`, {});
      return json(200, { sku });
    }

    return json(400, { error: "Ação desconhecida." });
  } catch (err) {
    console.error(err); // shows up in the Netlify function log
    return json(500, { error: "Não foi possível acessar a planilha. Tente de novo." });
  }
};
