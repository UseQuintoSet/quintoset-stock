// Typing masks: they format a number field while someone types in it, the Brazilian way.
//   maskInt    1000 -> 1.000
//   maskMoney  1000 -> 1.000,00
// Plain functions with no page in them, so `node dev.mjs check` runs them too. Each one gets the
// text the field has right after a key, and where the caret is in it, and gives back the text the
// field should show and where the caret goes. app.js (masked) plugs them into the fields.

const digits = (text) => text.replace(/\D/g, "");
const group = (int) => int.replace(/\B(?=(\d{3})+$)/g, "."); // "1000" -> "1.000"
const noZeros = (int) => int.replace(/^0+(?=\d)/, ""); // "007" -> "7", and "0" stays "0"
// Where the caret is once it has n digits of `text` on its left.
function after(text, n) {
  let i = 0;
  for (; i < text.length && n > 0; i++) if (/\d/.test(text[i])) n--;
  return i;
}

function maskInt(raw, caret) {
  const all = digits(raw);
  const int = noZeros(all);
  const text = group(int);
  // The caret keeps the same digits on its left, less the zeros that left the front.
  return { text, caret: after(text, Math.max(0, digits(raw.slice(0, caret)).length - (all.length - int.length))) };
}

// last is the text before the key, typed is the character the key put in (null for a delete).
// Digits typed before the comma are reais. A comma or a point sends the caret to the cents, and
// digits typed there replace the two that are shown. An empty field stays possible.
function maskMoney(raw, caret, last = "", typed = "") {
  // The typed comma or point is not kept, the text already has its comma.
  const jump = typed === "," || typed === ".";
  if (jump) {
    raw = raw.slice(0, caret - 1) + raw.slice(caret);
    caret--;
  }
  // Only the comma was deleted: put it back, so the caret just steps over it.
  // ponytail: pasting the very same digits over the whole field looks the same and is ignored too.
  if (last.includes(",") && !raw.includes(",") && digits(raw) === digits(last)) raw = last;

  const cut = raw.indexOf(",");
  const typedInt = digits(cut < 0 ? raw : raw.slice(0, cut));
  const int = noZeros(typedInt);
  const cents = `${digits(cut < 0 ? "" : raw.slice(cut + 1))}00`.slice(0, 2);
  if (!int && cents === "00") return { text: "", caret: 0 }; // nothing left of the number
  const text = `${group(int || "0")},${cents}`;
  const comma = text.indexOf(",");
  if (jump) return { text, caret: comma + 1 };
  // In the cents: after as many of them as the caret had on its left.
  if (cut >= 0 && caret > cut) return { text, caret: comma + 1 + Math.min(2, digits(raw.slice(cut, caret)).length) };
  // In the reais: the same digits on its left as before. With no reais typed the field shows a 0, and the caret goes after it.
  if (!int) return { text, caret: comma };
  return { text, caret: Math.min(comma, after(text, Math.max(0, digits(raw.slice(0, caret)).length - (typedInt.length - int.length)))) };
}
