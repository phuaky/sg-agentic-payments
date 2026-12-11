// Unit tests: exact money, UEN, PayNow payload, bank reconciliation, and the Peppol lookup.

import { describe, expect, test } from "bun:test";
import { add, cmp, dec, fixed, mul, parseDec, percentOf, round, sub, toCents } from "../src/decimal.ts";
import { computeTotals } from "../src/gst.ts";
import { uuidV5 } from "../src/hash.ts";
import { buildPayNowPayload, decodePayNowPayload, encodeQrMatrix, qrMatrixToSvg } from "../src/paynow-qr.ts";
import { lookupPeppolByUen, smlHost, type Transport } from "../src/peppol-lookup.ts";
import {
  detectBankCsvFormat,
  extractPaymentRef,
  mentions,
  parseAmountCents,
  parseBankCsv,
  parseDateSg,
  reconcile,
  type OpenItem,
} from "../src/reconcile-core.ts";
import { requireUen, uenKind } from "../src/uen.ts";

describe("exact decimals", () => {
  test("no floating point drift", () => {
    expect(fixed(add(dec("0.1"), dec("0.2")))).toBe("0.30");
    expect(fixed(sub(dec("1.00"), dec("0.99")))).toBe("0.01");
    expect(fixed(mul(dec("1.005"), dec("100")))).toBe("100.50");
    expect(toCents(dec(1.1))).toBe(110);
    expect(fixed(dec("12345678901234567.89"))).toBe("12345678901234567.89");
  });
  test("rounds half away from zero", () => {
    for (const [v, w] of [["1.005", "1.01"], ["1.004", "1.00"], ["-1.005", "-1.01"], ["2.675", "2.68"], ["0.5", "0.50"]]) expect(fixed(round(dec(v)))).toBe(w);
  });
  test("9% GST to the cent", () => {
    for (const [v, w] of [["0.05", "0.00"], ["0.06", "0.01"], ["100", "9.00"], ["99.99", "9.00"], ["10.50", "0.95"]]) expect(fixed(round(percentOf(dec(v), dec("9"))))).toBe(w);
  });
  test("rejects text that is not a number", () => {
    for (const x of ["", "abc", "1,000", "1e3", "1.2.3", "NaN", "$5"]) expect(parseDec(x)).toBeNull();
    expect(cmp(dec("1.10"), dec("1.1"))).toBe(0);
  });
  test("GST is computed once for each category, not line by line", () => {
    const t = computeTotals(Array.from({ length: 3 }, () => ({ qty: 1, unitPrice: "0.05" })), { gstRegistered: true, date: "2026-12-11" });
    expect([t.withoutGst, t.gst, t.payable].map(x => fixed(x))).toEqual(["0.15", "0.01", "0.16"]);
  });
});

test("UUID version 5 matches the RFC 4122 vector", () => {
  expect(uuidV5("www.example.com", "6ba7b810-9dad-11d1-80b4-00c04fd430c8")).toBe("2ed6657d-e927-568b-95e1-2665a8aea6a2");
});

describe("UEN", () => {
  test("accepts the three shapes", () => {
    expect(uenKind("53312345A")).toBe("business");
    expect(uenKind("202012345a")).toBe("local company");
    expect(uenKind("T08GA0001A")).toBe("other entity");
    expect(requireUen(" 2020-12345 a ")).toBe("202012345A");
  });
  test("rejects the rest", () => {
    for (const x of ["", "123", "2020123456", "ABCDEFGHIJ", "302012345A", "T08GA0001"]) expect(uenKind(x)).toBeNull();
  });
});

describe("PayNow", () => {
  const base = { uen: "202000000A", merchantName: "Example Pte. Ltd." };
  test("round trip", () => {
    const d = decodePayNowPayload(buildPayNowPayload({ ...base, amount: 1234.5, ref: "INV-1", expiry: "20271231" }));
    expect(d).toMatchObject({ proxyType: "UEN", proxy: "202000000A", amount: "1234.50", reference: "INV-1", expiry: "20271231", editable: false, crcOk: true });
    expect(d.fields.map(f => f.id)).toEqual(["00", "01", "26", "52", "53", "54", "58", "59", "60", "62", "63"]);
  });
  test("an open amount is editable", () => {
    const d = decodePayNowPayload(buildPayNowPayload(base));
    expect(d).toMatchObject({ amount: null, editable: true });
    expect(d.fields.find(f => f.id === "01")!.value).toBe("11");
  });
  test("one changed character breaks the checksum", () => {
    const p = buildPayNowPayload({ ...base, amount: 100 });
    expect(decodePayNowPayload(p.replace("100.00", "900.00")).crcOk).toBe(false);
  });
  test("refuses input that could send money to the wrong place", () => {
    expect(() => buildPayNowPayload({ ...base, uen: "2020A" })).toThrow("UEN");
    expect(() => buildPayNowPayload({ merchantName: "X", mobile: "12345678" })).toThrow();
    expect(() => buildPayNowPayload({ ...base, mobile: "91234567" })).toThrow("only one");
    for (const amount of [0, -1, NaN, Infinity, 1.999]) expect(() => buildPayNowPayload({ ...base, amount })).toThrow();
    expect(() => buildPayNowPayload({ ...base, ref: "X".repeat(26) })).toThrow("25");
  });
  test("QR matrix has three finder patterns, and the SVG is self-contained", () => {
    const m = encodeQrMatrix(buildPayNowPayload({ ...base, amount: 1 }));
    const n = m.length;
    expect((n - 17) % 4).toBe(0);
    for (const [r, c] of [[0, 0], [0, n - 7], [n - 7, 0]]) {
      expect(m[r].slice(c, c + 7).every(Boolean)).toBe(true);
      expect(m[r + 1].slice(c + 1, c + 6).some(Boolean)).toBe(false);
    }
    expect(qrMatrixToSvg(m)).not.toMatch(/href|<script|<image/);
  });
});

describe("bank CSV", () => {
  test("dates and amounts", () => {
    for (const [a, b] of [
      ["31/12/2026", "2026-12-31"],
      ["1 Dec 2026", "2026-12-01"],
      ["15-Dec-2026", "2026-12-15"],
      ["15/Dec/2026", "2026-12-15"],
      ["15 Dec 2026 14:32:00", "2026-12-15"],
      ["01-12-26", "2026-12-01"],
      ["20261231", "2026-12-31"],
      ["2026-12-31T10:00", "2026-12-31"],
    ]) {
      expect(parseDateSg(a)).toBe(b);
    }
    for (const a of ["31/02/2026", "13/13/2026", "", "Total"]) expect(parseDateSg(a)).toBeNull();
    for (const [a, b] of [
      ["1,234.50", 123450],
      ["S$5", 500],
      ["2,400.18 SGD", 240018],
      ["(5.00)", -500],
      ["5.00 CR", 500],
      ["5.00 DR", -500],
    ] as const) {
      expect(parseAmountCents(a)).toBe(b);
    }
    for (const a of ["1,23.00", "abc", "1.2.3"]) expect(parseAmountCents(a)).toBeNull();
  });

  test("extracts PayNow and FAST payment references cleanly", () => {
    expect(extractPaymentRef("PAYNOW RECEIPT EXAMPLE BUYER INV-2026-0042")).toBe("INV-2026-0042");
    expect(extractPaymentRef("FAST RECEIPT | EXAMPLE MARINE | PO-7788")).toBe("PO-7788");
    expect(extractPaymentRef("INCOMING PAYNOW REF: 20261215-8821")).toBe("20261215-8821");
    expect(extractPaymentRef("INTEREST CREDIT")).toBeUndefined();
  });

  const BANKS: Record<string, string> = {
    "separate debit and credit columns": 'Transaction date,Value date,Description,Withdrawals (SGD),Deposits (SGD)\n15/12/2026,15/12/2026,"PAYNOW\nINV-1001",,"2,500.00"\n16/12/2026,16/12/2026,RENT,900.00,',
    "title rows above the header": "Account:,000-000000-0\nPeriod:,Dec 2026\n\nTransaction Date,Reference,Debit Amount,Credit Amount\n15 Dec 2026,PAYNOW INV-1001,,2500.00\n16 Dec 2026,RENT,900.00,",
    "credit or debit indicator": "Value Date,Amount,Dr/Cr,Narrative\n15/12/2026,2500.00,CR,PAYNOW INV-1001\n16/12/2026,900.00,DR,RENT",
    "one signed amount": "Date,Description,Amount\n15/12/2026,PAYNOW INV-1001,2500.00\n16/12/2026,RENT,-900.00",
    "signed amount with payment rail Transaction Type": "Date,Transaction Type,Description,Amount\n15/12/2026,PAYNOW,EXAMPLE BUYER INV-1001,2500.00\n16/12/2026,GIRO,OFFICE RENT,-900.00",
    "BOM and CRLF": "\uFEFFDate,Description,Credit\r\n15/12/2026,PAYNOW INV-1001,2500.00\r\n",
  };
  for (const [name, csv] of Object.entries(BANKS)) {
    test(name, () => {
      const { credits } = parseBankCsv(csv);
      expect(credits).toHaveLength(1);
      expect(credits[0]).toMatchObject({ date: "2026-12-15", amount: 2500, reference: "INV-1001" });
      expect(credits[0].text).toContain("INV-1001");
    });
  }

  test("auto-detects and parses OCBC Velocity corporate CSV with preamble, multi-line cells, and continuation rows", () => {
    const csv = [
      "Account details for:,Example Automation Pte. Ltd.",
      "Account number:,000-000000-001",
      "Available Balance,SGD 48250.00",
      "Ledger Balance,SGD 48250.00",
      "",
      "Transaction date,Value date,Description,Withdrawals (SGD),Deposits (SGD),Balance (SGD)",
      '15/12/2026,15/12/2026,"PAYNOW RECEIPT\nUEN 202011111A EXAMPLE BUYER PTE LTD\nINV-2026-0042",,"2,400.18","48,250.00"',
      '16/12/2026,16/12/2026,FAST RECEIPT EXAMPLE MARINE PTE LTD,,"1,308.00","49,558.00"',
      ",,REF: INV-2026-0043,,,",
      '16/12/2026,16/12/2026,GIRO OFFICE RENT DEC,"3,200.00",,"46,358.00"',
      ",,LANDLORD CONTINUATION LINE DO NOT ATTACH,,,",
      '17/12/2026,17/12/2026,PAYNOW EXAMPLE FOODS INV-2026-0044,,500.00,"46,858.00"',
      '31/12/2026,31/12/2026,INTEREST CREDIT,,0.42,"46,858.42"',
      'Total,,,"3,200.00","4,208.60",',
    ].join("\n");

    const parsed = parseBankCsv(csv, "ocbc-velocity-dec-2026.csv");
    expect(parsed.format).toBe("ocbc_velocity");
    expect(parsed.warnings).toEqual([]);
    expect(parsed.credits).toHaveLength(4);
    expect(parsed.credits[0]).toMatchObject({ date: "2026-12-15", amount: 2400.18, reference: "INV-2026-0042" });
    expect(parsed.credits[1]).toMatchObject({ date: "2026-12-16", amount: 1308, reference: "INV-2026-0043" });
    expect(parsed.credits[1].text).not.toContain("LANDLORD");
    expect(parsed.credits[2]).toMatchObject({ date: "2026-12-17", amount: 500, reference: "INV-2026-0044" });
    expect(parsed.credits[3]).toMatchObject({ date: "2026-12-31", amount: 0.42 });
    expect(parsed.credits[3].reference).toBeUndefined();

    const rec = reconcile(
      [
        { number: "INV-2026-0042", outstanding: 2400.18, issued: "2026-12-11", names: ["Example Buyer"] },
        { number: "INV-2026-0043", outstanding: 1308.0, issued: "2026-12-11", names: ["Example Marine"] },
        { number: "INV-2026-0044", outstanding: 545.0, issued: "2026-12-11", names: ["Example Foods"] },
      ],
      parsed.credits,
    );
    expect(rec.matched.map(m => m.number)).toEqual(["INV-2026-0042", "INV-2026-0043"]);
    expect(rec.review).toHaveLength(1);
    expect(rec.review[0].note).toContain("Part payment");
    expect(rec.unmatched).toHaveLength(1);
  });

  test("auto-detects and parses DBS IDEAL corporate CSV with DD-MMM-YYYY dates and Transaction Ref1-3", () => {
    const csv = [
      "Organisation Name:,Example Automation Pte. Ltd.",
      "Account Number:,001-900000-0",
      "Account Name:,DBS Business Multi-Currency Account",
      "Currency:,SGD",
      "Statement Period:,01 Dec 2026 to 31 Dec 2026",
      "",
      "Transaction Date,Value Date,Transaction Code,Reference,Debit Amount,Credit Amount,Transaction Ref1,Transaction Ref2,Transaction Ref3",
      '15-Dec-2026,15-Dec-2026,ICT,PAYNOW RECEIPT,0.00,"2,400.18",PAYNOW-FAST,EXAMPLE BUYER PTE LTD,REF: INV-2026-0042',
      '16-Dec-2026,16-Dec-2026,FTR,FAST OUTGOING,"1,250.00",0.00,CLOUD HOSTING PTE LTD,DEC BILL,',
      '18-Dec-2026,18-Dec-2026,FTR,FAST RECEIPT,,"1,308.00",EXAMPLE MARINE PTE LTD,PO-7788,PAYMENT',
      "20-Dec-2026,20-Dec-2026,GR,INCOMING GIRO,,763.00,BATCH 88213,,",
      'Total Debit / Credit,,,,"1,250.00","4,471.18",,,',
    ].join("\n");

    const parsed = parseBankCsv(csv, "dbs-ideal-dec-2026.csv");
    expect(parsed.format).toBe("dbs_ideal");
    expect(parsed.warnings).toEqual([]);
    expect(parsed.credits).toHaveLength(3);
    expect(parsed.credits[0]).toMatchObject({ date: "2026-12-15", amount: 2400.18, reference: "INV-2026-0042" });
    expect(parsed.credits[1]).toMatchObject({ date: "2026-12-18", amount: 1308, reference: "PO-7788" });
    expect(parsed.credits[2]).toMatchObject({ date: "2026-12-20", amount: 763 });

    // Column-only auto-detection without a DBS preamble line
    const headless = csv.split("\n").slice(6).join("\n");
    expect(parseBankCsv(headless, "headless-dbs.csv").format).toBe("dbs_ideal");

    const rec = reconcile(
      [
        { number: "INV-2026-0042", outstanding: 2400.18, issued: "2026-12-11", names: ["Example Buyer"] },
        { number: "INV-2026-0043", outstanding: 1308.0, issued: "2026-12-11", po: "PO-7788", names: ["Example Marine"] },
        { number: "INV-2026-0047", outstanding: 763.0, issued: "2026-12-11", names: ["Example Precision"] },
      ],
      parsed.credits,
    );
    expect(rec.matched.map(m => m.number)).toEqual(["INV-2026-0042", "INV-2026-0043"]);
    expect(rec.review).toHaveLength(1);
    expect(rec.review[0].candidates[0].number).toBe("INV-2026-0047");
  });

  test("auto-detects and parses UOB Infinity corporate CSV (Withdrawal/Deposit and Dr/Cr variants)", () => {
    const csv = [
      "Account Number,101-300-000-1",
      "Account Name,EXAMPLE AUTOMATION PTE LTD",
      "Account Type,UOB eBusiness Account",
      "Currency,SGD",
      "Statement Date,31 Dec 2026",
      "",
      "Transaction Date,Value Date,Transaction Description,Withdrawal,Deposit,Available Balance,Your Reference,Our Reference",
      '15 Dec 2026,15 Dec 2026,"INCOMING PAYNOW-FAST\nFROM EXAMPLE BUYER PTE LTD",,"2,400.18","22,400.18",INV-2026-0042,PN2612150001',
      '16 Dec 2026,16 Dec 2026,FAST PAYMENT TO EXAMPLE HOSTING,450.00,,"21,950.18",BILL-DEC,FT2612160002',
      '17 Dec 2026,17 Dec 2026,FAST RECEIPT EXAMPLE MARINE PTE LTD REF: INV-2026-0043,,"1,308.00","23,258.18",,FT2612170003',
      '31 Dec 2026,31 Dec 2026,UOB EBUSINESS FAST REBATE,,0.50,"23,258.68",,RB2612310004',
    ].join("\n");

    const parsed = parseBankCsv(csv, "uob-infinity-dec-2026.csv");
    expect(parsed.format).toBe("uob_infinity");
    expect(parsed.warnings).toEqual([]);
    expect(parsed.credits).toHaveLength(3);
    expect(parsed.credits[0]).toMatchObject({ date: "2026-12-15", amount: 2400.18, reference: "INV-2026-0042" });
    expect(parsed.credits[1]).toMatchObject({ date: "2026-12-17", amount: 1308, reference: "INV-2026-0043" });
    expect(parsed.credits[2]).toMatchObject({ date: "2026-12-31", amount: 0.5 });

    // Column-only auto-detection without UOB preamble
    const headless = csv.split("\n").slice(6).join("\n");
    expect(parseBankCsv(headless, "headless-uob.csv").format).toBe("uob_infinity");

    // Dr/Cr single-amount variant with Your Reference / Our Reference
    const drCr = [
      "Transaction Date,Value Date,Transaction Description,Amount,Dr/Cr,Balance,Your Reference,Our Reference",
      '15 Dec 2026,15 Dec 2026,INCOMING PAYNOW EXAMPLE BUYER,"2,400.18",CR,"22,400.18",INV-2026-0042,PN01',
      '16 Dec 2026,16 Dec 2026,OUTGOING FAST,450.00,DR,"21,950.18",BILL-1,FT02',
    ].join("\n");
    const parsedDrCr = parseBankCsv(drCr, "uob-drcr.csv");
    expect(parsedDrCr.format).toBe("uob_infinity");
    expect(parsedDrCr.credits).toHaveLength(1);
    expect(parsedDrCr.credits[0]).toMatchObject({ date: "2026-12-15", amount: 2400.18, reference: "INV-2026-0042" });

    // Generic fallback when no bank signature matches
    expect(detectBankCsvFormat([], ["date", "description", "amount"])).toBe("generic");
  });
  test("unreadable rows are reported, not dropped in silence", () => {
    const r = parseBankCsv("Date,Description,Credit\n15/12/2026,PAYNOW,12x.00\n99/99/2026,PAYNOW,5.00");
    expect(r.credits).toHaveLength(0);
    expect(r.warnings).toHaveLength(2);
  });
  test("two identical credits on one day are two payments", () => {
    const hash = (s: string) => s.slice(0, 8);
    const { credits } = parseBankCsv("Date,Description,Credit\n15/12/2026,PAYNOW,5.00\n15/12/2026,PAYNOW,5.00", "x.csv", hash);
    expect(new Set(credits.map(c => c.row)).size).toBe(2);
  });
  test("a file with no header is an error", () => expect(() => parseBankCsv("a,b\n1,2")).toThrow("no header row"));
});

describe("matching", () => {
  const credit = (text: string, amount: number, date = "2026-12-15") => ({ text, amount, date, row: text + amount, file: "x.csv" });
  const item = (number: string, outstanding: number, names: string[] = [], po?: string): OpenItem => ({ number, outstanding, issued: "2026-12-01", names, po });

  test("INV-100 does not match INV-1001", () => {
    expect(mentions("PAYNOW INV-1001", "INV-100")).toBe(false);
    expect(mentions("PAYNOW INV 1001 X", "INV-1001")).toBe(true);
    expect(mentions("inv/1001", "INV-1001")).toBe(true);
  });
  test("reference and exact amount", () => {
    expect(reconcile([item("INV-1001", 500)], [credit("INV-1001", 500)]).matched).toHaveLength(1);
  });
  test("an amount alone never matches", () => {
    const r = reconcile([item("INV-1001", 500)], [credit("TRANSFER", 500)]);
    expect([r.matched.length, r.review.length]).toEqual([0, 1]);
  });
  test("a part payment goes to review with the balance", () => {
    const r = reconcile([item("INV-1001", 500)], [credit("INV-1001", 200)]);
    expect(r.matched).toHaveLength(0);
    expect(r.review[0].note).toBe("Part payment. SGD 300.00 is still due.");
  });
  test("one payment for two invoices goes to review", () => {
    const r = reconcile([item("INV-1001", 500), item("INV-1002", 300)], [credit("INV-1001 INV-1002", 800)]);
    expect(r.review[0].note).toContain("add up exactly");
  });
  test("a wrong invoice number is not overruled by the payer name", () => {
    const r = reconcile([item("INV-1001", 500, ["EXAMPLE"]), item("INV-1002", 700, ["EXAMPLE"])], [credit("EXAMPLE INV-1002", 500)]);
    expect(r.matched).toHaveLength(0);
  });
  test("same payer and amount on two invoices is ambiguous", () => {
    const r = reconcile([item("INV-1001", 500, ["EXAMPLE"]), item("INV-1002", 500, ["EXAMPLE"])], [credit("EXAMPLE PTE LTD", 500)]);
    expect([r.matched.length, r.review[0].candidates.length]).toEqual([0, 2]);
  });
  test("one invoice is never paid twice", () => {
    const r = reconcile([item("INV-1001", 500)], [credit("INV-1001", 500), credit("INV-1001 ", 500)]);
    expect([r.matched.length, r.unmatched.length]).toEqual([1, 1]);
  });
  test("an old credit is ignored", () => expect(reconcile([item("INV-1001", 500)], [credit("INV-1001", 500, "2026-01-01")]).matched).toHaveLength(0));
  test("an empty payer name matches nothing", () => expect(reconcile([item("INV-1001", 500, ["", "  "])], [credit("ANY", 500)]).matched).toHaveLength(0));
});

describe("Peppol lookup with a mocked network", () => {
  const SMP = "https://smp.example.com";
  const naptr = { flags: "U", service: "Meta:SMP", regexp: `!.*!${SMP}!`, order: 100, preference: 10 };
  const group = (...docs: string[]) =>
    `<ServiceGroup xmlns="http://busdox.org/serviceMetadata/publishing/1.0/"><ServiceMetadataReferenceCollection>${docs
      .map(d => `<ServiceMetadataReference href="${SMP}/x/services/${encodeURIComponent(`busdox-docid-qns::${d}`)}"/>`).join("")}</ServiceMetadataReferenceCollection></ServiceGroup>`;
  const PINT = "urn:oasis:names:specification:ubl:schema:xsd:Invoice-2::Invoice##urn:peppol:pint:billing-1@sg-1::2.1";
  const net = (over: Partial<Transport>): Transport => ({
    naptr: async () => [naptr],
    get: async url => (url.startsWith(SMP) ? { status: 200, text: group(PINT) } : { status: 200, text: JSON.stringify({ matches: [{ entities: [{ name: [{ name: "EXAMPLE PTE. LTD." }] }] }] }) }),
    ...over,
  });
  const fails = (code: string) => async () => { throw Object.assign(new Error(code), { code }); };

  test("SML host name", () => {
    expect(smlHost("0195:SGUEN202000000A")).toBe(smlHost("0195:sguen202000000a"));
    expect(smlHost("0195:sguen202000000a")).toMatch(/^[A-Z2-7]{52}\.iso6523-actorid-upis\.participant\.sml\.prod\.tech\.peppol\.org$/);
  });
  test("registered", async () => {
    const r = await lookupPeppolByUen("202000000A", net({}));
    expect(r).toMatchObject({ registered: true, acceptsPintSg: true, acceptsSgBis3: false, name: "EXAMPLE PTE. LTD.", source: "live" });
  });
  test("the Directory being down does not change the answer", async () => {
    const r = await lookupPeppolByUen("202000000A", net({ get: async u => (u.startsWith(SMP) ? { status: 200, text: group(PINT) } : fails("ECONNRESET")()) }));
    expect(r).toMatchObject({ registered: true, name: null });
  });
  test("not in DNS means not registered", async () => {
    expect((await lookupPeppolByUen("202000000A", net({ naptr: fails("ENOTFOUND") }))).registered).toBe(false);
    expect((await lookupPeppolByUen("202000000A", net({ get: async () => ({ status: 404, text: "" }) }))).registered).toBe(false);
  });
  test("a network failure is an error, never 'not registered'", async () => {
    expect(lookupPeppolByUen("202000000A", net({ naptr: fails("ETIMEOUT") }))).rejects.toThrow("does not mean");
    expect(lookupPeppolByUen("202000000A", net({ get: fails("ECONNREFUSED") }))).rejects.toThrow("did not answer");
    expect(lookupPeppolByUen("202000000A", net({ get: async () => ({ status: 503, text: "" }) }))).rejects.toThrow("503");
    expect(lookupPeppolByUen("bad", net({}))).rejects.toThrow("UEN");
  });
});
