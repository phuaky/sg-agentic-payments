// Browser playground. It uses the same modules as the CLI and the MCP server.
// Build: bun scripts/build-playground.ts

import { renderInvoiceHtml } from "../src/invoice-core.ts";
import { buildPayNowPayload, decodePayNowPayload, encodeQrMatrix, qrMatrixToSvg, type EmvField } from "../src/paynow-qr.ts";
import { RULES, validatePintSg, type ValidationReport } from "../src/pint-sg-validate.ts";
import { buildInvoiceXml, registerFromInvoiceInput, type InvoiceInput } from "../src/pint-sg-xml.ts";
import { parseBankCsv, reconcile, type BankCredit } from "../src/reconcile-core.ts";
import { SAMPLE_INVOICE } from "../src/samples.ts";

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
const input = (id: string) => $<HTMLInputElement>(id);
/** Create an element. Text always goes in as text, never as HTML. */
function h(tag: string, attrs: Record<string, string> = {}, ...kids: Array<Node | string>): HTMLElement {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  e.append(...kids);
  return e;
}
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const sgd = (n: number) => n.toLocaleString("en-SG", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

let toastTimer = 0;
function toast(text: string) {
  const t = $("toast");
  t.textContent = text;
  t.classList.add("on");
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => t.classList.remove("on"), 1600);
}
async function copy(text: string, what: string) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const t = h("textarea") as HTMLTextAreaElement;
    t.value = text;
    document.body.append(t);
    t.select();
    document.execCommand("copy");
    t.remove();
  }
  toast(`${what} copied`);
}
function save(name: string, body: Blob) {
  const url = URL.createObjectURL(body);
  h("a", { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
const fileName = (s: string) => s.replace(/[^\w-]+/g, "-").replace(/^-|-$/g, "") || "file";
function showError(id: string, text: string | null) {
  const e = $(id);
  e.hidden = !text;
  e.textContent = text ?? "";
}

// ---------- PayNow QR ----------

/** The three facts that matter: who gets the money, how much, and for which invoice. */
const KIND: Record<string, string> = { "26": "who", "54": "much", "62": "which" };
let qr: { payload: string; matrix: boolean[][]; svg: string; name: string } | null = null;

function drawPayNow() {
  const raw = input("pn-amount").value.trim().replace(/,/g, "");
  const figure = $("pn-figure");
  try {
    if (raw && !/^\d+(\.\d{1,2})?$/.test(raw)) throw new Error(`"${raw}" is not an amount. Write it as 2400 or 2400.18.`);
    const ref = input("pn-ref").value.trim();
    const payload = buildPayNowPayload({
      uen: input("pn-uen").value,
      merchantName: input("pn-name").value,
      amount: raw ? Number(raw) : undefined,
      ref: ref || undefined,
      editable: input("pn-edit").checked || undefined,
    });
    const matrix = encodeQrMatrix(payload);
    const svg = qrMatrixToSvg(matrix, { quietZone: 4, sizePx: 344 });
    qr = { payload, matrix, svg, name: `paynow-${fileName(ref || "qr")}` };
    $("pn-qr").innerHTML = svg;
    figure.classList.remove("stale");
    $("pn-caption").textContent = raw ? `SGD ${sgd(Number(raw))}` : "Open amount";
    showError("pn-error", null);
    drawFields(payload);
  } catch (e) {
    qr = null;
    figure.classList.add("stale");
    $("pn-caption").textContent = "No code";
    showError("pn-error", message(e));
  }
  for (const id of ["pn-png", "pn-svg", "pn-copy"]) $<HTMLButtonElement>(id).disabled = !qr;
}

function drawFields(payload: string) {
  const { fields } = decodePayNowPayload(payload);
  const strip: Node[] = [];
  const rows: Node[] = [];
  let at = 0;
  for (const f of fields) {
    const size = 4 + Number(payload.slice(at + 2, at + 4));
    const kind: Record<string, string> = KIND[f.id] ? { "data-kind": KIND[f.id] } : {};
    const seg = h("span", { ...kind, title: f.name }, payload.slice(at, at + size));
    at += size;
    strip.push(seg);
    const hover = (row: HTMLElement) => {
      row.addEventListener("mouseenter", () => seg.classList.add("on"));
      row.addEventListener("mouseleave", () => seg.classList.remove("on"));
    };
    const row = (x: EmvField) => {
      const tr = h("tr", kind, h("td", {}, x.id), h("td", {}, x.name), h("td", {}, x.value, ...(x.meaning ? [" ", h("em", {}, x.meaning)] : [])));
      hover(tr);
      rows.push(tr);
    };
    if (f.children?.length) f.children.forEach(row);
    else row(f);
  }
  $("pn-payload").replaceChildren(...strip);
  $("pn-fields").replaceChildren(...rows);
}

function savePng() {
  if (!qr) return;
  const { matrix, name } = qr;
  const scale = 12;
  const quiet = 4;
  const size = (matrix.length + quiet * 2) * scale;
  const canvas = h("canvas", { width: String(size), height: String(size) }) as HTMLCanvasElement;
  const g = canvas.getContext("2d")!;
  g.fillStyle = "#fff";
  g.fillRect(0, 0, size, size);
  g.fillStyle = "#000";
  matrix.forEach((r, y) => r.forEach((on, x) => on && g.fillRect((x + quiet) * scale, (y + quiet) * scale, scale, scale)));
  canvas.toBlob(b => b && save(`${name}.png`, b));
}

$("pn-form").addEventListener("submit", e => e.preventDefault());
$("pn-form").addEventListener("input", drawPayNow);
$("pn-png").addEventListener("click", savePng);
$("pn-svg").addEventListener("click", () => qr && save(`${qr.name}.svg`, new Blob([qr.svg], { type: "image/svg+xml" })));
$("pn-copy").addEventListener("click", () => qr && copy(qr.payload, "Payload"));

// ---------- InvoiceNow ----------

const xmlBox = $<HTMLTextAreaElement>("iv-xml");
const LINE_HEIGHT = 19;
let generated = "";
let a4Url = "";

const BREAKS: Array<[string, (x: string) => string]> = [
  ["8% GST", x => x.replaceAll("<cbc:Percent>9</cbc:Percent>", "<cbc:Percent>8</cbc:Percent>")],
  ["One cent off", x => x.replace(/(<cbc:PayableAmount[^>]*>)([\d.]+)/, (_, t, n) => t + (Number(n) + 0.01).toFixed(2))],
  ["GST code ES", x => x.replaceAll("<cbc:ID>SR</cbc:ID>", "<cbc:ID>ES</cbc:ID>")],
  ["VAT, not GST", x => x.replaceAll("<cbc:ID>GST</cbc:ID>", "<cbc:ID>VAT</cbc:ID>")],
  ["UEN without SGUEN", x => x.replaceAll(">SGUEN", ">")],
  ["No UUID", x => x.replace(/\s*<cbc:UUID>.*?<\/cbc:UUID>/, "")],
  ["Unit PCS", x => x.replace(/unitCode="[^"]*"/, 'unitCode="PCS"')],
];

function fillInvoice() {
  const i = SAMPLE_INVOICE;
  const set: Record<string, string | undefined> = {
    sname: i.seller.name, suen: i.seller.uen, sgst: i.seller.gst_number, bname: i.buyer.name, buen: i.buyer.uen,
    po: i.purchase_order, no: i.invoice_number, date: i.issue_date, due: i.due_date,
  };
  for (const [k, v] of Object.entries(set)) input(`iv-${k}`).value = v ?? "";
  const head = h("div", { class: "cap" }, "Items: quantity, unit price, GST category");
  const rows = i.lines.map((l, n) => {
    const field = (k: string, v: string, label: string, cls = "num") => {
      const e = h("input", { "data-k": k, "aria-label": `Line ${n + 1} ${label}`, class: cls }) as HTMLInputElement;
      e.value = v;
      return e;
    };
    const gst = h("select", { "data-k": "gst", "aria-label": `Line ${n + 1} GST category` }, ...["SR", "ZR", "ES33", "ESN33", "OS"].map(c => h("option", {}, c)));
    return h("div", { class: "row", "data-unit": l.unit ?? "EA" }, field("desc", l.description, "item", ""), field("qty", String(l.quantity), "quantity"), field("price", String(l.unit_price), "unit price"), gst);
  });
  $("iv-lines").replaceChildren(head, ...rows);
}

function readInvoice(): InvoiceInput {
  const v = (k: string) => input(`iv-${k}`).value.trim();
  const gst = v("sgst");
  for (const s of document.querySelectorAll<HTMLSelectElement>("#iv-lines select")) s.disabled = !gst;
  const lines = [...document.querySelectorAll<HTMLElement>("#iv-lines .row[data-unit]")].map(r => {
    const get = (k: string) => r.querySelector<HTMLInputElement>(`[data-k=${k}]`)!.value.trim();
    return { description: get("desc"), quantity: get("qty"), unit: r.dataset.unit, unit_price: get("price"), gst_category: gst ? get("gst") : "NG" };
  });
  return {
    ...SAMPLE_INVOICE,
    invoice_number: v("no"),
    issue_date: v("date"),
    due_date: v("due") || undefined,
    purchase_order: v("po") || undefined,
    seller: { ...SAMPLE_INVOICE.seller, name: v("sname"), uen: v("suen"), gst_number: gst || undefined },
    buyer: { ...SAMPLE_INVOICE.buyer, name: v("bname"), uen: v("buen") },
    payment: { ...SAMPLE_INVOICE.payment, paynow_uen: v("suen"), account_name: v("sname").toUpperCase() },
    lines,
  };
}

function pressed(label: string | null) {
  for (const b of $("iv-break").querySelectorAll("button")) b.setAttribute("aria-pressed", String(b.textContent === label));
}

function buildFromFields() {
  const a4 = $<HTMLAnchorElement>("iv-a4");
  try {
    const inv = readInvoice();
    generated = buildInvoiceXml(inv);
    xmlBox.value = generated;
    xmlBox.scrollTop = 0;
    $("iv-origin").textContent = "Made from the fields";
    pressed(null);
    showError("iv-error", null);
    let html = "";
    if (inv.due_date) {
      const reg = registerFromInvoiceInput(inv);
      html = renderInvoiceHtml(reg.cfg, reg.inv, false);
    }
    if (a4Url) URL.revokeObjectURL(a4Url);
    a4Url = html ? URL.createObjectURL(new Blob([html], { type: "text/html" })) : "";
  } catch (e) {
    showError("iv-error", message(e));
    a4Url = "";
  }
  if (a4Url) { a4.href = a4Url; a4.removeAttribute("aria-disabled"); }
  else { a4.removeAttribute("href"); a4.setAttribute("aria-disabled", "true"); }
  check();
}

function check() {
  const r = validatePintSg(xmlBox.value);
  drawGutter(r);
  const state = !r.valid ? "fail" : r.warnings ? "warn" : "pass";
  $("iv-verdict").dataset.state = state;
  const n = (k: number, w: string) => `${k} ${w}${k === 1 ? "" : "s"}`;
  $("iv-state").textContent = r.valid ? "Pass" : n(r.errors, "error");
  const doc = r.documentType === "CreditNote" ? "Credit note" : "Invoice";
  $("iv-summary").textContent = r.valid
    ? `${doc} ${r.invoiceNumber ?? ""} meets the PINT-SG 1.4.1 rules${r.warnings ? `, with ${n(r.warnings, "warning")}` : ""}.`
    : "An Access Point can reject this file. Select an error to see its line.";
  $("iv-totals").replaceChildren(
    ...(r.totals
      ? ([["Without GST", r.totals.withoutGst], ["GST", r.totals.gst], ["Payable", r.totals.payable]] as const).flatMap(([k, v]) => [h("div", {}, h("dt", {}, k), h("dd", {}, v || "missing"))])
      : []),
  );
  $("iv-list").replaceChildren(...(r.diagnostics.length ? r.diagnostics.map(finding) : r.valid ? PASSED.map(([k, v]) => h("li", { class: "ok" }, h("span", {}, k), h("b", {}, v))) : []));
  $("iv-note").textContent = `${Object.keys(RULES).length} checks. Rule IDs come from the official Peppol rule book; IDs that start with SGPAY are extra checks by this tool.`;
}

const PASSED: Array<[string, string]> = [
  ["UBL 2.1 structure and element order", "OK"],
  ["PINT-SG identifiers", "OK"],
  ["Seller and buyer Peppol IDs (0195 UEN)", "OK"],
  ["GST categories, rates, and number", "OK"],
  ["Totals, exact to the cent", "OK"],
  ["Units, currency, dates, payment codes", "OK"],
];

function finding(d: ValidationReport["diagnostics"][number]): HTMLElement {
  const b = h(
    "button", { type: "button" },
    h("span", { class: "id" }, h("span", {}, d.rule), h("span", {}, `Line ${d.line}`)),
    h("span", { class: "msg" }, d.message),
    ...(d.found !== undefined ? [h("span", { class: "got" }, `Found ${d.found || "nothing"}${d.expected !== undefined ? `, expected ${d.expected}` : ""}`)] : []),
    h("span", {}, d.fix),
  );
  b.addEventListener("click", () => goTo(d.line));
  return h("li", { class: `sev-${d.severity}` }, b);
}

function drawGutter(r: ValidationReport) {
  const count = xmlBox.value.split("\n").length;
  const marks = new Map<number, string>();
  for (const d of r.diagnostics) if (marks.get(d.line) !== "error") marks.set(d.line, d.severity);
  const nodes: Array<Node | string> = [];
  for (let i = 1; i <= count; i++) {
    const m = marks.get(i);
    nodes.push(m ? h("b", m === "warning" ? { class: "w" } : {}, String(i)) : String(i), "\n");
  }
  $("iv-gutter").replaceChildren(...nodes);
  $("iv-gutter").scrollTop = xmlBox.scrollTop;
}

function goTo(line: number) {
  const lines = xmlBox.value.split("\n");
  const start = lines.slice(0, line - 1).reduce((n, l) => n + l.length + 1, 0);
  xmlBox.focus({ preventScroll: true });
  xmlBox.setSelectionRange(start, start + (lines[line - 1]?.length ?? 0));
  xmlBox.scrollTop = Math.max(0, (line - 1) * LINE_HEIGHT - xmlBox.clientHeight / 2);
  xmlBox.scrollLeft = 0;
  xmlBox.scrollIntoView({ block: "nearest" });
}

$("iv-break").append(
  ...BREAKS.map(([label, fn]) => {
    const b = h("button", { type: "button", "aria-pressed": "false" }, label);
    b.addEventListener("click", () => {
      const undo = b.getAttribute("aria-pressed") === "true";
      xmlBox.value = undo ? generated : fn(generated);
      pressed(undo ? null : label);
      $("iv-origin").textContent = undo ? "Made from the fields" : "Broken on purpose";
      check();
      const line = validatePintSg(xmlBox.value).diagnostics[0]?.line;
      if (line) xmlBox.scrollTop = Math.max(0, (line - 1) * LINE_HEIGHT - xmlBox.clientHeight / 2);
    });
    return b;
  }),
);
let checkTimer = 0;
xmlBox.addEventListener("input", () => {
  pressed(null);
  $("iv-origin").textContent = "Edited by hand";
  clearTimeout(checkTimer);
  checkTimer = window.setTimeout(check, 120);
});
xmlBox.addEventListener("scroll", () => { $("iv-gutter").scrollTop = xmlBox.scrollTop; });
$("iv-form").addEventListener("submit", e => e.preventDefault());
$("iv-form").addEventListener("input", buildFromFields);
$("iv-copy").addEventListener("click", () => copy(xmlBox.value, "XML"));
$("iv-save").addEventListener("click", () => save(`${fileName(input("iv-no").value)}-pint-sg.xml`, new Blob([xmlBox.value], { type: "application/xml" })));

// ---------- Bank match ----------

const SAMPLE_CSV = `Account details for:,Example Automation Pte. Ltd.
Account number:,000-000000-001

Transaction date,Value date,Description,Withdrawals (SGD),Deposits (SGD)
15/12/2026,15/12/2026,PAYNOW EXAMPLE BUYER INV-2026-0042,,"2,400.18"
15/12/2026,15/12/2026,GIRO OFFICE RENT DEC,"3,200.00",
16/12/2026,16/12/2026,FAST EXAMPLE MARINE PTE LTD,,"1,308.00"
17/12/2026,17/12/2026,FAST EXAMPLE FOODS INV-2026-0044,,500.00
18/12/2026,18/12/2026,GIRO EXAMPLE TRADING INV-2026-0045 AND 0046 / INV-2026-0046,,"1,962.00"
19/12/2026,19/12/2026,TRANSFER REF 88213,,763.00
31/12/2026,31/12/2026,INTEREST CREDIT,,0.42
`;
const SAMPLE_OPEN: Array<[string, string, string]> = [
  ["INV-2026-0042", "Example Buyer", "2400.18"],
  ["INV-2026-0043", "Example Marine", "1308.00"],
  ["INV-2026-0044", "Example Foods", "545.00"],
  ["INV-2026-0045", "Example Trading", "1090.00"],
  ["INV-2026-0046", "Example Trading", "872.00"],
  ["INV-2026-0047", "Example Precision", "763.00"],
];

function fillBank() {
  $<HTMLTextAreaElement>("bk-csv").value = SAMPLE_CSV;
  $("bk-open").replaceChildren(
    ...SAMPLE_OPEN.map(([no, payer, due]) => {
      const cell = (v: string, label: string, cls = "num") => {
        const e = h("input", { "aria-label": `${no} ${label}`, class: cls, spellcheck: "false" }) as HTMLInputElement;
        e.value = v;
        return h("td", {}, e);
      };
      return h("tr", {}, cell(no, "invoice number"), cell(payer, "payer", ""), cell(due, "amount due"));
    }),
  );
}

function entry(c: BankCredit, inv: Array<[string, string]>, why: string): HTMLElement {
  return h(
    "div", { class: "entry" },
    h("time", {}, c.date), h("div", { class: "txt" }, c.text, ...(why ? [h("small", {}, why)] : [])), h("div", { class: "amt" }, sgd(c.amount)),
    h("div", { class: "inv" }, ...inv.map(([no]) => h("span", {}, no))),
  );
}

function matchBank() {
  const out = $("bk-result");
  try {
    const items = [...document.querySelectorAll("#bk-open tr")].flatMap(tr => {
      const [no, payer, due] = [...tr.querySelectorAll("input")].map(e => e.value.trim());
      const amount = due.replace(/,/g, "");
      if (!no) return [];
      if (!/^\d+(\.\d{1,2})?$/.test(amount)) throw new Error(`${no}: "${due}" is not an amount`);
      return [{ number: no, outstanding: Number(amount), names: payer ? [payer] : [] }];
    });
    const dup = items.find((x, i) => items.findIndex(y => y.number === x.number) !== i);
    if (dup) throw new Error(`${dup.number} is listed twice`);
    const { credits, warnings } = parseBankCsv($<HTMLTextAreaElement>("bk-csv").value, "CSV");
    const r = reconcile(items, credits);
    const total = r.matched.reduce((n, m) => n + m.credit.amount, 0);
    $("bk-tally").replaceChildren(
      h("b", {}, `${r.matched.length} of ${credits.length} credits matched`), `, worth SGD ${sgd(total)}. `,
      h("i", {}, `${r.review.length} ${r.review.length === 1 ? "needs" : "need"} a person.`),
    );
    const title = (g: string, t: string, n: number) => h("h3", { "data-g": g }, h("span", {}, t), h("span", {}, String(n)));
    const block = (g: string, t: string, rows: HTMLElement[]) => (rows.length ? [title(g, t, rows.length), ...rows] : []);
    out.replaceChildren(
      ...block("matched", "Matched", r.matched.map(m => entry(m.credit, [[m.number, ""]], m.reason === "payer name and amount match" ? "Payer name and exact amount" : "Invoice number and exact amount"))),
      ...block("review", "Needs a person", r.review.map(v => entry(v.credit, v.candidates.map(c => [c.number, c.why]), v.note ?? `Same ${v.candidates[0].why}. Not enough to match on its own.`))),
      ...block("none", "No match", r.unmatched.map(c => entry(c, [], ""))),
    );
    showError("bk-error", warnings.length ? warnings.join(" ") : null);
  } catch (e) {
    $("bk-tally").textContent = "";
    out.replaceChildren();
    showError("bk-error", message(e));
  }
}

$("bk-csv").addEventListener("input", matchBank);
$("bk-open").addEventListener("input", matchBank);
$("bk-reset").addEventListener("click", () => { fillBank(); matchBank(); });
input("bk-file").addEventListener("change", async () => {
  const f = input("bk-file").files?.[0];
  if (!f) return;
  $<HTMLTextAreaElement>("bk-csv").value = await f.text();
  input("bk-file").value = "";
  matchBank();
});

$("ag-copy").addEventListener("click", () => copy($("ag-code").textContent ?? "", "Command"));

fillInvoice();
fillBank();
drawPayNow();
buildFromFields();
matchBank();
