# 5Set Stock

Stock control for the 5Set store. Register a product, print its bar code label, and scan the label with the phone to register units leaving the stock.

Plain HTML, CSS and JS with no build step. One Netlify Function saves everything to a Google Sheet.

```
public/                   the site Netlify serves
  index.html  app.js  mask.js  style.css
netlify/functions/api.mjs the only code that talks to the sheet
netlify.toml              publish folder and security headers
dev.mjs                   local runner and API self-check
```

## Run it locally

Needs only Node 20 or newer.

```bash
node dev.mjs
```

Open http://localhost:8888 and log in with the password `dev`. This mode uses a fake sheet in memory, so nothing is saved and no Google setup is needed. If port 8888 is taken, run `PORT=8889 node dev.mjs`.

```bash
node dev.mjs check
```

Runs the self-check: the API against the fake sheet, and the typing masks of `public/mask.js`.

To run against the real sheet, put the five variables from the table below in a `.env` file (it is git ignored) and run `node --env-file=.env dev.mjs`.

The camera only works over HTTPS, so test scanning on the phone with the Netlify URL, not with the laptop's local address.

## Set up the Google Sheet

1. Create a spreadsheet with two tabs named exactly `Products` and `Movements`.
2. Type the header row in each tab.

   | Tab | Header row, one word per column starting at A1 |
   |---|---|
   | `Products` | sku, name, collection, color, size, logo, material, model, created_at, price |
   | `Movements` | date, sku, qty |

   The column order matters, the header text does not. You can write the headers in Portuguese.

3. In [Google Cloud Console](https://console.cloud.google.com/) create a project, enable the **Google Sheets API**, and create a **service account**. No billing account is needed.
4. In the service account, open **Keys**, add a new JSON key, and keep the downloaded file safe. Do not commit it.
5. Share the spreadsheet with the service account email (the `client_email` in the JSON file) as **Editor**.

`price` is what one unit costs, in reais. It is optional and it is typed when the product is registered. The product list shows it and the total, which is the stock times the price. To change one, use Atualizar estoque in the product's ⋯ menu. The same dialog changes the stock and the price, and shows the total the product will have. Save the price empty to take it away. A price typed by hand in the sheet works too, as long as the cell is a number and not text. A product with an empty price shows no price and no total.

Stock is not stored anywhere. It is the sum of the `qty` column for each SKU in `Movements`. To change how many units a product has, up or down, use Atualizar estoque in the product's ⋯ menu in the product list. You type the new total and the app adds one row to `Movements` with the difference. Excluir in the same menu blanks the product's row in `Products` and keeps its rows in `Movements` as history. To fix a mistake by hand, add a row there: a positive number puts stock in, a negative number takes it out.

## Deploy to Netlify

Connect the repository to a new Netlify project. Leave the build command empty. The publish folder comes from `netlify.toml`.

Add these environment variables in the project settings:

| Variable | Value |
|---|---|
| `APP_PASSWORD` | The shared password for the store. Use a long one, four or more random words. |
| `SESSION_SECRET` | Signs the login cookie. Nobody types it. Make one with `openssl rand -base64 32`. |
| `SHEET_ID` | The long id in the spreadsheet URL, between `/d/` and `/edit`. |
| `GOOGLE_CLIENT_EMAIL` | `client_email` from the JSON key file. |
| `GOOGLE_PRIVATE_KEY` | `private_key` from the JSON key file, pasted as is, with the `\n` in it. |

Redeploy after changing a variable.

## Login

The password is typed once and is not kept in the browser. The function answers with a session cookie that the page's scripts cannot read, and the browser sends it back on every call. A login lasts 7 days, then the password is asked again. Sair in the top bar ends it before that.

Changing `APP_PASSWORD` logs everyone out. Changing `SESSION_SECRET` does the same and keeps the password, which is the way to end every session at once, for example when a phone is lost.

## Things you may want to tune

- **Label size.** It is 60 x 40 mm. On screen the label is drawn enlarged, the print has the real size. Change `--label-w` and `--label-h` at the top of `public/style.css` and the `@page` rule at the bottom of the same file. Set the same paper size in the print dialog. The text and the bar code scale with the label, so nothing else needs to change.
- **Login length.** 7 days, `SESSION_SECONDS` at the top of `netlify/functions/api.mjs`.
- **Rate limit.** The function accepts 60 requests per minute per IP, set in `config` at the top of `netlify/functions/api.mjs`. The whole store shares one IP.
- **Function quota.** The legacy free plan includes 125k function calls per month. Each page load, product saved and scan is one call.
