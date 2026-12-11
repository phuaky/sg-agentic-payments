// Invoice types, money formatting, and the single-page A4 invoice template.
// Pure: no file system, so the same code runs in Bun, Node, and the browser.

import { dec, fixed, toCents } from "./decimal.ts";
import { assertTotal, computeTotals, type Totals } from "./gst.ts";
import { buildPayNowPayload, encodeQrMatrix, qrMatrixToSvg } from "./paynow-qr.ts";

export type Line = {
  description: string;
  qty: number;
  unitPrice: number;
  /** GST category. Default: SR for a GST-registered seller, NG otherwise. */
  gst?: string;
  /** UN/ECE unit code. Default: EA. */
  unit?: string;
};
export type Payment = { date: string; amount: number; ref: string; source: string; row?: string };
export type Invoice = {
  number: string;
  client: string;
  issued: string;
  due: string;
  currency: string;
  po?: string;
  quote?: string;
  lines: Line[];
  /** Amount payable, including GST. */
  total: number;
  /** PINT-SG invoice UUID. Derived from the seller UEN and invoice number when absent. */
  uuid?: string;
  note?: string;
  payLink?: string;
  payments: Payment[];
  voided?: { date: string; reason: string };
};
export type Client = {
  legalName: string;
  uen?: string;
  attention?: string;
  address?: string[];
  requiresPO?: boolean;
  defaultTermsDays?: number;
  billingType?: "sme" | "corporate";
  matchNames: string[];
};
export type Config = {
  seller: {
    legalName: string;
    uen: string;
    address: string[];
    email: string;
    phone?: string;
    gstRegistered?: boolean;
    gstNumber?: string;
    gstNote: string;
  };
  bank: {
    accountName: string;
    bankName: string;
    accountNumber: string;
    accountType: string;
    bankCode: string;
    branchCode: string;
    swift: string;
    currency: string;
  };
  paynow?: { uen: string; name?: string };
  defaults: { termsDays: number; currency: string; prefix: string };
  clients: Record<string, Client>;
};

export const cents = (n: number) => toCents(dec(n));
export const money = (n: number) =>
  (cents(n) / 100).toLocaleString("en-SG", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** Unit prices keep up to 4 decimals. */
export const unitMoney = (n: number) => n.toLocaleString("en-SG", { minimumFractionDigits: 2, maximumFractionDigits: 4 });
export const esc = (s: string) =>
  s.replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
export const todaySgt = () =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Singapore" }).format(new Date());
export const addDays = (iso: string, d: number) => {
  const t = new Date(`${iso}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + d);
  return t.toISOString().slice(0, 10);
};
export const daysBetween = (a: string, b: string) =>
  Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
/** Exact totals for an invoice, including GST when the seller is registered. */
export const invoiceTotals = (cfg: Config, inv: Pick<Invoice, "lines" | "issued">): Totals =>
  computeTotals(inv.lines, { gstRegistered: !!cfg.seller.gstRegistered, date: inv.issued });
export const longDate = (iso: string) =>
  new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });

export const paidSum = (inv: Invoice) => inv.payments.reduce((s, p) => s + cents(p.amount), 0) / 100;
export const outstanding = (inv: Invoice) => (cents(inv.total) - cents(paidSum(inv))) / 100;

export function invoiceState(inv: Invoice, on = todaySgt()): string {
  if (inv.voided) return "VOID";
  const out = outstanding(inv);
  if (out <= 0) return out < 0 ? `PAID (over by ${money(-out)})` : "PAID";
  const late = daysBetween(inv.due, on);
  const part = paidSum(inv) > 0 ? "PART-PAID, " : "";
  return late > 0
    ? `${part}OVERDUE ${late} day${late === 1 ? "" : "s"}`
    : `${part}OPEN, due in ${-late} day${late === -1 ? "" : "s"}`;
}

const CSS = `
@page { size: A4; margin: 18mm 18mm 16mm; }
* { box-sizing: border-box; }
body { font: 10.5pt/1.45 -apple-system, "Helvetica Neue", Arial, sans-serif; color: #111; margin: 0; }
h1 { font-size: 20pt; letter-spacing: 0.04em; margin: 0 0 2mm; font-weight: 700; }
h2 { font-size: 10pt; text-transform: uppercase; letter-spacing: 0.08em; color: #555; margin: 8mm 0 2mm; font-weight: 600; }
.top { display: flex; justify-content: space-between; align-items: flex-start; gap: 10mm; }
.seller { text-align: right; font-size: 9.5pt; color: #333; }
.seller strong { font-size: 11pt; color: #111; }
.meta { display: flex; justify-content: space-between; gap: 10mm; margin-top: 8mm; }
table.kv { border-collapse: collapse; }
table.kv td { padding: 0.6mm 0; vertical-align: top; }
table.kv td:first-child { color: #555; padding-right: 6mm; white-space: nowrap; }
table.lines { width: 100%; border-collapse: collapse; margin-top: 8mm; }
table.lines th { text-align: left; font-weight: 600; border-bottom: 1.2pt solid #111; padding: 1.5mm 2mm 1.5mm 0; font-size: 9.5pt; }
table.lines td { border-bottom: 0.5pt solid #ccc; padding: 2mm 2mm 2mm 0; vertical-align: top; }
table.lines .num { text-align: right; white-space: nowrap; padding-right: 0; padding-left: 4mm; }
table.lines tr.sub td { border-bottom: none; padding-top: 1mm; padding-bottom: 1mm; color: #333; }
table.lines tr.total td { border-bottom: none; border-top: 1.2pt solid #111; font-weight: 700; font-size: 11.5pt; }
.item-title { font-weight: 600; color: #111; }
.item-details { margin: 1.2mm 0 0; padding-left: 4mm; color: #333; font-size: 9.5pt; line-height: 1.4; }
.item-details li { margin: 0.4mm 0; }
.box { border: 0.8pt solid #111; padding: 4mm 5mm; margin-top: 7mm; break-inside: avoid; }
.box h2 { margin-top: 0; margin-bottom: 2.5mm; }
.pay-grid { display: flex; gap: 6mm; align-items: flex-start; justify-content: space-between; }
.pay-details { flex: 1; min-width: 0; }
.pay-divider { border: none; border-top: 0.5pt solid #ddd; margin: 2.5mm 0; }
.pay-sub { font-size: 8.5pt; text-transform: uppercase; letter-spacing: 0.06em; color: #555; font-weight: 600; margin: 0 0 1mm; }
.qr-panel { width: 42mm; flex-shrink: 0; text-align: center; border: 0.6pt solid #ddd; padding: 2.5mm 2.5mm 2mm; border-radius: 1.5mm; background: #fff; }
.qr-panel.compact { width: 36mm; }
.qr-badge { display: inline-block; font-size: 8pt; font-weight: 700; letter-spacing: 0.08em; color: #7c1a78; margin-bottom: 1.5mm; }
.qr-wrap svg { display: block; margin: 0 auto; width: 35mm; height: 35mm; }
.qr-panel.compact .qr-wrap svg { width: 30mm; height: 30mm; }
.qr-placeholder { width: 35mm; height: 35mm; margin: 0 auto; border: 0.8pt dashed #999; display: flex; align-items: center; justify-content: center; padding: 3mm; font-size: 8pt; color: #666; line-height: 1.3; }
.qr-panel.compact .qr-placeholder { width: 30mm; height: 30mm; }
.qr-caption { font-size: 7.5pt; color: #444; line-height: 1.3; margin-top: 1.5mm; }
.pay-link-row { margin-top: 3mm; padding-top: 2.5mm; border-top: 0.5pt solid #ddd; font-size: 9.5pt; }
.pay-link-row a { color: #111; font-weight: 600; text-decoration: underline; word-break: break-all; }
.ref { font-weight: 700; }
.muted { color: #555; font-size: 9pt; }
.draft { position: fixed; top: 40%; left: 0; right: 0; text-align: center; font-size: 72pt; color: rgba(200,0,0,0.12);
  transform: rotate(-20deg); font-weight: 800; letter-spacing: 0.1em; pointer-events: none; }
@media screen { body { max-width: 186mm; margin: 12mm auto; padding: 0 6mm; } }
`;

export function isCorporateClient(c: Client): boolean {
  return c.billingType === "corporate" || (c.billingType === undefined && !!c.requiresPO);
}

export function invoicePayNowPayload(cfg: Config, inv: Invoice): string | null {
  if (!cfg.paynow?.uen || inv.currency !== "SGD" || !(inv.total > 0)) return null;
  return buildPayNowPayload({
    uen: cfg.paynow.uen,
    merchantName: cfg.paynow.name ?? cfg.bank.accountName,
    amount: inv.total,
    ref: inv.number,
    editable: false,
  });
}

export function renderDescription(raw: string): string {
  const parts = raw
    .split(/\r?\n|\s+\|\s+/)
    .map(s => s.trim())
    .filter(Boolean);
  if (parts.length <= 1) return esc(parts[0] ?? raw);
  const [title, ...details] = parts;
  const items = details.map(d => `<li>${esc(d.replace(/^[-*•]\s*/, ""))}</li>`).join("");
  return `<div class="item-title">${esc(title)}</div><ul class="item-details">${items}</ul>`;
}

export function whatsappPaymentSnippet(cfg: Config, inv: Invoice): string {
  const b = cfg.bank;
  const lines = [`Invoice ${inv.number}: ${inv.currency} ${money(inv.total)} (due ${longDate(inv.due)}).`];
  if (cfg.paynow?.uen && inv.currency === "SGD") {
    lines.push(
      "",
      "Option 1: PayNow QR (fastest)",
      "Scan the QR image with your bank app. Or save it to Photos and import it in your bank app. The amount and reference are set.",
      "",
      "Option 2: PayNow UEN",
      cfg.paynow.uen,
      `Account: ${b.accountName}`,
      `Amount: ${inv.currency} ${money(inv.total)}`,
      `Reference: ${inv.number}`,
    );
  }
  if (b.accountNumber) lines.push(
    "",
    cfg.paynow?.uen && inv.currency === "SGD" ? "Option 3: Bank transfer (FAST)" : "Bank transfer (FAST)",
    b.accountName,
    `${b.bankName} | ${b.accountNumber}`,
    `Reference: ${inv.number}`,
  );
  if (inv.payLink) lines.push("", `Pay online (Card / Apple Pay): ${inv.payLink}`);
  return lines.join("\n");
}

/** Table rows, without the ones that have no value. Values are ready-made HTML. */
const kvRows = (rows: Array<[string, string, string?]>) =>
  rows.filter(([, v]) => v).map(([k, v, cls]) => `<tr><td>${k}</td><td${cls ? ` class="${cls}"` : ""}>${v}</td></tr>`).join("\n        ");
const strong = (s: string) => (s ? `<strong>${esc(s)}</strong>` : "");

function payBlock(cfg: Config, inv: Invoice, client: Client, draft: boolean): string {
  const b = cfg.bank;
  const ref = inv.number;
  const corporate = isCorporateClient(client);
  const bankCodes = [b.bankCode, b.branchCode].filter(Boolean).map(esc).join(" / ");
  const payload = !draft ? invoicePayNowPayload(cfg, inv) : null;
  const hasPayNow = !!cfg.paynow?.uen && inv.currency === "SGD" && inv.total > 0;
  const qrGraphic = payload
    ? `<div class="qr-wrap">${qrMatrixToSvg(encodeQrMatrix(payload), { quietZone: 4 })}</div>`
    : `<div class="qr-placeholder">PayNow QR appears on the final invoice</div>`;

  const qrPanel = hasPayNow
    ? `<div class="qr-panel${corporate ? " compact" : ""}">
        <div class="qr-badge">PAYNOW</div>
        ${qrGraphic}
        <div class="qr-caption">${
          draft
            ? `UEN ${esc(cfg.paynow!.uen)}`
            : corporate
              ? `Scan with your bank app.<br>${esc(inv.currency)} ${money(inv.total)} is set.`
              : `Scan with your bank app.<br><strong>${esc(inv.currency)} ${money(inv.total)}</strong> and reference are set.`
        }</div>
      </div>`
    : "";

  const payLinkHtml = inv.payLink
    ? `<div class="pay-link-row">Pay online (Card / Apple Pay): <a href="${esc(inv.payLink)}">${esc(inv.payLink)}</a></div>`
    : "";

  if (!corporate && hasPayNow) {
    return `
<div class="box">
  <h2>How to pay</h2>
  <div class="pay-grid">
    ${qrPanel}
    <div class="pay-details">
      <div class="pay-sub">Option 1: PayNow (instant)</div>
      <table class="kv">
        <tr><td>PayNow UEN</td><td><strong>${esc(cfg.paynow!.uen)}</strong> (${esc(b.accountName)})</td></tr>
        <tr><td>Reference</td><td class="ref">${esc(ref)}</td></tr>
      </table>
      ${b.accountNumber ? `<hr class="pay-divider">
      <div class="pay-sub">Option 2: Bank transfer (FAST)</div>
      <table class="kv">
        ${kvRows([
          ["Account name", strong(b.accountName)],
          ["Bank", esc(b.bankName)],
          ["Account number", strong(b.accountNumber)],
          ["Bank / branch", bankCodes],
          ["SWIFT", esc(b.swift)],
        ])}
      </table>` : ""}
    </div>
  </div>
  ${payLinkHtml}
  <p class="muted" style="margin:3mm 0 0">Scan the QR code to pay. You do not need to email a receipt. If you use bank transfer, put <strong>${esc(ref)}</strong> in the reference.</p>
</div>`;
  }

  return `
<div class="box">
  <h2>How to pay</h2>
  <div class="pay-grid">
    <div class="pay-details">
      <table class="kv">
        ${kvRows([
          ["Pay to", strong(b.accountName)],
          ["Bank", b.accountNumber ? esc(b.bankName) : ""],
          ["Account number", b.accountNumber && `${strong(b.accountNumber)} (${esc(b.accountType)})`],
          ["Bank / branch code", bankCodes],
          ["SWIFT", esc(b.swift)],
          ["PayNow UEN", strong(cfg.paynow?.uen ?? "")],
          ["Payment reference", esc(ref), "ref"],
        ])}
      </table>
    </div>
    ${qrPanel}
  </div>
  ${payLinkHtml}
  <p class="muted" style="margin:3mm 0 0">Put <strong>${esc(ref)}</strong> in the payment reference.${cfg.seller.email ? ` Email the remittance advice to ${esc(cfg.seller.email)}.` : ""}</p>
</div>`;
}

export function renderInvoiceHtml(cfg: Config, inv: Invoice, draft: boolean): string {
  const c = cfg.clients[inv.client];
  const s = cfg.seller;
  if (!c) throw new Error(`Unknown client "${inv.client}"`);
  const terms = daysBetween(inv.issued, inv.due);
  const totals = invoiceTotals(cfg, inv);
  assertTotal(inv.number, inv.total, totals.payable);
  const gst = !!s.gstRegistered;
  const gstRows = gst
    ? `<tr class="sub"><td colspan="3">Total without GST</td><td class="num">${money(Number(fixed(totals.withoutGst)))}</td></tr>` +
      totals.groups
        .map(g => `<tr class="sub"><td colspan="3">GST ${g.rate}%${g.code === "SR" ? "" : ` (${esc(g.code)})`}</td><td class="num">${money(Number(fixed(g.tax)))}</td></tr>`)
        .join("")
    : "";
  const rows = inv.lines
    .map(
      (l, i) =>
        `<tr><td>${renderDescription(l.description)}</td><td class="num">${l.qty}</td>` +
        `<td class="num">${unitMoney(l.unitPrice)}</td><td class="num">${money(Number(fixed(totals.lines[i].net)))}</td></tr>`,
    )
    .join("");
  const billTo = [
    `<strong>${esc(c.legalName)}</strong>`,
    c.uen ? `UEN ${esc(c.uen)}` : "",
    ...(c.address ?? []).map(esc),
    c.attention ? `Attn: ${esc(c.attention)}` : "",
  ]
    .filter(Boolean)
    .join("<br>");
  const seller = `<div class="seller"><strong>${esc(s.legalName)}</strong><br>UEN ${esc(s.uen)}<br>${gst && s.gstNumber ? `GST Reg No. ${esc(s.gstNumber)}<br>` : ""}${s.address.map(esc).join("<br>")}<br>${esc(s.email)}${s.phone ? `<br>${esc(s.phone)}` : ""}</div>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Invoice ${esc(inv.number)}</title><style>${CSS}</style></head><body>
${draft ? `<div class="draft">DRAFT</div>` : ""}
<div class="top"><div><h1>${gst ? "TAX INVOICE" : "INVOICE"}</h1></div>${seller}</div>
<div class="meta">
  <div><h2 style="margin-top:0">Bill to</h2>${billTo}</div>
  <table class="kv">
    <tr><td>Invoice no.</td><td><strong>${esc(inv.number)}</strong></td></tr>
    <tr><td>Date</td><td>${longDate(inv.issued)}</td></tr>
    <tr><td>Due</td><td>${longDate(inv.due)} (${terms} days)</td></tr>
    ${inv.po ? `<tr><td>Your PO</td><td><strong>${esc(inv.po)}</strong></td></tr>` : draft && c.requiresPO ? `<tr><td>Your PO</td><td>__________</td></tr>` : ""}
    ${inv.quote ? `<tr><td>Our quotation</td><td>${esc(inv.quote)}</td></tr>` : ""}
  </table>
</div>
<table class="lines">
  <tr><th>Description</th><th class="num">Qty</th><th class="num">Unit price</th><th class="num">Amount</th></tr>
  ${rows}
  ${gstRows}
  <tr class="total"><td colspan="3">Total${gst ? " with GST" : ""} (${esc(inv.currency)})</td><td class="num">${money(inv.total)}</td></tr>
</table>
<p class="muted">${esc(s.gstNote)}${inv.note ? `<br>${esc(inv.note)}` : ""}</p>
${payBlock(cfg, inv, c, draft)}
</body></html>`;
}
