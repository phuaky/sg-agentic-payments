// Deterministic matching of Singapore bank CSV credits to open invoices.
// Pure: no file system and no AI, so the same code runs in Bun, Node, and the browser.
//
// A credit is matched only when the amount is exact AND the bank text names the invoice or the payer.
// Everything else goes to a person.

import { parseDec, round, toCents } from "./decimal.ts";
import { isRealDate } from "./gst.ts";
import { addDays, cents, money, outstanding, type Config, type Invoice } from "./invoice-core.ts";

export type BankCsvFormat = "ocbc_velocity" | "dbs_ideal" | "uob_infinity" | "generic";
export type BankCredit = { date: string; amount: number; text: string; reference?: string; row: string; file: string };
export type ParsedCsv = {
  format: BankCsvFormat;
  credits: BankCredit[];
  warnings: string[];
  columns: { date: string; amount: string; text: string[] };
};

/** One open invoice, in the form that the matcher needs. */
export type OpenItem = { number: string; outstanding: number; issued?: string; po?: string; names: string[] };
export type Candidate = { number: string; outstanding: number; why: string };
export type Reconciliation = {
  matched: Array<{ number: string; credit: BankCredit; reason: string }>;
  review: Array<{ credit: BankCredit; candidates: Candidate[]; note?: string }>;
  unmatched: BankCredit[];
};

const norm = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");
const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

/** Read a bank date. Singapore exports put the day first. Returns null for an impossible date. */
export function parseDateSg(raw: string): string | null {
  const s = raw.trim();
  const year = (y: string) => (y.length === 2 ? `20${y}` : y);
  const build = (y: string, m: string, d: string) => {
    const iso = `${year(y)}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
    return isRealDate(iso) ? iso : null;
  };
  let m = s.match(/^(\d{4})(\d{2})(\d{2})$/) ?? s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T ].*)?$/);
  if (m) return build(m[1], m[2], m[3]);
  m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4}|\d{2})(?: .*)?$/);
  if (m) return build(m[3], m[2], m[1]);
  m = s.match(/^(\d{1,2})[ /-]([A-Za-z]{3})[a-z]*[ /-](\d{4}|\d{2})(?: .*)?$/);
  if (m) {
    const mi = MONTHS.indexOf(m[2].toUpperCase());
    return mi < 0 ? null : build(m[3], String(mi + 1), m[1]);
  }
  return null;
}

/** Read a bank amount into cents. Returns null when the text is not a clear amount. */
export function parseAmountCents(raw: string): number | null {
  let s = raw.trim().toUpperCase().replace(/^(SGD|S\$|\$)\s*/, "");
  if (!s) return null;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  if (/\s*DR$/.test(s)) neg = true;
  s = s.replace(/\s*(CR|DR)$/, "").replace(/\s*SGD$/, "").trim();
  if (!/^[+-]?(\d{1,3}(,\d{3})+|\d+)(\.\d+)?$/.test(s)) return null;
  const d = parseDec(s.replace(/,/g, ""));
  if (!d) return null;
  const c = toCents(round(d));
  return neg ? -c : c;
}

export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  return rows.filter(r => r.some(x => x.trim() !== ""));
}

const UNIT = String.raw`(?:\s*\((?:sgd|s\$|\$)\)|\s+sgd)?`;
const CREDIT_COLS = [
  new RegExp(`^credit amount${UNIT}$`),
  new RegExp(`^(?:credits?|deposits?|deposit amount|money in|amount in|cr)${UNIT}$`),
  /^(?!.*debit)(?!.*withdraw).*(credit amount|deposit)/,
];
const DEBIT_COLS = [
  new RegExp(`^debit amount${UNIT}$`),
  new RegExp(`^(?:debits?|withdrawals?|withdrawal amount|money out|amount out|dr)${UNIT}$`),
  /^(?!.*credit)(?!.*deposit).*(debit amount|withdrawal)/,
];
const AMOUNT_COLS = [new RegExp(`^(?:transaction |txn )?amount${UNIT}$`)];
const DATE_COLS = [/^post(?:ing)? date$/, /^trans(?:action)? date$/, /^value date$/, /date/];
const STRICT_SIDE_COLS = /^(dr ?\/ ?cr|cr ?\/ ?dr|debit ?\/ ?credit|credit ?\/ ?debit|(dr|cr|debit|credit) indicator)$/;
const LOOSE_SIDE_COLS = /^(transaction type|txn type|type)$/;
const SIDE_VALUE = /^(c|cr|credit|deposit|in|d|dr|debit|withdrawal|out)\b/i;
const CREDIT_SIDE = /^(c|cr|credit|deposit|in)\b/i;
const BALANCE_COLS = /\bbalance\b/;
const TEXT_COLS = /ref|detail|description|particular|remark|payer|counterparty|sender|supplementary|narrative|memo|originator|remitter|beneficiary|purpose|end.?to.?end/;
const FOOTER_TEXT = /^(?:total|subtotal|opening|closing|available|ledger|brought|carried|end of|page\b|generated|disclaimer|note\b|\*)/i;

/** Identify which Singapore corporate bank portal produced this CSV export. */
export function detectBankCsvFormat(preamble: string[][], header: string[]): BankCsvFormat {
  const pre = preamble.flat().join(" ").toLowerCase();
  const has = (re: RegExp) => header.some(h => re.test(h));

  if (/\b(?:ocbc|velocity@ocbc|ocbc velocity)\b/.test(pre)) return "ocbc_velocity";
  if (/\b(?:dbs|dbs ideal|posb)\b/.test(pre)) return "dbs_ideal";
  if (/\b(?:uob|uob infinity|bibplus|united overseas bank)\b/.test(pre)) return "uob_infinity";

  if (
    has(/^transaction ref\s*1$/) ||
    (has(/^debit amount/) && has(/^credit amount/) && has(/^(?:client|customer) reference$|^transaction code$|^transaction ref/))
  ) {
    return "dbs_ideal";
  }
  if (has(/^withdrawals\b/) && has(/^deposits\b/)) return "ocbc_velocity";
  if (has(/^withdrawal\b/) && has(/^deposit\b/)) return "uob_infinity";
  if (has(/^transaction description$/) && has(/^(?:your|our) reference$/)) return "uob_infinity";
  if (/account details for:?/.test(pre) && has(/^trans(?:action)? date$/) && has(/^value date$/) && has(/^description$/)) {
    return "ocbc_velocity";
  }
  return "generic";
}

/** Pull a likely invoice, PO, or explicit PayNow/FAST payment reference out of bank text. */
export function extractPaymentRef(text: string): string | undefined {
  const s = text.replace(/\s+/g, " ").trim();
  if (!s) return undefined;
  const doc = s.match(/\b((?:INV|INVOICE|PO|CN|DN|BILL|QT|SO)(?:[-/# ]|\s*#\s*)?[A-Z0-9]{2,}(?:[-/][A-Z0-9]+)*)\b/i);
  if (doc && /\d/.test(doc[1])) return doc[1].replace(/\s+/g, " ").toUpperCase();
  const labeled = s.match(/\b(?:(?:YOUR|CUST(?:OMER)?|CLIENT|BILL|PAY(?:MENT)?|TXN|PAYNOW|FAST)\s+)?REF(?:ERENCE)?(?:\s*NO\.?)?\s*[:#=-]\s*([A-Z0-9][A-Z0-9/_-]{2,31})\b/i);
  if (labeled && /\d/.test(labeled[1])) return labeled[1].toUpperCase();
  return undefined;
}

const cleanCell = (s: string | undefined) => (s ?? "").replace(/\r?\n+/g, " ").replace(/\s+/g, " ").trim();

/**
 * Read the credits out of a bank CSV export. Auto-detects OCBC Velocity, DBS IDEAL,
 * UOB Infinity, and generic Singapore bank formats. Title rows above the header are skipped.
 * Rows that look like credits but cannot be read become warnings.
 */
export function parseBankCsv(text: string, file = "statement.csv", hash?: (s: string) => string): ParsedCsv {
  const rows = parseCsv(text.replace(/^\uFEFF/, ""));
  const pick = (h: string[], res: RegExp[]) => {
    for (const re of res) {
      const i = h.findIndex(x => re.test(x));
      if (i >= 0) return i;
    }
    return -1;
  };
  const heads = rows.map(r => r.map(x => x.trim().toLowerCase().replace(/\s+/g, " ")));
  const hi = heads.findIndex(h => pick(h, DATE_COLS) >= 0 && pick(h, [...CREDIT_COLS, ...AMOUNT_COLS]) >= 0);
  if (hi < 0) throw new Error(`${file}: no header row found. It needs a date column and a credit, deposit, or amount column.`);

  const h = heads[hi];
  const dataRows = rows.slice(hi + 1);
  const format = detectBankCsvFormat(rows.slice(0, hi), h);
  const di = pick(h, DATE_COLS);
  const credit = pick(h, CREDIT_COLS);
  const debit = pick(h, DEBIT_COLS);
  const ci = credit >= 0 ? credit : pick(h, AMOUNT_COLS);
  const bi = h.findIndex(x => BALANCE_COLS.test(x));

  let si = -1;
  if (credit < 0) {
    si = h.findIndex(x => STRICT_SIDE_COLS.test(x));
    if (si < 0) {
      const loose = h.findIndex(x => LOOSE_SIDE_COLS.test(x));
      if (loose >= 0 && dataRows.some(r => SIDE_VALUE.test((r[loose] ?? "").trim()))) si = loose;
    }
  }

  const ti = h
    .map((_, i) => i)
    .filter(
      i =>
        i !== di &&
        i !== ci &&
        i !== debit &&
        i !== si &&
        i !== bi &&
        !/date|currency|ccy|account\s*(no|number|type)/.test(h[i]) &&
        (TEXT_COLS.test(h[i]) || (LOOSE_SIDE_COLS.test(h[i]) && i !== si)),
    );
  const warnings: string[] = [];
  if (credit < 0 && si < 0) warnings.push(`${file}: only an amount column. Positive amounts are read as money in.`);

  type RawCredit = { date: string; cents: number; parts: string[]; dataRow: number };
  const rawCredits: RawCredit[] = [];
  let lastRowWasCredit = false;

  for (const [k, r] of dataRows.entries()) {
    const at = `${file} data row ${k + 1}`;
    const rawDate = (r[di] ?? "").trim();
    const rawAmount = (r[ci] ?? "").trim();
    const rawDebit = debit >= 0 ? (r[debit] ?? "").trim() : "";
    const rawBal = bi >= 0 ? (r[bi] ?? "").trim() : "";
    const cells = ti.map(i => cleanCell(r[i])).filter(Boolean);

    // Some OCBC Velocity exports wrap long PayNow/FAST descriptions onto blank-date continuation rows.
    if (!rawDate && !rawAmount && !rawDebit && !rawBal) {
      if (lastRowWasCredit && rawCredits.length && cells.length && !FOOTER_TEXT.test(cells[0])) {
        rawCredits[rawCredits.length - 1].parts.push(...cells);
      }
      continue;
    }

    if (!rawAmount || /^[-0.,\s]*$/.test(rawAmount)) {
      lastRowWasCredit = false;
      continue;
    }
    if (si >= 0 && !CREDIT_SIDE.test((r[si] ?? "").trim())) {
      lastRowWasCredit = false;
      continue;
    }

    const c = parseAmountCents(rawAmount);
    const date = parseDateSg(rawDate);
    if (c === null || !date) {
      lastRowWasCredit = false;
      // Footer rows such as "Total" have no date. Warn only when the row really looks like a transaction.
      if (c !== null && c > 0 && rawDate && /\d/.test(rawDate)) warnings.push(`${at}: cannot read the date "${rawDate}"`);
      else if (date) warnings.push(`${at}: cannot read the amount "${rawAmount}"`);
      continue;
    }
    if (c <= 0) {
      lastRowWasCredit = false;
      continue;
    }

    rawCredits.push({ date, cents: c, parts: cells, dataRow: k + 1 });
    lastRowWasCredit = true;
  }

  const credits: BankCredit[] = [];
  const seen = new Map<string, number>();
  for (const rc of rawCredits) {
    const t = rc.parts.join(" | ");
    const key = `${rc.date}|${rc.cents}|${norm(t)}`;
    // Two identical credits on one day are two payments. Give the second its own row ID.
    const nth = (seen.get(key) ?? 0) + 1;
    seen.set(key, nth);
    const id = hash ? hash(key) : `row${rc.dataRow}`;
    const reference = extractPaymentRef(t);
    credits.push({
      date: rc.date,
      amount: rc.cents / 100,
      text: t,
      ...(reference ? { reference } : {}),
      row: hash && nth > 1 ? `${id}-${nth}` : id,
      file,
    });
  }

  return {
    format,
    credits,
    warnings,
    columns: { date: rows[hi][di].trim(), amount: rows[hi][ci].trim(), text: ti.map(i => rows[hi][i].trim()) },
  };
}

/** True when the bank text contains this reference, and not as part of a longer number. */
export function mentions(text: string, ref: string): boolean {
  const parts = ref.toUpperCase().match(/[A-Z]+|\d+/g);
  if (!parts || norm(ref).length < 4 || !/\d/.test(ref)) return false;
  const before = /^\d/.test(parts[0]) ? "(?<!\\d)" : "";
  return new RegExp(`${before}${parts.join("[^A-Z0-9]*")}(?!\\d)`).test(text.toUpperCase());
}

export function reconcile(items: OpenItem[], credits: BankCredit[]): Reconciliation {
  const left = new Map(items.map(i => [i.number, cents(i.outstanding)]));
  const out: Reconciliation = { matched: [], review: [], unmatched: [] };
  const ordered = [...credits].sort((a, b) => a.date.localeCompare(b.date));

  for (const cr of ordered) {
    const paid = cents(cr.amount);
    const t = norm(cr.text);
    const cands = items
      .filter(i => left.get(i.number)! > 0 && (!i.issued || cr.date >= addDays(i.issued, -14)))
      .map(i => ({
        i,
        ref: mentions(cr.text, i.number),
        po: !!i.po && mentions(cr.text, i.po),
        name: i.names.some(n => norm(n).length >= 3 && t.includes(norm(n))),
        amt: paid === left.get(i.number)!,
      }));
    const named = cands.filter(x => x.ref);
    const strong = cands.filter(x => x.amt && (x.ref || x.po || x.name));

    // If the payer quotes an invoice number, only that invoice may match.
    let hit: (typeof cands)[number] | undefined;
    if (named.length) hit = named.length === 1 && named[0].amt ? named[0] : undefined;
    else if (strong.length === 1) hit = strong[0];
    else {
      const byPo = strong.filter(x => x.po);
      if (byPo.length === 1) hit = byPo[0];
    }
    if (hit) {
      left.set(hit.i.number, 0);
      out.matched.push({ number: hit.i.number, credit: cr, reason: hit.ref || hit.po ? "reference and amount match" : "payer name and amount match" });
      continue;
    }

    const weak = cands.filter(x => x.amt || x.ref || x.po || x.name);
    if (!weak.length) { out.unmatched.push(cr); continue; }
    const group = named.length > 1 ? named : [];
    const sum = group.reduce((a, x) => a + left.get(x.i.number)!, 0);
    const only = named.length === 1 ? left.get(named[0].i.number)! : 0;
    const note =
      group.length && sum === paid ? `One payment for ${group.length} invoices. The amounts add up exactly.`
      : only && paid < only ? `Part payment. SGD ${money((only - paid) / 100)} is still due.`
      : only && paid > only ? `Overpaid by SGD ${money((paid - only) / 100)}.`
      : undefined;
    out.review.push({
      credit: cr,
      candidates: weak.map(x => ({
        number: x.i.number,
        outstanding: left.get(x.i.number)! / 100,
        why: [x.amt && "amount", (x.ref || x.po) && "reference", x.name && "payer name"].filter(Boolean).join(" + "),
      })),
      ...(note ? { note } : {}),
    });
  }
  return out;
}

// ---------- Bridge to the CLI register ----------

export type MatchResult = {
  recorded: Array<{ invoice: Invoice; credit: BankCredit; reason: string }>;
  possible: Array<{ invoice: Invoice; credit: BankCredit; why: string; note?: string }>;
  unmatched: BankCredit[];
};

export function matchCreditsToInvoices(cfg: Config, invoices: Invoice[], credits: BankCredit[], opts: { dryRun?: boolean } = {}): MatchResult {
  const used = new Set(invoices.flatMap(i => i.payments.map(x => x.row)).filter(Boolean));
  const byNumber = new Map(invoices.map(i => [i.number, i]));
  const items = invoices
    .filter(i => !i.voided && outstanding(i) > 0)
    .map(i => ({ number: i.number, outstanding: outstanding(i), issued: i.issued, po: i.po, names: cfg.clients[i.client]?.matchNames ?? [] }));
  const r = reconcile(items, credits.filter(c => !used.has(c.row)));
  const recorded = r.matched.map(m => ({ invoice: byNumber.get(m.number)!, credit: m.credit, reason: m.reason }));
  if (!opts.dryRun) {
    for (const { invoice, credit } of recorded) {
      invoice.payments.push({ date: credit.date, amount: credit.amount, ref: credit.text.slice(0, 120), source: `bank: ${credit.file}`, row: credit.row });
    }
  }
  return {
    recorded,
    possible: r.review.flatMap(v => v.candidates.map(c => ({ invoice: byNumber.get(c.number)!, credit: v.credit, why: c.why, note: v.note }))),
    unmatched: r.unmatched,
  };
}

export function formatReconcileReport(res: MatchResult, dryRun: boolean): string {
  const lines: string[] = [];
  if (res.recorded.length) {
    lines.push(dryRun ? "Would record (dry run):" : "Recorded:");
    for (const r of res.recorded) lines.push(`  ${r.invoice.number}: SGD ${money(r.credit.amount)} on ${r.credit.date} (${r.reason})`);
  } else lines.push("No new payments matched an open invoice.");
  if (res.possible.length) {
    lines.push("", "Check by hand (not recorded):");
    for (const x of res.possible) {
      lines.push(
        `  ${x.invoice.number}? SGD ${money(x.credit.amount)} on ${x.credit.date} (${x.why}): "${x.credit.text.slice(0, 90)}"`,
        ...(x.note ? [`    ${x.note}`] : []),
        `    If correct: sgpay paid ${x.invoice.number} --amount ${x.credit.amount} --date ${x.credit.date} --row ${x.credit.row}`,
      );
    }
  }
  if (res.unmatched.length) lines.push("", `${res.unmatched.length} other credit${res.unmatched.length === 1 ? "" : "s"} did not look like an invoice payment.`);
  return lines.join("\n");
}
