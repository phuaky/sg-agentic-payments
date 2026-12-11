import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPayNowPayload, crc16Ccitt, encodeQrMatrix, qrMatrixToSvg } from "../src/paynow-qr.ts";
import { qrMatrixToPng } from "../src/qr-png.ts";
import { formatSgPeppolId, parsePeppolDirectoryResponse } from "../src/peppol-lookup.ts";
import { buildPintSgInvoiceXml } from "../src/pint-sg-xml.ts";
import { matchCreditsToInvoices, readBankCsvCredits } from "../src/reconcile.ts";
import type { Config, Invoice } from "../src/invoice.ts";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const SAMPLE_CONFIG = join(import.meta.dir, "..", "examples", "config.sample.json");

function decodeQrPngMac(pngPath: string): string | null {
  const script = [
    'ObjC.import("CoreImage");',
    'ObjC.import("Foundation");',
    `const url = $.NSURL.fileURLWithPath(${JSON.stringify(pngPath)});`,
    "const img = $.CIImage.imageWithContentsOfURL(url);",
    "const ctx = $.CIContext.context;",
    "const opts = $.NSDictionary.dictionaryWithObjectForKey($.CIDetectorAccuracyHigh, $.CIDetectorAccuracy);",
    "const det = $.CIDetector.detectorOfTypeContextOptions($.CIDetectorTypeQRCode, ctx, opts);",
    "const features = det.featuresInImage(img);",
    "if (features.count > 0) console.log(features.objectAtIndex(0).messageString.js);",
  ].join("\n");
  const res = Bun.spawnSync(["osascript", "-l", "JavaScript", "-e", script]);
  if (res.exitCode !== 0) return null;
  const out = new TextDecoder().decode(res.stdout).trim() || new TextDecoder().decode(res.stderr).trim();
  return out || null;
}

function runCli(dataDir: string, args: string[]) {
  const res = Bun.spawnSync([process.execPath, CLI, ...args], {
    env: { ...process.env, SGPAY_DIR: dataDir },
  });
  return {
    exitCode: res.exitCode,
    stdout: new TextDecoder().decode(res.stdout),
    stderr: new TextDecoder().decode(res.stderr),
  };
}

describe("PayNow EMVCo & QR encoder", () => {
  test("CRC-16/CCITT-FALSE matches standard vector", () => {
    expect(crc16Ccitt("123456789")).toBe("29B1");
  });

  test("builds valid dynamic PayNow UEN payload and decodes cleanly via CoreImage on macOS", () => {
    const dir = mkdtempSync(join(tmpdir(), "sgpay-qr-"));
    try {
      const payload = buildPayNowPayload({
        uen: "202000000A",
        merchantName: "EXAMPLE AUTOMATION PTE. LTD.",
        amount: 2500,
        ref: "INV-20261211-01",
        editable: false,
      });
      expect(payload.startsWith("00020101021226370009SG.PAYNOW010120210202000000A03010")).toBe(true);
      expect(payload).toContain("530370254072500.005802SG");
      expect(payload).toContain("62190115INV-20261211-016304");

      const m = encodeQrMatrix(payload);
      const pngPath = join(dir, "paynow.png");
      writeFileSync(pngPath, qrMatrixToPng(m, { scale: 6, quietZone: 4 }));
      const svg = qrMatrixToSvg(m);
      expect(svg).toContain("<svg");
      if (process.platform === "darwin") {
        expect(decodeQrPngMac(pngPath)).toBe(payload);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Peppol Directory parser & PINT-SG XML generator", () => {
  test("formats SG Peppol ID and parses OpenPeppol Directory response", () => {
    expect(formatSgPeppolId("202000000a")).toBe("0195:SGUEN202000000A");
    const parsed = parsePeppolDirectoryResponse({
      matches: [
        {
          participantID: { value: "0195:sguen201500000c" },
          entities: [{ countryCode: "SG", regDate: "2024-05-01", name: [{ name: "EXAMPLE SYSTEMS PTE. LTD." }] }],
          docTypes: [
            { value: "urn:oasis:names:specification:ubl:schema:xsd:Invoice-2::Invoice##urn:peppol:pint:billing-1@sg-1*::2.1" },
          ],
        },
      ],
    });
    expect(parsed).toHaveLength(1);
    expect(parsed[0].supportsPintSg).toBe(true);
    expect(parsed[0].supportsBis3Sg).toBe(false);
    expect(parsed[0].name).toBe("EXAMPLE SYSTEMS PTE. LTD.");
  });

  test("generates UBL 2.1 / PINT-SG XML for non-GST and GST-registered sellers", () => {
    const cfg = JSON.parse(readFileSync(SAMPLE_CONFIG, "utf8")) as Config;
    const inv: Invoice = {
      number: "INV-20261211-01",
      client: "demo-corp",
      issued: "2026-12-11",
      due: "2027-01-10",
      currency: "SGD",
      po: "PO-7788",
      lines: [{ description: "Milestone 1: Setup | Scope: 3-way match", qty: 1, unitPrice: 5000 }],
      total: 5000,
      payments: [],
    };

    const xmlNoGst = buildPintSgInvoiceXml(cfg, inv);
    expect(xmlNoGst).toContain("<cbc:CustomizationID>urn:peppol:pint:billing-1@sg-1</cbc:CustomizationID>");
    expect(xmlNoGst).toContain('<cbc:EndpointID schemeID="0195">SGUEN202000000A</cbc:EndpointID>');
    expect(xmlNoGst).toContain('<cbc:EndpointID schemeID="0195">SGUEN201500000C</cbc:EndpointID>');
    expect(xmlNoGst.replace(/>\s+</g, "><")).toContain("<cac:OrderReference><cbc:ID>PO-7788</cbc:ID></cac:OrderReference>");
    expect(xmlNoGst).toContain("<cbc:ID>NG</cbc:ID>");
    expect(xmlNoGst).toContain('<cbc:PayableAmount currencyID="SGD">5000.00</cbc:PayableAmount>');

    cfg.seller.gstRegistered = true;
    cfg.seller.gstNumber = "202000000A";
    const xmlGst = buildPintSgInvoiceXml(cfg, inv);
    expect(xmlGst).toContain("<cbc:ID>SR</cbc:ID>");
    expect(xmlGst).toContain("<cbc:Percent>9</cbc:Percent>");
    expect(xmlGst).toContain('<cbc:TaxAmount currencyID="SGD">450.00</cbc:TaxAmount>');
    expect(xmlGst).toContain('<cbc:PayableAmount currencyID="SGD">5450.00</cbc:PayableAmount>');
  });
});

describe("End-to-end CLI: init, invoice, pint-xml, and bank CSV reconcile", () => {
  test("creates SME invoice with ASD-STE100 bullets, PayNow QR PNG, PINT-SG XML, and reconciles CSV credit", () => {
    const dir = mkdtempSync(join(tmpdir(), "sgpay-e2e-"));
    try {
      expect(runCli(dir, ["init"]).exitCode).toBe(0);

      const invRes = runCli(dir, [
        "invoice",
        "demo-sme",
        "--item",
        "Milestone 1: Kickoff deposit (50%) | Scope: Invoice matcher | Deliverable: 20-case UAT",
        "--amount",
        "2500",
        "--date",
        "2026-12-11",
        "--pint-xml",
      ]);
      expect(invRes.exitCode).toBe(0);
      expect(invRes.stdout).toContain("Invoice INV-20261211-01: SGD 2,500.00, due 2026-12-18 (7 days)");
      expect(invRes.stdout).toContain("Option 1: PayNow QR (fastest)");

      const html = readFileSync(join(dir, "invoices/INV-20261211-01-demo-sme.html"), "utf8");
      expect(html).toContain('<div class="item-title">Milestone 1: Kickoff deposit (50%)</div>');
      expect(html).toContain("<li>Scope: Invoice matcher</li>");
      expect(html).toContain("<svg xmlns=\"http://www.w3.org/2000/svg\"");
      expect(existsSync(join(dir, "invoices/INV-20261211-01-demo-sme-paynow-qr.png"))).toBe(true);
      expect(existsSync(join(dir, "invoices/INV-20261211-01-demo-sme-pint-sg.xml"))).toBe(true);

      // Reconcile synthetic bank CSV credit
      const csvPath = join(dir, "statement.csv");
      writeFileSync(
        csvPath,
        [
          "Post Date,Description,Debit Amount,Credit Amount",
          "12/12/2026,PayNow Transfer EXAMPLE LOGISTICS INV-20261211-01,,2500.00",
        ].join("\n") + "\n",
      );
      const credits = readBankCsvCredits(csvPath);
      expect(credits).toHaveLength(1);
      expect(credits[0].date).toBe("2026-12-12");

      const recDry = runCli(dir, ["reconcile", csvPath, "--dry-run"]);
      expect(recDry.exitCode).toBe(0);
      expect(recDry.stdout).toContain("Would record (dry run):");

      const recReal = runCli(dir, ["reconcile", csvPath]);
      expect(recReal.exitCode).toBe(0);
      expect(recReal.stdout).toContain("Recorded:");

      const status = runCli(dir, ["status"]);
      expect(status.stdout).toContain("PAID");
      expect(status.stdout).toContain("Receivable: SGD 0.00 across 0 open invoices.");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);

  test("draft mode never writes register.json or live PayNow QR PNG", () => {
    const dir = mkdtempSync(join(tmpdir(), "sgpay-draft-"));
    try {
      expect(runCli(dir, ["init"]).exitCode).toBe(0);
      const res = runCli(dir, [
        "invoice",
        "demo-sme",
        "--item",
        "Draft test",
        "--amount",
        "1000",
        "--date",
        "2026-12-11",
        "--draft",
      ]);
      expect(res.exitCode).toBe(0);
      expect(existsSync(join(dir, "register.json"))).toBe(false);
      expect(existsSync(join(dir, "invoices/drafts/DRAFT-demo-sme-2026-12-11-paynow-qr.png"))).toBe(false);
      const html = readFileSync(join(dir, "invoices/drafts/DRAFT-demo-sme-2026-12-11.html"), "utf8");
      expect(html).toContain("PayNow QR appears on the final invoice");
      expect(html).not.toContain("<svg");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);

  test("GST: the invoice total, the QR code, and the XML agree", () => {
    const dir = mkdtempSync(join(tmpdir(), "sgpay-gst-"));
    try {
      const cfg = JSON.parse(readFileSync(SAMPLE_CONFIG, "utf8")) as Config;
      cfg.seller.gstRegistered = true;
      cfg.seller.gstNumber = "202000000A";
      writeFileSync(join(dir, "billing.json"), JSON.stringify(cfg));
      const res = runCli(dir, ["invoice", "demo-corp", "--item", "Setup", "--amount", "5000", "--po", "PO-1", "--date", "2026-12-11", "--pint-xml"]);
      expect(res.stderr).toBe("");
      expect(res.stdout).toContain("SGD 5,450.00");
      const html = readFileSync(join(dir, "invoices/INV-20261211-01-demo-corp.html"), "utf8");
      expect(html).toContain("TAX INVOICE");
      expect(html).toContain("5,450.00");
      const xmlPath = join(dir, "invoices/INV-20261211-01-demo-corp-pint-sg.xml");
      expect(readFileSync(xmlPath, "utf8")).toContain('<cbc:PayableAmount currencyID="SGD">5450.00<');

      const good = runCli(dir, ["validate", xmlPath]);
      expect([good.exitCode, good.stdout.slice(0, 4)]).toEqual([0, "PASS"]);
      writeFileSync(xmlPath, readFileSync(xmlPath, "utf8").replace("5450.00", "5450.01"));
      const bad = runCli(dir, ["validate", xmlPath]);
      expect([bad.exitCode, bad.stdout.slice(0, 4)]).toEqual([1, "FAIL"]);
      expect(JSON.parse(runCli(dir, ["validate", xmlPath, "--json"]).stdout).valid).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);

  test("a bad command gives one clear line and exit code 1", () => {
    for (const args of [["qr", "--uen", "202000000A", "--amount", "abc"], ["peppol", "--uen", "12"], ["validate", "/no/such.xml"], ["nope"]]) {
      const r = runCli(tmpdir(), args);
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toMatch(/^error: .+\n$/);
    }
  });

  test("reconcile flags partial matches for manual review instead of auto-recording", () => {
    const cfg = JSON.parse(readFileSync(SAMPLE_CONFIG, "utf8")) as Config;
    const invoices: Invoice[] = [
      {
        number: "INV-20261211-01",
        client: "demo-sme",
        issued: "2026-12-11",
        due: "2026-12-18",
        currency: "SGD",
        lines: [{ description: "Deposit", qty: 1, unitPrice: 2500 }],
        total: 2500,
        payments: [],
      },
    ];
    const res = matchCreditsToInvoices(cfg, invoices, [
      { date: "2026-12-12", amount: 1200, text: "EXAMPLE LOGISTICS PARTIAL", row: "abc123", file: "bank.csv" },
    ]);
    expect(res.recorded).toHaveLength(0);
    expect(res.possible).toHaveLength(1);
    expect(res.possible[0].why).toBe("payer name");
  });
});
