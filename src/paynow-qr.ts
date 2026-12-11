// Zero-dependency Singapore PayNow (EMVCo MPM / SGQR) payload builder
// and ISO/IEC 18004 QR code encoder (SVG).
// Pure: runs in Bun, Node, and the browser. PNG output is in qr-png.ts.
//
// Standards:
// - ABS Singapore PayNow QR / EMVCo Merchant-Presented Mode (MPM)
// - ISO/IEC 18004 (Byte mode, Error Correction Level M, Versions 1..15)

import { dec, eq, fixed } from "./decimal.ts";
import { cleanUen, requireUen, uenKind } from "./uen.ts";

export type PayNowOptions = {
  uen?: string;
  mobile?: string; // e.g. "+6591234567"
  merchantName: string;
  amount?: number;
  ref?: string;
  editable?: boolean;
  expiry?: string; // optional YYYYMMDD or YYYYMMDDHHMMSS
  city?: string;
};

function tlv(id: string, value: string): string {
  const len = String(value.length).padStart(2, "0");
  return `${id}${len}${value}`;
}

export function crc16Ccitt(input: string): string {
  let crc = 0xffff;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    if (c > 0xff) throw new RangeError(`PayNow payload must be ASCII; invalid char code ${c}`);
    crc ^= c << 8;
    for (let j = 0; j < 8; j++) {
      crc = (crc & 0x8000) !== 0 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, "0");
}

function cleanAscii(s: string, maxLen: number): string {
  return s
    .replace(/[^\x20-\x7E]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

/** Normalise a Singapore mobile number to +65XXXXXXXX. */
export function sgMobile(raw: string): string {
  const digits = raw.replace(/[\s()-]/g, "").replace(/^\+/, "");
  const local = digits.length === 10 && digits.startsWith("65") ? digits.slice(2) : digits;
  if (!/^[89]\d{7}$/.test(local)) throw new Error(`"${raw}" is not a Singapore mobile number. Use 8 digits that start with 8 or 9.`);
  return `+65${local}`;
}

/** A PayNow Corporate proxy is a UEN, optionally with a 3-character suffix chosen at registration. */
function payNowUen(raw: string): string {
  const u = cleanUen(raw);
  if (uenKind(u) || uenKind(u.slice(0, -3))) return u;
  return requireUen(raw);
}

export function buildPayNowPayload(opts: PayNowOptions): string {
  if (!opts.uen && !opts.mobile) throw new Error("Provide either uen or mobile for PayNow QR");
  if (opts.uen && opts.mobile) throw new Error("Provide only one of uen or mobile");
  const proxyType = opts.uen ? "2" : "0";
  const proxyValue = opts.uen ? payNowUen(opts.uen) : sgMobile(opts.mobile!);

  let amount = "";
  if (opts.amount !== undefined) {
    if (!Number.isFinite(opts.amount) || opts.amount <= 0) throw new Error(`Amount must be more than 0, not ${opts.amount}`);
    const d = dec(opts.amount);
    amount = fixed(d);
    if (!eq(d, dec(amount))) throw new Error(`Amount ${opts.amount} has more than 2 decimals`);
    if (amount.length > 13) throw new Error(`Amount ${opts.amount} is too large for a QR code`);
  }
  const editable = opts.editable ?? !amount;
  const merchantName = cleanAscii(opts.merchantName, 25) || "MERCHANT";
  const city = cleanAscii(opts.city ?? "Singapore", 15) || "Singapore";
  const ref = opts.ref ? cleanAscii(opts.ref, 99) : "";
  // A shortened reference would never match on the bank statement, so refuse it.
  if (ref.length > 25) throw new Error(`Reference "${ref}" has ${ref.length} characters. The PayNow limit is 25.`);

  const maiParts = [
    tlv("00", "SG.PAYNOW"),
    tlv("01", proxyType),
    tlv("02", proxyValue),
    tlv("03", editable ? "1" : "0"),
  ];
  if (opts.expiry) {
    const exp = opts.expiry.replace(/[^0-9]/g, "");
    if (!/^\d{8}(\d{6})?$/.test(exp)) throw new Error(`Invalid PayNow expiry "${opts.expiry}"; use YYYYMMDD`);
    maiParts.push(tlv("04", exp));
  }

  const parts = [
    tlv("00", "01"),
    tlv("01", amount ? "12" : "11"),
    tlv("26", maiParts.join("")),
    tlv("52", "0000"),
    tlv("53", "702"), // SGD
  ];
  if (amount) parts.push(tlv("54", amount));
  parts.push(tlv("58", "SG"), tlv("59", merchantName), tlv("60", city));
  if (ref) parts.push(tlv("62", tlv("01", ref)));

  const body = parts.join("") + "6304";
  return body + crc16Ccitt(body);
}

// ---------- EMVCo decoder ----------

export type EmvField = { id: string; name: string; value: string; meaning?: string; children?: EmvField[] };
export type DecodedPayNow = {
  fields: EmvField[];
  crcOk: boolean;
  proxyType: "UEN" | "Mobile" | null;
  proxy: string | null;
  editable: boolean | null;
  expiry: string | null;
  amount: string | null;
  merchantName: string | null;
  reference: string | null;
};

const TAGS: Record<string, string> = {
  "00": "Payload format", "01": "QR type", "26": "PayNow account", "52": "Merchant category", "53": "Currency",
  "54": "Amount", "58": "Country", "59": "Merchant name", "60": "City", "62": "Additional data", "63": "Checksum (CRC16)",
};
const PAYNOW_TAGS: Record<string, string> = { "00": "Scheme", "01": "Proxy type", "02": "Proxy", "03": "Amount editable", "04": "Expiry date" };
const ADDITIONAL_TAGS: Record<string, string> = { "01": "Bill number (reference)" };
const MEANING: Record<string, string> = {
  "01=11": "Static: the payer types the amount", "01=12": "Dynamic: for one payment", "53=702": "SGD", "52=0000": "Not specified",
  "26.01=2": "UEN (company)", "26.01=0": "Mobile number", "26.03=0": "No, the amount is locked", "26.03=1": "Yes, the payer can change it",
};

function readTlv(s: string, parent: string, names: Record<string, string>): EmvField[] {
  const out: EmvField[] = [];
  for (let i = 0; i < s.length; ) {
    const id = s.slice(i, i + 2);
    const len = s.slice(i + 2, i + 4);
    if (!/^\d{2}$/.test(id) || !/^\d{2}$/.test(len) || i + 4 + Number(len) > s.length) throw new Error(`Bad EMVCo field at character ${i + 1}`);
    const value = s.slice(i + 4, i + 4 + Number(len));
    const key = parent ? `${parent}.${id}` : id;
    const f: EmvField = { id: key, name: names[id] ?? "Other", value };
    const meaning = MEANING[`${key}=${value}`];
    if (meaning) f.meaning = meaning;
    if (!parent && id === "26") f.children = readTlv(value, "26", PAYNOW_TAGS);
    if (!parent && id === "62") f.children = readTlv(value, "62", ADDITIONAL_TAGS);
    out.push(f);
    i += 4 + Number(len);
  }
  return out;
}

/** Decode a PayNow / SGQR payload into named fields and check its CRC. */
export function decodePayNowPayload(payload: string): DecodedPayNow {
  const fields = readTlv(payload, "", TAGS);
  const top = (id: string) => fields.find(f => f.id === id);
  const sub = (id: string) => fields.flatMap(f => f.children ?? []).find(f => f.id === id)?.value ?? null;
  const crcOk = top("63")?.value === crc16Ccitt(payload.slice(0, -4));
  const crc = top("63");
  if (crc) crc.meaning = crcOk ? "Correct" : "Wrong";
  const pt = sub("26.01");
  const ed = sub("26.03");
  return {
    fields,
    crcOk,
    proxyType: pt === "2" ? "UEN" : pt === "0" ? "Mobile" : null,
    proxy: sub("26.02"),
    editable: ed === null ? null : ed === "1",
    expiry: sub("26.04"),
    amount: top("54")?.value ?? null,
    merchantName: top("59")?.value ?? null,
    reference: sub("62.01"),
  };
}

// ---------- ISO/IEC 18004 QR Encoder (Byte Mode, EC Level M, Versions 1..15) ----------

type VersionSpec = {
  version: number;
  ecPerBlock: number;
  g1Blocks: number;
  g1Data: number;
  g2Blocks: number;
  g2Data: number;
  align: number[];
};

const VERSIONS_M: VersionSpec[] = [
  { version: 1, ecPerBlock: 10, g1Blocks: 1, g1Data: 16, g2Blocks: 0, g2Data: 0, align: [] },
  { version: 2, ecPerBlock: 16, g1Blocks: 1, g1Data: 28, g2Blocks: 0, g2Data: 0, align: [6, 18] },
  { version: 3, ecPerBlock: 26, g1Blocks: 1, g1Data: 44, g2Blocks: 0, g2Data: 0, align: [6, 22] },
  { version: 4, ecPerBlock: 18, g1Blocks: 2, g1Data: 32, g2Blocks: 0, g2Data: 0, align: [6, 26] },
  { version: 5, ecPerBlock: 24, g1Blocks: 2, g1Data: 43, g2Blocks: 0, g2Data: 0, align: [6, 30] },
  { version: 6, ecPerBlock: 16, g1Blocks: 4, g1Data: 27, g2Blocks: 0, g2Data: 0, align: [6, 34] },
  { version: 7, ecPerBlock: 18, g1Blocks: 4, g1Data: 31, g2Blocks: 0, g2Data: 0, align: [6, 22, 38] },
  { version: 8, ecPerBlock: 22, g1Blocks: 2, g1Data: 38, g2Blocks: 2, g2Data: 39, align: [6, 24, 42] },
  { version: 9, ecPerBlock: 22, g1Blocks: 3, g1Data: 36, g2Blocks: 2, g2Data: 37, align: [6, 26, 46] },
  { version: 10, ecPerBlock: 26, g1Blocks: 4, g1Data: 43, g2Blocks: 1, g2Data: 44, align: [6, 28, 50] },
  { version: 11, ecPerBlock: 30, g1Blocks: 1, g1Data: 50, g2Blocks: 4, g2Data: 51, align: [6, 30, 54] },
  { version: 12, ecPerBlock: 22, g1Blocks: 6, g1Data: 36, g2Blocks: 2, g2Data: 37, align: [6, 32, 58] },
  { version: 13, ecPerBlock: 22, g1Blocks: 8, g1Data: 37, g2Blocks: 1, g2Data: 38, align: [6, 34, 62] },
  { version: 14, ecPerBlock: 24, g1Blocks: 4, g1Data: 40, g2Blocks: 5, g2Data: 41, align: [6, 26, 46, 66] },
  { version: 15, ecPerBlock: 24, g1Blocks: 5, g1Data: 41, g2Blocks: 5, g2Data: 42, align: [6, 26, 48, 70] },
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
}

function gfMul(a: number, b: number): number {
  return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEc(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) rem[j] ^= gfMul(gen[j + 1], factor);
    }
  }
  return rem;
}

function formatBits(mask: number): number {
  const data = (0b00 << 3) | (mask & 0b111); // EC Level M = 00
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function versionBits(version: number): number {
  let rem = version << 12;
  for (let i = 17; i >= 12; i--) {
    if ((rem >>> i) & 1) rem ^= 0x1f25 << (i - 12);
  }
  return (version << 12) | rem;
}

function maskCond(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function penaltyScore(m: boolean[][]): number {
  const n = m.length;
  let score = 0;
  for (let r = 0; r < n; r++) {
    let run = 1;
    for (let c = 1; c < n; c++) {
      if (m[r][c] === m[r][c - 1]) run++;
      else { if (run >= 5) score += 3 + (run - 5); run = 1; }
    }
    if (run >= 5) score += 3 + (run - 5);
  }
  for (let c = 0; c < n; c++) {
    let run = 1;
    for (let r = 1; r < n; r++) {
      if (m[r][c] === m[r - 1][c]) run++;
      else { if (run >= 5) score += 3 + (run - 5); run = 1; }
    }
    if (run >= 5) score += 3 + (run - 5);
  }
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = m[r][c];
      if (v === m[r][c + 1] && v === m[r + 1][c] && v === m[r + 1][c + 1]) score += 3;
    }
  }
  const patHits = (arr: boolean[]) => {
    const s = arr.map(x => (x ? "1" : "0")).join("");
    let hits = 0;
    for (let i = 0; i <= s.length - 11; i++) {
      const sub = s.slice(i, i + 11);
      if (sub === "10111010000" || sub === "00001011101") hits++;
    }
    return hits;
  };
  for (let r = 0; r < n; r++) score += 40 * patHits(m[r]);
  for (let c = 0; c < n; c++) {
    const col: boolean[] = [];
    for (let r = 0; r < n; r++) col.push(m[r][c]);
    score += 40 * patHits(col);
  }
  let dark = 0;
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (m[r][c]) dark++;
  const pct = (dark * 100) / (n * n);
  score += Math.floor(Math.abs(pct - 50) / 5) * 10;
  return score;
}

export function encodeQrMatrix(text: string): boolean[][] {
  const bytes = new TextEncoder().encode(text);
  const spec = VERSIONS_M.find(v => {
    const totalDataBytes = v.g1Blocks * v.g1Data + v.g2Blocks * v.g2Data;
    const countBits = v.version <= 9 ? 8 : 16;
    return 4 + countBits + bytes.length * 8 <= totalDataBytes * 8;
  });
  if (!spec) throw new Error(`QR payload too long (${bytes.length} bytes; max supported is ~412 bytes)`);

  const totalDataBytes = spec.g1Blocks * spec.g1Data + spec.g2Blocks * spec.g2Data;
  const countBits = spec.version <= 9 ? 8 : 16;

  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  pushBits(0b0100, 4);
  pushBits(bytes.length, countBits);
  for (const b of bytes) pushBits(b, 8);
  pushBits(0, Math.min(4, totalDataBytes * 8 - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);

  const dataCw = new Uint8Array(totalDataBytes);
  let byteIdx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    dataCw[byteIdx++] = b;
  }
  const padBytes = [0xec, 0x11];
  for (let p = 0; byteIdx < totalDataBytes; p++) dataCw[byteIdx++] = padBytes[p & 1];

  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;
  for (let i = 0; i < spec.g1Blocks; i++) {
    const blk = dataCw.slice(offset, offset + spec.g1Data);
    offset += spec.g1Data;
    dataBlocks.push(blk);
    ecBlocks.push(rsComputeEc(blk, spec.ecPerBlock));
  }
  for (let i = 0; i < spec.g2Blocks; i++) {
    const blk = dataCw.slice(offset, offset + spec.g2Data);
    offset += spec.g2Data;
    dataBlocks.push(blk);
    ecBlocks.push(rsComputeEc(blk, spec.ecPerBlock));
  }

  const finalBytes: number[] = [];
  const maxDataLen = Math.max(spec.g1Data, spec.g2Data);
  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of dataBlocks) if (i < blk.length) finalBytes.push(blk[i]);
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const ec of ecBlocks) finalBytes.push(ec[i]);
  }

  const size = 17 + 4 * spec.version;
  const base: boolean[][] = Array.from({ length: size }, () => Array(size).fill(false));
  const isFunc: boolean[][] = Array.from({ length: size }, () => Array(size).fill(false));
  const setFunc = (r: number, c: number, dark: boolean) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    base[r][c] = dark;
    isFunc[r][c] = true;
  };

  const drawFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark =
          inOuter &&
          (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFunc(r, c, dark);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  for (const r of spec.align) {
    for (const c of spec.align) {
      if (isFunc[r][c]) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          setFunc(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
        }
      }
    }
  }

  for (let i = 8; i < size - 8; i++) {
    if (!isFunc[6][i]) setFunc(6, i, i % 2 === 0);
    if (!isFunc[i][6]) setFunc(i, 6, i % 2 === 0);
  }
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) { setFunc(8, i, false); setFunc(i, 8, false); }
  }
  for (let i = 0; i < 8; i++) {
    setFunc(8, size - 1 - i, false);
    setFunc(size - 1 - i, 8, false);
  }
  setFunc(size - 8, 8, true);

  if (spec.version >= 7) {
    const vb = versionBits(spec.version);
    for (let i = 0; i < 18; i++) {
      const bit = ((vb >>> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setFunc(a, b, bit);
      setFunc(b, a, bit);
    }
  }

  const streamBits: boolean[] = [];
  for (const byte of finalBytes) {
    for (let b = 7; b >= 0; b--) streamBits.push(((byte >>> b) & 1) === 1);
  }
  let bitPtr = 0;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (const c of [right, right - 1]) {
        if (!isFunc[r][c]) base[r][c] = bitPtr < streamBits.length ? streamBits[bitPtr++] : false;
      }
    }
    upward = !upward;
  }

  const applyMask = (mask: number): boolean[][] => {
    const out = base.map((row, r) =>
      row.map((val, c) => (isFunc[r][c] ? val : maskCond(mask, r, c) ? !val : val)),
    );
    const fb = formatBits(mask);
    const bit = (i: number) => ((fb >>> i) & 1) === 1;
    for (let i = 0; i <= 5; i++) out[8][i] = bit(14 - i);
    out[8][7] = bit(8);
    out[8][8] = bit(7);
    out[7][8] = bit(6);
    for (let i = 0; i <= 5; i++) out[5 - i][8] = bit(5 - i);
    for (let i = 0; i <= 6; i++) out[size - 1 - i][8] = bit(14 - i);
    for (let i = 0; i <= 7; i++) out[8][size - 8 + i] = bit(7 - i);
    return out;
  };

  let best = applyMask(0);
  let bestScore = penaltyScore(best);
  for (let m = 1; m < 8; m++) {
    const cand = applyMask(m);
    const sc = penaltyScore(cand);
    if (sc < bestScore) { best = cand; bestScore = sc; }
  }
  return best;
}

export function qrMatrixToSvg(
  matrix: boolean[][],
  opts: { quietZone?: number; fg?: string; bg?: string; sizePx?: number } = {},
): string {
  const q = opts.quietZone ?? 4;
  const fg = opts.fg ?? "#111111";
  const bg = opts.bg ?? "#ffffff";
  const n = matrix.length;
  const total = n + q * 2;
  const sizeAttr = opts.sizePx ? ` width="${opts.sizePx}" height="${opts.sizePx}"` : "";
  let d = "";
  // One rectangle for each horizontal run keeps the SVG small.
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (!matrix[r][c]) continue;
      const start = c;
      while (c + 1 < n && matrix[r][c + 1]) c++;
      const w = c - start + 1;
      d += `M${start + q} ${r + q}h${w}v1h-${w}z`;
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}"${sizeAttr} shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="${bg}"/><path d="${d}" fill="${fg}"/></svg>`;
}
