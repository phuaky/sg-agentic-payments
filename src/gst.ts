// Singapore GST codes, rates, and exact invoice totals.

import { add, dec, eq, fixed, mul, percentOf, round, sum, ZERO, type Dec } from "./decimal.ts";

/** GST category codes from the PINT-SG code list, with the official rate. null means the rate does not apply. */
export const GST_CODES: Record<string, { rate: 9 | 0 | null; label: string }> = {
  SR: { rate: 9, label: "Standard-rated local supply" },
  "SRCA-S": { rate: null, label: "Customer accounting supply made by the supplier" },
  "SRCA-C": { rate: 9, label: "Customer accounting supply made by the customer" },
  "SROVR-RS": { rate: 9, label: "Overseas vendor registration, remote services" },
  "SROVR-LVG": { rate: 9, label: "Overseas vendor registration, low-value goods" },
  SRRC: { rate: 9, label: "Reverse charge on imported services" },
  SRLVG: { rate: 9, label: "Own supply of low-value goods" },
  ZR: { rate: 0, label: "Zero-rated (exports, international services)" },
  ES33: { rate: null, label: "Exempt, regulation 33" },
  ESN33: { rate: null, label: "Exempt, not regulation 33" },
  DS: { rate: 9, label: "Deemed supply" },
  OS: { rate: null, label: "Out of scope of the GST Act" },
  NA: { rate: null, label: "GST need not be charged (special schemes)" },
  NG: { rate: null, label: "Seller is not GST-registered" },
};
export function isRealDate(t: string): boolean {
  const m = t.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const d = new Date(`${t}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === t;
}

/** Singapore standard GST rate on a date. */
export function gstRateOn(date: string): number {
  if (date >= "2024-01-01") return 9;
  if (date >= "2023-01-01") return 8;
  return 7; // from 1 July 2007
}

export type PricedLine = { qty: number | string; unitPrice: number | string; gst?: string };
export type GstGroup = { code: string; rate: number; taxable: Dec; tax: Dec };
export type Totals = {
  lines: Array<{ net: Dec; code: string; rate: number }>;
  groups: GstGroup[];
  withoutGst: Dec;
  gst: Dec;
  payable: Dec;
};

/** GST categories that a seller can put on its own sales invoice. */
export const SALES_CODES = ["SR", "ZR", "ES33", "ESN33", "OS", "NA", "NG"] as const;

/**
 * Exact invoice totals. Each line is rounded to the cent, then GST is computed
 * once for each GST category on the sum of its lines, and rounded half up.
 */
export function computeTotals(lines: PricedLine[], opts: { gstRegistered: boolean; date: string }): Totals {
  if (!lines.length) throw new Error("An invoice needs at least one line");
  const groups = new Map<string, GstGroup>();
  const priced = lines.map((l, i) => {
    const code = l.gst ?? (opts.gstRegistered ? "SR" : "NG");
    const at = `Line ${i + 1}`;
    if (!(SALES_CODES as readonly string[]).includes(code)) {
      throw new Error(`${at}: GST category "${code}" is not supported. Use ${SALES_CODES.join(", ")}.${code === "ES" ? " For an exempt supply use ES33 or ESN33." : ""}`);
    }
    if (opts.gstRegistered && code === "NG") throw new Error(`${at}: NG is only for a seller that is not GST-registered`);
    if (!opts.gstRegistered && code !== "NG") throw new Error(`${at}: a seller without a GST number can only use category NG, not ${code}`);
    const qty = dec(l.qty);
    const price = dec(l.unitPrice);
    if (qty.n === 0n) throw new Error(`${at}: quantity must not be 0`);
    if (price.n < 0n) throw new Error(`${at}: unit price must not be negative`);
    const net = round(mul(qty, price));
    const rate = GST_CODES[code].rate === 9 ? gstRateOn(opts.date) : 0;
    const g = groups.get(code) ?? { code, rate, taxable: ZERO, tax: ZERO };
    g.taxable = add(g.taxable, net);
    groups.set(code, g);
    return { net, code, rate };
  });
  for (const g of groups.values()) g.tax = round(percentOf(g.taxable, dec(g.rate)));
  const withoutGst = round(sum(priced.map(l => l.net)));
  const gst = round(sum([...groups.values()].map(g => g.tax)));
  return { lines: priced, groups: [...groups.values()], withoutGst, gst, payable: add(withoutGst, gst) };
}

/** Guard against a stored total that does not agree with its own lines. */
export function assertTotal(label: string, stored: number, computed: Dec): void {
  if (!eq(round(dec(stored)), computed)) throw new Error(`${label}: stored total ${stored} does not agree with its lines (${fixed(computed)})`);
}
