#!/usr/bin/env node
// sg-agentic-payments CLI (sgpay)
// Zero-dependency Singapore PayNow QR, ASD-STE100 invoicing, Peppol/InvoiceNow
// lookup, PINT-SG XML generation and validation, bank CSV reconciliation, and an MCP server.

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fixed } from "./decimal.ts";
import {
  addDays,
  invoiceState,
  invoiceTotals,
  loadConfig,
  loadRegister,
  money,
  outstanding,
  paidSum,
  printPdf,
  renderInvoiceHtml,
  saveRegister,
  todaySgt,
  whatsappPaymentSnippet,
  writePayNowQrPng,
  type Invoice,
  type Line,
} from "./invoice.ts";
import { buildPayNowPayload, encodeQrMatrix, qrMatrixToSvg } from "./paynow-qr.ts";
import { qrMatrixToPng } from "./qr-png.ts";
import { lookupPeppolByName, lookupPeppolByUen } from "./peppol-lookup.ts";
import { serve } from "./mcp-server.ts";
import { formatValidationReport, validatePintSg } from "./pint-sg-validate.ts";
import { buildPintSgInvoiceXml } from "./pint-sg-xml.ts";
import { formatReconcileReport, matchCreditsToInvoices, parseDateSg, readBankCsv, type BankCredit } from "./reconcile.ts";

const DATA_DIR = resolve(process.env.SGPAY_DIR ?? join(process.cwd(), "data"));
const SWITCHES = new Set(["draft", "dry-run", "deposit", "pint-xml", "editable", "json"]);

function die(msg: string): never {
  console.error(`error: ${msg}`);
  process.exit(1);
}

function parseArgs(argv: string[]) {
  const pos: string[] = [];
  const flags: Record<string, string[]> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (SWITCHES.has(key) || next === undefined || next.startsWith("--")) (flags[key] ??= []).push("true");
      else { (flags[key] ??= []).push(next); i++; }
    } else pos.push(a);
  }
  const one = (k: string) => flags[k]?.at(-1);
  return { pos, flags, one, has: (k: string) => k in flags };
}

function cmdHelp() {
  console.log(`sgpay: open-source Singapore payments CLI (zero dependencies)

Commands:
  sgpay init                                        Copy sample billing.json into ${DATA_DIR}
  sgpay qr --uen <UEN> --name "<NAME>" [--amount N] [--ref REF] [--out file.png]
                                                    Generate a standalone PayNow EMVCo QR (PNG + SVG)
  sgpay invoice <client> --item "<Headline | Detail>" --amount N
                [--po X] [--quote Y] [--deposit] [--terms N] [--pay-link URL] [--pint-xml] [--draft]
                                                    Create an ASD-STE100 invoice PDF + PayNow QR PNG + WhatsApp snippet
  sgpay render <INV-NO>                             Re-render PDF + PayNow QR PNG from register.json
  sgpay pint-xml <INV-NO> [--out file.xml]          Generate UBL 2.1 / Peppol PINT-SG XML for an invoice
  sgpay validate <file.xml> [--json]                Check an InvoiceNow XML file against the PINT-SG rules
  sgpay mcp                                         Run the MCP server on stdio for Claude, Cursor, or Codex
  sgpay peppol --uen <UEN> | --name "<COMPANY>"     Check live Singapore Peppol / InvoiceNow directory
  sgpay reconcile [file.csv ...] [--dry-run]        Match bank CSV credits to open invoices
  sgpay status                                      Show open, overdue, and paid invoices
  sgpay paid <INV-NO> --amount N --date YYYY-MM-DD [--ref "..."] [--row id]
                                                    Record a cleared payment by hand
  sgpay void <INV-NO> --reason "..."                Cancel an unpaid invoice

Set SGPAY_DIR to override the private data folder (default: ./data).`);
}

function cmdInit() {
  mkdirSync(DATA_DIR, { recursive: true });
  const target = join(DATA_DIR, "billing.json");
  if (existsSync(target)) die(`${target} already exists`);
  const sample = join(import.meta.dirname, "..", "examples", "config.sample.json");
  copyFileSync(sample, target);
  console.log(`Created ${target}. Edit it with your company UEN, bank details, and clients.`);
}

function cmdQr(a: ReturnType<typeof parseArgs>) {
  const uen = a.one("uen");
  const mobile = a.one("mobile");
  if (!uen && !mobile) die("Provide --uen <UEN> or --mobile <+65...>");
  const name = a.one("name") ?? "MERCHANT";
  const amount = a.one("amount") === undefined ? undefined : Number(a.one("amount"));
  const payload = buildPayNowPayload({
    uen,
    mobile,
    merchantName: name,
    amount,
    ref: a.one("ref"),
    editable: a.has("editable") ? true : undefined,
    expiry: a.one("expiry"),
  });
  const matrix = encodeQrMatrix(payload);
  const outPng = resolve(a.one("out") ?? `paynow-${(a.one("ref") ?? uen ?? "qr").replace(/[^A-Za-z0-9_-]/g, "")}.png`);
  const outSvg = outPng.replace(/\.png$/i, ".svg");
  writeFileSync(outPng, qrMatrixToPng(matrix, { scale: 8, quietZone: 4 }));
  writeFileSync(outSvg, qrMatrixToSvg(matrix, { quietZone: 4, sizePx: 320 }));
  console.log(`EMVCo payload: ${payload}`);
  console.log(`PNG: ${outPng}`);
  console.log(`SVG: ${outSvg}`);
}

async function cmdInvoice(a: ReturnType<typeof parseArgs>) {
  const cfg = loadConfig(DATA_DIR);
  const reg = loadRegister(DATA_DIR);
  const client = a.pos[1] ?? die("Provide a client key from billing.json");
  const c = cfg.clients[client] ?? die(`Unknown client "${client}"`);
  const items = a.flags.item ?? die('Provide at least one --item "Description" with --amount N');
  const amounts = a.flags.amount ?? [];
  const qtys = a.flags.qty ?? [];
  if (amounts.length !== items.length) die(`${items.length} --item flags but ${amounts.length} --amount flags`);
  const lines: Line[] = items.map((d, i) => {
    const unitPrice = Number(amounts[i]);
    const qty = qtys[i] ? Number(qtys[i]) : 1;
    if (!(unitPrice > 0) || !(qty > 0)) die(`Invalid amount or qty for "${d}"`);
    return { description: d, qty, unitPrice };
  });

  const draft = a.has("draft");
  const po = a.one("po");
  if (c.requiresPO && !po && !draft) die(`${c.legalName} requires a PO number. Add --po <number> or --draft.`);

  const issued = a.one("date") ?? todaySgt();
  if (!parseDateSg(issued)) die(`Invalid --date "${issued}". Use YYYY-MM-DD.`);
  const explicitTerms = a.one("terms");
  const terms =
    explicitTerms !== undefined
      ? Number(explicitTerms)
      : a.has("deposit")
        ? 7
        : (c.defaultTermsDays ?? cfg.defaults.termsDays);
  if (!Number.isFinite(terms) || terms < 0) die(`Invalid --terms "${explicitTerms}"`);

  const payLink = a.one("pay-link");
  if (payLink && !/^https?:\/\//i.test(payLink)) die(`Invalid --pay-link "${payLink}". Must start with https:// or http://.`);

  const stamp = issued.replaceAll("-", "");
  const seq = reg.invoices.filter(i => i.number.startsWith(`${cfg.defaults.prefix}-${stamp}-`)).length + 1;
  const inv: Invoice = {
    number: draft ? "DRAFT" : `${cfg.defaults.prefix}-${stamp}-${String(seq).padStart(2, "0")}`,
    client,
    issued,
    due: addDays(issued, terms),
    currency: cfg.defaults.currency,
    po,
    quote: a.one("quote"),
    lines,
    note: a.one("note"),
    payLink,
    total: Number(fixed(invoiceTotals(cfg, { lines, issued }).payable)),
    payments: [],
  };

  const outDir = join(DATA_DIR, "invoices", draft ? "drafts" : "");
  mkdirSync(outDir, { recursive: true });
  const pdf = draft ? join(outDir, `DRAFT-${client}-${issued}.pdf`) : join(outDir, `${inv.number}-${client}.pdf`);
  const wrotePdf = await printPdf(renderInvoiceHtml(cfg, inv, draft), pdf);
  const qrPng = !draft ? writePayNowQrPng(cfg, inv, pdf) : null;
  let pintPath: string | null = null;
  if (!draft && a.has("pint-xml")) {
    pintPath = pdf.replace(/\.pdf$/, "-pint-sg.xml");
    writeFileSync(pintPath, buildPintSgInvoiceXml(cfg, inv));
  }
  if (!draft) {
    reg.invoices.push(inv);
    saveRegister(DATA_DIR, reg);
  }
  console.log(`${draft ? "Draft (not saved to register)" : `Invoice ${inv.number}`}: ${inv.currency} ${money(inv.total)}, due ${inv.due} (${terms} days)`);
  console.log(wrotePdf ? `PDF: ${pdf}` : `HTML (Chrome not found): ${pdf.replace(/\.pdf$/, ".html")}`);
  if (qrPng) console.log(`PayNow QR PNG: ${qrPng}`);
  if (pintPath) console.log(`PINT-SG XML: ${pintPath}`);
  if (!draft) {
    console.log(`\n--- Copy-ready payment message ---\n${whatsappPaymentSnippet(cfg, inv)}\n----------------------------------`);
  }
}

async function cmdRender(a: ReturnType<typeof parseArgs>) {
  const cfg = loadConfig(DATA_DIR);
  const reg = loadRegister(DATA_DIR);
  const inv = reg.invoices.find(i => i.number === a.pos[1]) ?? die(`No invoice "${a.pos[1]}"`);
  const outDir = join(DATA_DIR, "invoices");
  mkdirSync(outDir, { recursive: true });
  const pdf = join(outDir, `${inv.number}-${inv.client}.pdf`);
  await printPdf(renderInvoiceHtml(cfg, inv, false), pdf);
  const qrPng = writePayNowQrPng(cfg, inv, pdf);
  console.log(`Rendered: ${pdf}`);
  if (qrPng) console.log(`PayNow QR PNG: ${qrPng}`);
}

function cmdPintXml(a: ReturnType<typeof parseArgs>) {
  const cfg = loadConfig(DATA_DIR);
  const reg = loadRegister(DATA_DIR);
  const inv = reg.invoices.find(i => i.number === a.pos[1]) ?? die(`No invoice "${a.pos[1]}"`);
  const xml = buildPintSgInvoiceXml(cfg, inv);
  const out = resolve(a.one("out") ?? join(DATA_DIR, "invoices", `${inv.number}-${inv.client}-pint-sg.xml`));
  mkdirSync(join(out, ".."), { recursive: true });
  writeFileSync(out, xml);
  console.log(`Wrote UBL 2.1 / PINT-SG XML: ${out}`);
  console.log(formatValidationReport(validatePintSg(xml)));
}

function cmdValidate(a: ReturnType<typeof parseArgs>) {
  const file = a.pos[1] ?? die("Provide an XML file");
  if (!existsSync(file)) die(`No file "${file}"`);
  const report = validatePintSg(readFileSync(file, "utf8"));
  console.log(a.has("json") ? JSON.stringify(report, null, 2) : formatValidationReport(report));
  if (!report.valid) process.exitCode = 1;
}

async function cmdPeppol(a: ReturnType<typeof parseArgs>) {
  const uen = a.one("uen");
  const name = a.one("name");
  if (!uen && !name) die('Provide --uen <UEN> or --name "<Company Name>"');
  if (uen) {
    const r = await lookupPeppolByUen(uen);
    if (!r.registered) {
      console.log(`${r.participantId} is not on the Peppol / InvoiceNow network.`);
      return;
    }
    console.log(`${r.participantId}  ${r.name ?? "(name not in the Peppol Directory)"}`);
    console.log(`  Receives: PINT-SG invoice ${r.acceptsPintSg ? "YES" : "no"} | SG BIS 3.0 invoice ${r.acceptsSgBis3 ? "YES" : "no"} | PINT-SG credit note ${r.acceptsPintSgCreditNote ? "YES" : "no"}`);
    return;
  }
  const results = await lookupPeppolByName(name!);
  if (!results.length) {
    console.log("Not in the public Peppol Directory. The Directory is voluntary, so check again with --uen.");
    return;
  }
  for (const r of results) {
    console.log(`${r.participantId}  ${r.name}`);
    console.log(`  Registered: ${r.regDate ?? "unknown"} | PINT-SG: ${r.supportsPintSg ? "YES" : "no"} | SG BIS 3.0: ${r.supportsBis3Sg ? "YES" : "no"} | DocTypes: ${r.docTypes.length}`);
  }
}

function cmdStatus() {
  const { invoices } = loadRegister(DATA_DIR);
  if (!invoices.length) {
    console.log("No invoices in register yet.");
    return;
  }
  let receivable = 0;
  let open = 0;
  for (const inv of invoices) {
    console.log(
      `${inv.number.padEnd(15)} ${inv.client.padEnd(10)} issued ${inv.issued}  due ${inv.due}  ${inv.currency} ${money(inv.total).padStart(10)}  paid ${money(paidSum(inv)).padStart(10)}  ${invoiceState(inv)}`,
    );
    if (!inv.voided && outstanding(inv) > 0) {
      receivable += outstanding(inv);
      open++;
    }
  }
  console.log(`\nReceivable: SGD ${money(receivable)} across ${open} open invoice${open === 1 ? "" : "s"}.`);
}

function cmdPaid(a: ReturnType<typeof parseArgs>) {
  const reg = loadRegister(DATA_DIR);
  const inv = reg.invoices.find(i => i.number === a.pos[1]) ?? die(`No invoice "${a.pos[1]}"`);
  if (inv.voided) die(`${inv.number} is void`);
  const amount = Number(a.one("amount") ?? die("--amount is required"));
  const date = a.one("date") ?? die("--date YYYY-MM-DD is required");
  if (!(amount > 0) || !parseDateSg(date)) die("Invalid --amount or --date");
  const row = a.one("row");
  if (row && reg.invoices.some(i => i.payments.some(p => p.row === row))) die(`Bank row ${row} is already recorded`);
  inv.payments.push({ date, amount, ref: a.one("ref") ?? "", source: row ? "bank (manual)" : "manual", row });
  saveRegister(DATA_DIR, reg);
  console.log(`${inv.number}: recorded ${money(amount)} on ${date}. Now ${invoiceState(inv)}.`);
}

function cmdVoid(a: ReturnType<typeof parseArgs>) {
  const reg = loadRegister(DATA_DIR);
  const inv = reg.invoices.find(i => i.number === a.pos[1]) ?? die(`No invoice "${a.pos[1]}"`);
  if (inv.payments.length) die(`${inv.number} has payments recorded and cannot be voided`);
  inv.voided = { date: todaySgt(), reason: a.one("reason") ?? die("--reason is required") };
  saveRegister(DATA_DIR, reg);
  console.log(`${inv.number} is void.`);
}

function cmdReconcile(a: ReturnType<typeof parseArgs>) {
  const cfg = loadConfig(DATA_DIR);
  const reg = loadRegister(DATA_DIR);
  let files = a.pos.slice(1).map(f => resolve(f));
  if (!files.length) {
    const exportDir = join(DATA_DIR, "bank-exports");
    mkdirSync(exportDir, { recursive: true });
    files = readdirSync(exportDir).filter(f => f.toLowerCase().endsWith(".csv")).sort().map(f => join(exportDir, f));
    if (!files.length) die(`No CSV files found in ${exportDir}. Pass a CSV path or place exports there.`);
  }
  const seen = new Set<string>();
  const credits: BankCredit[] = [];
  for (const f of files) {
    const parsed = readBankCsv(f);
    for (const w of parsed.warnings) console.error(`warning: ${w}`);
    for (const c of parsed.credits) {
      if (!seen.has(c.row)) { seen.add(c.row); credits.push(c); }
    }
  }
  credits.sort((x, y) => x.date.localeCompare(y.date));
  const dryRun = a.has("dry-run");
  const res = matchCreditsToInvoices(cfg, reg.invoices, credits, { dryRun });
  if (res.recorded.length && !dryRun) saveRegister(DATA_DIR, reg);
  console.log(`Read ${credits.length} credits from ${files.length} file${files.length === 1 ? "" : "s"}.\n`);
  console.log(formatReconcileReport(res, dryRun));
}

const args = parseArgs(process.argv.slice(2));
try {
  switch (args.pos[0] ?? "help") {
    case "help":
    case "--help":
    case "-h":
      cmdHelp();
      break;
    case "init":
      cmdInit();
      break;
    case "qr":
      cmdQr(args);
      break;
    case "invoice":
      await cmdInvoice(args);
      break;
    case "render":
      await cmdRender(args);
      break;
    case "pint-xml":
      cmdPintXml(args);
      break;
    case "validate":
      cmdValidate(args);
      break;
    case "mcp":
      serve();
      break;
    case "peppol":
      await cmdPeppol(args);
      break;
    case "status":
      cmdStatus();
      break;
    case "paid":
      cmdPaid(args);
      break;
    case "void":
      cmdVoid(args);
      break;
    case "reconcile":
      cmdReconcile(args);
      break;
    default:
      die(`Unknown command "${args.pos[0]}". Run "sgpay help".`);
  }
} catch (e) {
  die((e as Error).message);
}
