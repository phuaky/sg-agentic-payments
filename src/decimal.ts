// Exact decimal arithmetic on BigInt. No floating point touches an invoice amount.

export type Dec = { readonly n: bigint; readonly s: number }; // value = n / 10^s

const pow10 = (k: number): bigint => 10n ** BigInt(k);

/** Parse an XML Schema decimal ("-12.50"). Returns null for anything else, including exponents. */
export function parseDec(text: string): Dec | null {
  const m = text.trim().match(/^([+-]?)(\d*)(?:\.(\d*))?$/);
  if (!m || (m[2] === "" && (m[3] ?? "") === "")) return null;
  const frac = m[3] ?? "";
  const n = BigInt((m[2] || "0") + frac);
  return { n: m[1] === "-" ? -n : n, s: frac.length };
}

/** Convert a JSON number or decimal string. Numbers use their shortest decimal form, so 1.005 is exactly 1.005. */
export function dec(v: string | number): Dec {
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new Error(`Not a finite number: ${v}`);
    const [mant, exp] = String(v).toLowerCase().split("e");
    const d = parseDec(mant)!;
    if (exp === undefined) return d;
    const e = Number(exp);
    return e >= 0 ? { n: d.n * pow10(e), s: d.s } : { n: d.n, s: d.s - e };
  }
  const d = parseDec(v);
  if (!d) throw new Error(`Not a decimal number: "${v}"`);
  return d;
}

function align(a: Dec, b: Dec): [bigint, bigint, number] {
  const s = Math.max(a.s, b.s);
  return [a.n * pow10(s - a.s), b.n * pow10(s - b.s), s];
}

export const ZERO: Dec = { n: 0n, s: 0 };

export function add(a: Dec, b: Dec): Dec {
  const [x, y, s] = align(a, b);
  return { n: x + y, s };
}
export function sub(a: Dec, b: Dec): Dec {
  const [x, y, s] = align(a, b);
  return { n: x - y, s };
}
export const mul = (a: Dec, b: Dec): Dec => ({ n: a.n * b.n, s: a.s + b.s });
export const abs = (a: Dec): Dec => (a.n < 0n ? { n: -a.n, s: a.s } : a);
export const sum = (xs: Dec[]): Dec => xs.reduce(add, ZERO);

export function cmp(a: Dec, b: Dec): -1 | 0 | 1 {
  const [x, y] = align(a, b);
  return x < y ? -1 : x > y ? 1 : 0;
}
export const eq = (a: Dec, b: Dec): boolean => cmp(a, b) === 0;

/** Round half away from zero: the usual commercial rounding for money. */
export function round(a: Dec, dp = 2): Dec {
  if (a.s <= dp) return { n: a.n * pow10(dp - a.s), s: dp };
  const p = pow10(a.s - dp);
  const neg = a.n < 0n;
  const v = neg ? -a.n : a.n;
  const q = (v + p / 2n) / p;
  return { n: neg ? -q : q, s: dp };
}

/** percent is a rate such as 9 for 9%. */
export const percentOf = (amount: Dec, percent: Dec): Dec => {
  const x = mul(amount, percent);
  return { n: x.n, s: x.s + 2 };
};

/** Fixed-point text with exactly dp decimals. */
export function fixed(a: Dec, dp = 2): string {
  const r = round(a, dp);
  const neg = r.n < 0n;
  const digits = (neg ? -r.n : r.n).toString().padStart(dp + 1, "0");
  const body = dp === 0 ? digits : `${digits.slice(0, -dp)}.${digits.slice(-dp)}`;
  return neg ? `-${body}` : body;
}

/** Shortest exact text, for quantities and unit prices. */
export function plain(a: Dec): string {
  const t = fixed(a, a.s);
  return t.includes(".") ? t.replace(/\.?0+$/, "") : t;
}

export const toCents = (a: Dec): number => Number(round(a, 2).n);
export const fromCents = (c: number): Dec => ({ n: BigInt(c), s: 2 });
