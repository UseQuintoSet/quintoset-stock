// Local runner, Node only. Serves public/ and runs the real function at /api.
//
//   node dev.mjs                  fake sheet in memory, password "dev"
//   node --env-file=.env dev.mjs  the real Google Sheet
//   node dev.mjs check            runs the API self-check and exits
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";

if (!process.env.SHEET_ID) {
  // Stand in for Google so the function code runs unchanged, JWT signing included.
  const tabs = { Products: [], Movements: [] };
  const realFetch = fetch;
  globalThis.fetch = async (url, init) => {
    const { host, pathname } = new URL(url);
    if (host === "oauth2.googleapis.com") return Response.json({ access_token: "dev", expires_in: 3600 });
    if (host !== "sheets.googleapis.com") return realFetch(url, init);
    if (pathname.endsWith(":batchGet")) {
      return Response.json({
        valueRanges: [
          { values: tabs.Products.map((row) => row.slice(0, 10)) },
          { values: tabs.Movements.map((row) => row.slice(1, 3)) },
        ],
      });
    }
    const cleared = pathname.match(/!A(\d+):J\d+:clear$/);
    if (cleared) {
      tabs.Products[cleared[1] - 2] = []; // a cleared row reads back empty
      return Response.json({});
    }
    if (pathname.endsWith(":batchUpdate")) {
      // one cell of column J, the price
      for (const { range, values } of JSON.parse(init.body).data) tabs.Products[range.match(/!J(\d+)$/)[1] - 2][9] = values[0][0];
      return Response.json({});
    }
    if (!init.body) return Response.json({ values: tabs.Products.map((row) => row.slice(0, 1)) }); // Products!A2:A
    tabs[pathname.match(/values\/(\w+)!/)[1]].push(JSON.parse(init.body).values[0]);
    return Response.json({});
  };
  Object.assign(process.env, {
    APP_PASSWORD: "dev",
    SESSION_SECRET: "dev",
    SHEET_ID: "fake",
    GOOGLE_CLIENT_EMAIL: "dev@example.com",
    GOOGLE_PRIVATE_KEY: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }),
  });
  console.log('Fake sheet in memory. Password is "dev".');
}

const { default: handler } = await import("./netlify/functions/api.mjs");

if (process.argv[2] === "check") {
  let cookie = ""; // the session, once the login below gives one
  const send = (body, sent = cookie) =>
    handler(
      new Request("http://localhost/api", {
        method: body ? "POST" : "GET",
        headers: { cookie: sent, ...(body && { "content-type": "application/json" }) },
        body: body && JSON.stringify(body),
      }),
    );
  const call = async (body, sent) => {
    const res = await send(body, sent);
    return [res.status, await res.json()];
  };
  // session: nothing works without one, only the password gives one, and it is a cookie scripts cannot read
  assert.equal((await call())[0], 401);
  assert.equal((await call({ action: "product", name: "Boné", qty: 1 }))[0], 401);
  const refused = await send({ action: "login", password: "wrong" });
  assert.equal(refused.status, 401);
  assert.equal(refused.headers.get("set-cookie"), null);
  assert.equal((await send({ action: "login" })).status, 401);
  const login = await send({ action: "login", password: "dev" });
  assert.equal(login.status, 200);
  assert.match(login.headers.get("set-cookie"), /^session=\d+\.[\w-]{43}; Max-Age=604800; Path=\/api; HttpOnly; Secure; SameSite=Strict$/);
  cookie = login.headers.get("set-cookie").split(";")[0];
  assert.deepEqual(await call(), [200, []]);
  // a later expiry with the old signature is refused, and so is the password sent the old way
  const [expires, signature] = cookie.slice("session=".length).split(".");
  assert.equal((await call(null, `session=${Number(expires) + 1}.${signature}`))[0], 401);
  assert.equal((await handler(new Request("http://localhost/api", { headers: { authorization: "Bearer dev" } }))).status, 401);
  // it lasts 7 days
  const realNow = Date.now;
  const daysAhead = (days) => (Date.now = () => realNow() + days * 86_400_000);
  daysAhead(6.9);
  assert.equal((await call())[0], 200);
  daysAhead(7.1);
  assert.equal((await call())[0], 401);
  Date.now = realNow;
  // A POST that is not typed as JSON is refused, with or without a session. That is the only kind
  // a page on another origin can send with the cookie. A string body goes out as text/plain here.
  const plain = (body, sent) => handler(new Request("http://localhost/api", { method: "POST", headers: { cookie: sent }, body: JSON.stringify(body) }));
  assert.equal((await plain({ action: "product", name: "Forjado", qty: 1 }, cookie)).status, 415);
  assert.equal((await plain({ action: "login", password: "dev" }, "")).status, 415);
  assert.deepEqual(await call(), [200, []]);
  // answers are never kept by a browser or a proxy, and are only read as JSON
  assert.equal(login.headers.get("cache-control"), "no-store");
  assert.equal(login.headers.get("x-content-type-options"), "nosniff");
  // a new password ends it
  process.env.APP_PASSWORD = "other";
  assert.equal((await call())[0], 401);
  process.env.APP_PASSWORD = "dev";
  assert.equal((await call())[0], 200);

  const [status, boné] = await call({ action: "product", name: "  Boné ", color: "Preto", size: "Único", model: 7, qty: 5 });
  assert.equal(status, 201);
  assert.match(boné.sku, /^[1-9]\d{5}$/);
  const saved = { sku: boné.sku, name: "Boné", collection: "", color: "Preto", size: "Único", logo: "", material: "", model: "", price: null, stock: 5 };
  assert.deepEqual(boné, saved);
  assert.deepEqual((await call())[1], [saved]);
  // the same fields again are refused, whatever the letter case, and one different field is a new product
  const [twinStatus, twin] = await call({ action: "product", name: "boné", color: "PRETO", size: "Único", qty: 3 });
  assert.equal(twinStatus, 409);
  assert.match(twin.error, new RegExp(boné.sku));
  assert.deepEqual((await call())[1], [saved]);
  assert.equal((await call({ action: "product", name: "Longo", color: "x".repeat(81), qty: 0 }))[0], 400);
  assert.equal((await call({ action: "move", sku: boné.sku, qty: 2 }))[1].stock, 3);
  assert.equal((await call())[1][0].stock, 3);
  // set: the stock becomes the number sent, up or down, and it is what the next read returns
  assert.equal((await call({ action: "set", sku: boné.sku, qty: 7 }))[1].stock, 7);
  assert.equal((await call())[1][0].stock, 7);
  assert.equal((await call({ action: "set", sku: boné.sku, qty: 2 }))[1].stock, 2);
  assert.equal((await call())[1][0].stock, 2);
  assert.equal((await call({ action: "set", sku: boné.sku, qty: 2 }))[1].stock, 2);
  assert.equal((await call({ action: "set", sku: boné.sku, qty: 0 }))[1].stock, 0);
  assert.equal((await call())[1][0].stock, 0);
  assert.equal((await call({ action: "set", sku: boné.sku, qty: -1 }))[0], 400);
  assert.equal((await call({ action: "set", sku: boné.sku, qty: 1.5 }))[0], 400);
  assert.equal((await call({ action: "set", sku: "000000", qty: 1 }))[0], 404);
  // a stock that went under zero comes back up to the total sent
  await call({ action: "move", sku: boné.sku, qty: 3 });
  assert.equal((await call({ action: "set", sku: boné.sku, qty: 5 }))[1].stock, 5);
  assert.equal((await call())[1][0].stock, 5);
  assert.equal((await call({ action: "move", sku: "000000", qty: 1 }))[0], 404);
  assert.equal((await call({ action: "move", sku: boné.sku, qty: 0 }))[0], 400);
  assert.equal((await call({ action: "move", sku: boné.sku, qty: "2" }))[0], 400);
  assert.equal((await call({ action: "product", name: " ", qty: 0 }))[0], 400);
  assert.equal((await call({ action: "product", name: "Sem estoque", qty: 0 }))[1].stock, 0);
  assert.equal((await call())[1].length, 2);
  assert.equal((await call({ action: "delete", sku: "000000" }))[0], 404);
  assert.equal((await call({ action: "delete", sku: boné.sku }))[0], 200);
  assert.deepEqual((await call())[1].map((p) => p.name), ["Sem estoque"]);
  assert.equal((await call({ action: "move", sku: boné.sku, qty: 1 }))[0], 404);
  // the row is blank now, a new product still lands after it and is found.
  // It has the fields of the deleted one, which no longer counts as a duplicate.
  assert.equal((await call({ action: "product", name: "Boné", color: "Preto", size: "Único", qty: 1 }))[0], 201);
  assert.equal((await call())[1].length, 2);
  // price: optional, a number of reais kept to the cent, and it is what the next read returns
  assert.equal((await call({ action: "product", name: "Copo", price: 49.9, qty: 3 }))[1].price, 49.9);
  assert.equal((await call({ action: "product", name: "Kit", price: 10.006, qty: 0 }))[1].price, 10.01);
  assert.equal((await call({ action: "product", name: "Chaveiro", price: 0, qty: 0 }))[1].price, 0);
  for (const price of ["49.9", -1, 1_000_001]) assert.equal((await call({ action: "product", name: "Garrafa", price, qty: 0 }))[0], 400);
  const priced = Object.fromEntries((await call())[1].map((p) => [p.name, p.price]));
  assert.deepEqual(priced, { Boné: null, "Sem estoque": null, Copo: 49.9, Kit: 10.01, Chaveiro: 0 });
  // the price is not part of what makes a product, and the other actions carry it along
  const copo = (await call())[1].find((p) => p.name === "Copo");
  assert.equal((await call({ action: "product", name: "Copo", price: 5, qty: 0 }))[0], 409);
  assert.deepEqual((await call({ action: "move", sku: copo.sku, qty: 1 }))[1], { ...copo, stock: 2 });
  // price change: a new number, kept to the cent, or null to take the price away. Only that product changes.
  const priceOf = async (name) => (await call())[1].find((p) => p.name === name).price;
  assert.deepEqual((await call({ action: "price", sku: copo.sku, price: 1000.555 }))[1], { sku: copo.sku, price: 1000.56 });
  assert.equal(await priceOf("Copo"), 1000.56);
  assert.equal(await priceOf("Kit"), 10.01);
  assert.equal((await call({ action: "price", sku: copo.sku, price: null }))[1].price, null);
  assert.equal(await priceOf("Copo"), null);
  assert.equal((await call({ action: "price", sku: copo.sku, price: "5" }))[0], 400);
  assert.equal((await call({ action: "price", sku: "000000", price: 5 }))[0], 404);
  assert.equal((await call({ action: "price", sku: boné.sku, price: 5 }))[0], 404); // deleted above
  // logout empties the cookie, and it needs the session, so another site cannot log anyone out
  assert.equal((await send({ action: "logout" }, "")).status, 401);
  assert.match((await send({ action: "logout" })).headers.get("set-cookie"), /^session=; Max-Age=0; /);

  // app.js and mask.js are plain scripts on one page, so they share their top-level names. A
  // function named like one the other has takes its place without any error.
  const names = (file) => [...readFileSync(new URL(`./public/${file}`, import.meta.url), "utf8").matchAll(/^(?:async )?(?:function|const|let) (\w+)/gm)].map((m) => m[1]);
  assert.deepEqual(names("mask.js").filter((name) => names("app.js").includes(name)), []);

  // The typing masks of public/mask.js, a browser script, run here as they are.
  const { maskInt, maskMoney } = new Function(`${readFileSync(new URL("./public/mask.js", import.meta.url), "utf8")}; return { maskInt, maskMoney };`)();
  // Presses each key at the caret, the way a field does. "<" is backspace, "|" in the start text is the caret.
  const type = (mask, keys, start = "") => {
    let text = start.replace("|", "");
    let caret = start.includes("|") ? start.indexOf("|") : text.length;
    for (const key of keys) {
      const back = key === "<";
      const raw = back ? text.slice(0, Math.max(0, caret - 1)) + text.slice(caret) : text.slice(0, caret) + key + text.slice(caret);
      ({ text, caret } = mask(raw, back ? Math.max(0, caret - 1) : caret + 1, text, back ? null : key));
    }
    return `${text.slice(0, caret)}|${text.slice(caret)}`;
  };
  assert.equal(type(maskMoney, "1"), "1|,00");
  assert.equal(type(maskMoney, "1000"), "1.000|,00");
  assert.equal(type(maskMoney, "1000,5"), "1.000,5|0");
  assert.equal(type(maskMoney, "1000.59"), "1.000,59|"); // a point goes to the cents too
  assert.equal(type(maskMoney, "1000,597"), "1.000,59|"); // there are only two cents
  assert.equal(type(maskMoney, "<", "1.000,59|"), "1.000,5|0");
  assert.equal(type(maskMoney, "<<", "1.000,59|"), "1.000,|00");
  assert.equal(type(maskMoney, "<<<", "1.000,59|"), "1.000|,00"); // the comma is not deleted, the caret steps over it
  assert.equal(type(maskMoney, "<<<<", "1.000,59|"), "100|,00");
  assert.equal(type(maskMoney, "2", "1|.000,00"), "12|.000,00");
  assert.equal(type(maskMoney, "<", "1.|000,00"), "1|.000,00"); // nor is a point
  assert.equal(type(maskMoney, "05"), "5|,00");
  assert.equal(type(maskMoney, "0,5"), "0,5|0");
  assert.equal(type(maskMoney, "<7", "0|,50"), "7|,50");
  assert.equal(type(maskMoney, "5<"), "|"); // empty again, the price is optional
  assert.equal(type(maskMoney, ","), "|");
  assert.equal(maskMoney("1234,5", 0).text, "1.234,50"); // pasted, or filled in by the price dialog
  assert.equal(type(maskInt, "1000", "0"), "1.000|"); // the form starts at 0
  assert.equal(type(maskInt, "1234567"), "1.234.567|");
  assert.equal(type(maskInt, "9", "1|.000"), "19|.000");
  assert.equal(type(maskInt, "<<<<", "1.000|"), "|");
  assert.equal(type(maskInt, "a"), "|");
  console.log("ok");
  process.exit(0);
}

const port = Number(process.env.PORT) || 8888; // PORT=8889 node dev.mjs, when 8888 is taken
const root = fileURLToPath(new URL("./public", import.meta.url));
const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon" };
// Same policy Netlify will send, so anything it blocks shows up here first.
const csp = readFileSync(new URL("./netlify.toml", import.meta.url), "utf8").match(/Content-Security-Policy = "(.*)"/)[1];

createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname === "/api") {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const out = await handler(
      new Request(url, {
        method: req.method,
        headers: { cookie: req.headers.cookie ?? "", "content-type": req.headers["content-type"] ?? "" },
        body: chunks.length ? Buffer.concat(chunks) : undefined,
      }),
    );
    const headers = Object.fromEntries(out.headers);
    // This server is plain http, and not every browser keeps a Secure cookie from http://localhost.
    if (headers["set-cookie"]) headers["set-cookie"] = headers["set-cookie"].replace("; Secure", "");
    res.writeHead(out.status, headers);
    return res.end(await out.text());
  }
  const file = join(root, url.pathname === "/" ? "index.html" : url.pathname);
  try {
    if (!file.startsWith(root)) throw new Error("outside public/");
    const data = await readFile(file);
    res.writeHead(200, { "Content-Type": types[extname(file)] ?? "application/octet-stream", "Content-Security-Policy": csp });
    res.end(data);
  } catch {
    res.writeHead(404).end("Not found");
  }
}).listen(port, "127.0.0.1", () => console.log(`http://localhost:${port}`));
