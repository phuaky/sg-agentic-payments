// MCP tool definitions for Singapore payments and InvoiceNow.
// Each tool is stateless and deterministic, except sg_peppol_lookup, which reads the live Peppol network.

import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fixed } from "./decimal.ts";
import { computeTotals, isRealDate, SALES_CODES } from "./gst.ts";
import { money, renderInvoiceHtml, whatsappPaymentSnippet } from "./invoice-core.ts";
import { buildPayNowPayload, decodePayNowPayload, encodeQrMatrix, qrMatrixToSvg } from "./paynow-qr.ts";
import { lookupPeppolByUen } from "./peppol-lookup.ts";
import { validatePintSg } from "./pint-sg-validate.ts";
import { buildInvoiceXml, registerFromInvoiceInput, type InvoiceInput } from "./pint-sg-xml.ts";
import { qrMatrixToPng } from "./qr-png.ts";
import { bankRowId, parseBankCsv, reconcile } from "./reconcile.ts";

type Json = Record<string, unknown>;
export type Schema = {
  type?: "object" | "array" | "string" | "number" | "integer" | "boolean";
  anyOf?: Schema[];
  description?: string;
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: boolean;
  items?: Schema;
  enum?: readonly string[];
  minItems?: number;
};
export type ToolContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
export type ToolResult = { content: ToolContent[]; structuredContent?: Json; isError?: boolean };
export type Tool = {
  name: string;
  title: string;
  description: string;
  inputSchema: Schema;
  outputSchema: Schema;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
  run: (args: Json) => ToolResult | Promise<ToolResult>;
};

// ---------- Schema helpers ----------

const str = (description?: string, e?: readonly string[]): Schema => ({ type: "string", ...(description ? { description } : {}), ...(e ? { enum: e } : {}) });
const bool = (description: string): Schema => ({ type: "boolean", description });
const numOrText = (description: string): Schema => ({ anyOf: [{ type: "number" }, { type: "string" }], description });
const obj = (properties: Record<string, Schema>, required: string[], description?: string): Schema => ({
  type: "object", properties, required, additionalProperties: false, ...(description ? { description } : {}),
});
const list = (items: Schema, description: string, minItems?: number): Schema => ({ type: "array", items, description, ...(minItems ? { minItems } : {}) });
const out = (properties: Record<string, Schema>, required: string[]): Schema => ({ type: "object", properties, required });

/** Check arguments against the schema. Returns a list of plain-language problems. */
export function schemaProblems(v: unknown, s: Schema, at = "arguments"): string[] {
  if (s.anyOf) return s.anyOf.some(x => !schemaProblems(v, x, at).length) ? [] : [`${at} must be ${s.anyOf.map(x => x.type).join(" or ")}`];
  const kind = Array.isArray(v) ? "array" : v === null ? "null" : typeof v;
  const want = s.type;
  if (want && !(kind === want || (want === "integer" && Number.isInteger(v)))) return [`${at} must be ${/^[aio]/.test(want) ? "an" : "a"} ${want}, not ${kind}`];
  if (s.enum && !s.enum.includes(v as string)) return [`${at} must be one of: ${s.enum.join(", ")}`];
  if (want === "array") {
    const a = v as unknown[];
    if (s.minItems && a.length < s.minItems) return [`${at} needs at least ${s.minItems} item${s.minItems === 1 ? "" : "s"}`];
    return a.flatMap((x, i) => (s.items ? schemaProblems(x, s.items, `${at}[${i}]`) : []));
  }
  if (want === "object") {
    const o = v as Json;
    const props = s.properties ?? {};
    const name = (k: string) => (at === "arguments" ? k : `${at}.${k}`);
    return [
      ...(s.required ?? []).filter(k => o[k] === undefined).map(k => `${name(k)} is required`),
      ...Object.entries(o).flatMap(([k, x]) =>
        Object.hasOwn(props, k) ? (x === undefined ? [] : schemaProblems(x, props[k], name(k)))
        : s.additionalProperties === false ? [`${name(k)} is not a known argument. Known: ${Object.keys(props).join(", ")}`] : []),
    ];
  }
  return [];
}

// ---------- Result helpers ----------

const ok = (data: Json, extra: ToolContent[] = []): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify(data, null, 2) }, ...extra],
  structuredContent: data,
});

const SAVE_AS = (ext: string): Schema => str(`Optional file name ending in ${ext}. Saves to the SGPAY_OUTPUT_DIR folder and returns the path instead of the content. Never overwrites.`);

function save(name: string, ext: string, body: string | Uint8Array): string {
  const dir = process.env.SGPAY_OUTPUT_DIR;
  if (!dir) throw new Error("save_as needs the SGPAY_OUTPUT_DIR environment variable on the MCP server");
  if (name !== basename(name) || !/^[A-Za-z0-9][\w. -]{0,120}$/.test(name) || !name.toLowerCase().endsWith(ext)) {
    throw new Error(`save_as must be a plain file name ending in ${ext}, without folders`);
  }
  const path = join(resolve(dir), name);
  mkdirSync(resolve(dir), { recursive: true });
  try {
    writeFileSync(path, body, { flag: "wx" });
  } catch (e) {
    if ((e as { code?: string }).code === "EEXIST") throw new Error(`${path} already exists. Use another save_as name.`);
    throw e;
  }
  return path;
}

function inputText(args: Json, key: string, pathKey: string, ext: string): string {
  const inline = args[key] as string | undefined;
  const path = args[pathKey] as string | undefined;
  if ((inline === undefined) === (path === undefined)) throw new Error(`Give ${key} or ${pathKey}, and not both`);
  if (inline !== undefined) return inline;
  if (!path!.toLowerCase().endsWith(ext)) throw new Error(`${pathKey} must end in ${ext}`);
  if (statSync(path!).size > 20_000_000) throw new Error(`${pathKey} is larger than 20 MB`);
  return readFileSync(path!, "utf8");
}

// ---------- Shared invoice schema ----------

const ADDRESS = obj(
  {
    street: str("Street and unit, for example 10 Example Road, #02-01"),
    additional: str("Second address line"),
    city: str("Default: Singapore"),
    postal_code: str("Six-digit postcode. Required on a GST invoice."),
    country: str("Two-letter country code. Default: SG"),
  },
  [],
);
const PARTY = (role: string, gst: string): Schema =>
  obj(
    {
      name: str(`${role} legal name`),
      uen: str(`${role} Singapore UEN, for example 202012345A`),
      gst_number: str(gst),
      peppol_id: str("Override the Peppol ID, for example 0195:SGUEN202012345A. Default: built from the UEN."),
      address: ADDRESS,
      email: str("Billing email"),
    },
    ["name", "uen", "address"],
  );
const INVOICE: Record<string, Schema> = {
  invoice_number: str("Invoice number. At most 25 characters if you use PayNow."),
  issue_date: str("YYYY-MM-DD"),
  due_date: str("YYYY-MM-DD"),
  payment_terms: str("For example: 30 days"),
  purchase_order: str("The buyer's PO number"),
  buyer_reference: str("Buyer reference or contact name. Required for InvoiceNow when there is no PO."),
  note: str("Free-text note"),
  uuid: str("Invoice UUID. Default: derived from the seller UEN and invoice number, so it never changes."),
  seller: PARTY("Seller", "Seller GST registration number. Leave out if the seller is not GST-registered."),
  buyer: PARTY("Buyer", "Buyer GST registration number, if known"),
  lines: list(
    obj(
      {
        description: str("Short headline"),
        details: str("Extra detail. Separate points with a semicolon."),
        quantity: numOrText("Quantity, for example 12 or \"3.5\""),
        unit: str("UN/ECE unit code. EA (each), H87 (piece), HUR (hour), DAY, MON, KGM. Default: EA"),
        unit_price: numOrText("Unit price in SGD without GST"),
        gst_category: str("Default: SR (9%) if the seller is GST-registered, NG otherwise", SALES_CODES),
      },
      ["description", "quantity", "unit_price"],
    ),
    "Invoice lines",
    1,
  ),
  payment: obj(
    {
      paynow_uen: str("UEN registered for PayNow Corporate"),
      bank_name: str("For example: Example Bank"),
      bank_account: str("Bank account number"),
      account_name: str("Bank account name"),
      bank_code: str("Bank code"),
      branch_code: str("Branch code"),
      swift: str("SWIFT / BIC"),
    },
    [],
    "How the buyer pays",
  ),
};
const INVOICE_REQUIRED = ["invoice_number", "issue_date", "seller", "buyer", "lines"];

const totalsOf = (i: InvoiceInput) => {
  const t = computeTotals(i.lines.map(l => ({ qty: l.quantity, unitPrice: l.unit_price, gst: l.gst_category })), {
    gstRegistered: !!i.seller.gst_number?.trim(),
    date: i.issue_date,
  });
  return {
    currency: "SGD",
    without_gst: fixed(t.withoutGst),
    gst: fixed(t.gst),
    payable: fixed(t.payable),
    by_gst_category: t.groups.map(g => ({ category: g.code, rate_percent: g.rate, taxable: fixed(g.taxable), gst: fixed(g.tax) })),
  };
};
const VALIDATION_OUT: Record<string, Schema> = {
  valid: bool("True when there are no errors"),
  passes_peppol_rules: bool("True when no UBL or official Peppol rule failed"),
  spec: str("Specification version"),
  errors: { type: "integer" },
  warnings: { type: "integer" },
  diagnostics: { type: "array", items: { type: "object" } },
};
const validation = (xml: string) => {
  const r = validatePintSg(xml);
  return {
    report: r,
    data: { valid: r.valid, passes_peppol_rules: r.passesPeppolRules, spec: r.spec, errors: r.errors, warnings: r.warnings, diagnostics: r.diagnostics },
  };
};

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const MAY_SAVE = { ...READ, readOnlyHint: false };

// ---------- Tools ----------

export const TOOLS: Tool[] = [
  {
    name: "sg_paynow_qr",
    title: "PayNow QR code",
    description:
      "Make a Singapore PayNow QR code with no gateway fee. Give a company UEN or a Singapore mobile number. With an amount and a reference, both are locked in the code. Returns the EMVCo payload (with CRC16 checksum), its decoded fields, and an SVG image. This does not move money: the payer scans and approves in a bank app. Check the UEN with the user before you share the code.",
    inputSchema: obj(
      {
        uen: str("Company UEN registered for PayNow Corporate"),
        mobile: str("Singapore mobile number, for example +6591234567"),
        name: str("Payee name shown to the payer. Cut to 25 characters."),
        amount: numOrText("Amount in SGD, for example 2500 or \"2500.00\". Leave out to let the payer type it."),
        reference: str("Invoice number or reference, at most 25 characters"),
        editable: bool("Let the payer change the amount. Default: false when there is an amount."),
        expiry: str("Last valid date as YYYYMMDD"),
        format: str("svg (default) or png. png adds an image block.", ["svg", "png"]),
        save_as: SAVE_AS(".svg or .png"),
      },
      ["name"],
    ),
    outputSchema: out({ payload: str("EMVCo payload"), decoded: { type: "object" }, svg: str("SVG image"), saved_to: str("File path") }, ["payload", "decoded"]),
    annotations: MAY_SAVE,
    run: a => {
      let amount: number | undefined;
      if (a.amount !== undefined) {
        const raw = String(a.amount).trim();
        if (!/^\d+(\.\d{1,2})?$/.test(raw)) throw new Error(`amount "${raw}" must be a plain SGD amount such as 2500 or 2500.00`);
        amount = Number(raw);
      }
      const payload = buildPayNowPayload({
        uen: a.uen as string | undefined,
        mobile: a.mobile as string | undefined,
        merchantName: a.name as string,
        amount,
        ref: a.reference as string | undefined,
        editable: a.editable as boolean | undefined,
        expiry: a.expiry as string | undefined,
      });
      const matrix = encodeQrMatrix(payload);
      const { fields: _fields, crcOk, ...decoded } = decodePayNowPayload(payload);
      const base = { payload, decoded: { ...decoded, crc_ok: crcOk } };
      const format = (a.format as string | undefined) ?? (String(a.save_as ?? "").toLowerCase().endsWith(".png") ? "png" : "svg");
      const svg = qrMatrixToSvg(matrix, { quietZone: 4, sizePx: 320 });
      const png = format === "png" ? qrMatrixToPng(matrix, { scale: 8, quietZone: 4 }) : null;
      const image: ToolContent[] = png ? [{ type: "image", data: png.toString("base64"), mimeType: "image/png" }] : [];
      if (a.save_as) return ok({ ...base, saved_to: save(a.save_as as string, `.${format}`, png ?? svg) }, image);
      return ok(png ? base : { ...base, svg }, image);
    },
  },
  {
    name: "sg_peppol_lookup",
    title: "Peppol / InvoiceNow lookup",
    description:
      "Check on the live Peppol network if a Singapore company (by UEN) can receive InvoiceNow e-invoices. Uses the official DNS (SML) and SMP lookup. Use it before you send an invoice to a company. A network failure is an error, never a 'not registered' answer.",
    inputSchema: obj({ uen: str("Singapore UEN, for example 202012345A") }, ["uen"]),
    outputSchema: out(
      {
        uen: str(), participantId: str("Peppol participant ID"), registered: bool("On the Peppol network"),
        acceptsPintSg: bool("Can receive a PINT-SG invoice"), acceptsSgBis3: bool("Can receive an SG BIS 3.0 invoice"),
        acceptsPintSgCreditNote: bool("Can receive a PINT-SG credit note"), documentTypes: { type: "array", items: { type: "string" } },
        source: str("live, or fixture in offline mode"), advice: str("Next step"),
      },
      ["uen", "participantId", "registered", "acceptsPintSg", "source", "advice"],
    ),
    annotations: { ...READ, openWorldHint: true },
    run: async a => {
      const r = await lookupPeppolByUen(a.uen as string);
      const advice = !r.registered
        ? "Not on the Peppol network. Send a PDF invoice instead."
        : r.acceptsPintSg
          ? "Registered. Send a PINT-SG invoice through your Access Point."
          : r.acceptsSgBis3
            ? "Registered for the older SG BIS 3.0 format only. Ask your Access Point before you send PINT-SG."
            : "Registered, but not for Singapore invoices. Send a PDF invoice instead.";
      return ok({ ...r, advice });
    },
  },
  {
    name: "sg_invoicenow_generate",
    title: "Generate InvoiceNow XML",
    description:
      "Build a PINT-SG (UBL 2.1) e-invoice XML in SGD for Singapore InvoiceNow. GST is exact to the cent. The result is validated before it is returned. This does not transmit: an IMDA-accredited Access Point must send it. Never invent a UEN, address, or PO number: ask the user.",
    inputSchema: obj({ ...INVOICE, save_as: SAVE_AS(".xml") }, INVOICE_REQUIRED),
    outputSchema: out({ xml: str("PINT-SG XML"), saved_to: str("File path"), totals: { type: "object" }, validation: { type: "object" } }, ["totals", "validation"]),
    annotations: MAY_SAVE,
    run: a => {
      const { save_as, ...input } = a;
      const inv = input as unknown as InvoiceInput;
      const xml = buildInvoiceXml(inv);
      const v = validation(xml).data;
      const base = { totals: totalsOf(inv), validation: v };
      return ok(save_as ? { saved_to: save(save_as as string, ".xml", xml), ...base } : { xml, ...base });
    },
  },
  {
    name: "sg_invoicenow_validate",
    title: "Validate InvoiceNow XML",
    description:
      "Check any UBL 2.1 / PINT-SG invoice or credit note XML against the Singapore InvoiceNow rules. Deterministic: same file, same answer. Each finding has the official rule ID, the line number, what was found, what was expected, and how to fix it. An Access Point still makes the final check.",
    inputSchema: obj({ xml: str("The XML text"), xml_path: str("Path to a local .xml file, instead of xml") }, []),
    outputSchema: out({ ...VALIDATION_OUT, document_type: str(), invoice_number: str(), totals: { type: "object" } }, ["valid", "passes_peppol_rules", "spec", "errors", "warnings", "diagnostics"]),
    annotations: READ,
    run: a => {
      const { report, data } = validation(inputText(a, "xml", "xml_path", ".xml"));
      return ok({
        ...data,
        ...(report.documentType ? { document_type: report.documentType } : {}),
        ...(report.invoiceNumber ? { invoice_number: report.invoiceNumber } : {}),
        ...(report.totals ? { totals: report.totals } : {}),
      });
    },
  },
  {
    name: "sg_invoice_html",
    title: "A4 invoice with PayNow QR",
    description:
      "Make a clean single-page A4 invoice as self-contained HTML, with a PayNow QR code that locks the amount and the invoice number. Shows TAX INVOICE, the GST number, and GST 9% when the seller is GST-registered. Use draft: true until the user confirms the invoice: a draft has a watermark and no live QR. Print to PDF from any browser.",
    inputSchema: obj({ ...INVOICE, draft: bool("Watermark and no live QR. Default: false."), save_as: SAVE_AS(".html") }, [...INVOICE_REQUIRED, "due_date"]),
    outputSchema: out({ html: str("A4 invoice"), saved_to: str("File path"), totals: { type: "object" }, payment_message: str("Text to paste into WhatsApp or email") }, ["totals"]),
    annotations: MAY_SAVE,
    run: a => {
      const { save_as, draft, ...input } = a;
      const inv = input as unknown as InvoiceInput;
      const p = inv.payment ?? {};
      if (!draft && !p.paynow_uen && !p.bank_account) throw new Error("payment needs paynow_uen or bank_account, so that the buyer can pay");
      const reg = registerFromInvoiceInput(inv);
      const html = renderInvoiceHtml(reg.cfg, reg.inv, draft === true);
      const base = { totals: totalsOf(inv), ...(draft ? {} : { payment_message: whatsappPaymentSnippet(reg.cfg, reg.inv) }) };
      return ok(save_as ? { saved_to: save(save_as as string, ".html", html), ...base } : { html, ...base });
    },
  },
  {
    name: "sg_bank_reconcile",
    title: "Reconcile bank credits",
    description:
      "Match money in from a Singapore bank CSV export (OCBC, DBS, UOB, and similar) to open invoices. Deterministic: a credit matches only when the amount is exact and the bank text names the invoice, the PO, or the payer. Part payments, overpayments, and unclear rows go to needs_review. Changes nothing. Ask the user to confirm before you record a payment.",
    inputSchema: obj(
      {
        csv: str("The CSV text"),
        csv_path: str("Path to a local .csv file, instead of csv"),
        invoices: list(
          obj(
            {
              number: str("Invoice number"),
              amount_due: numOrText("Amount still due in SGD, including GST"),
              issue_date: str("YYYY-MM-DD. Credits more than 14 days earlier are ignored."),
              purchase_order: str("PO number"),
              payer_names: list({ type: "string" }, "Names that the payer uses on bank transfers"),
            },
            ["number", "amount_due"],
          ),
          "Open invoices",
          1,
        ),
        recorded_rows: list({ type: "string" }, "Row IDs from earlier runs that are already recorded"),
      },
      ["invoices"],
    ),
    outputSchema: out(
      { summary: { type: "object" }, matched: { type: "array" }, needs_review: { type: "array" }, unmatched_credits: { type: "array" }, still_open: { type: "array" }, warnings: { type: "array" } },
      ["summary", "matched", "needs_review", "unmatched_credits", "still_open", "warnings"],
    ),
    annotations: READ,
    run: a => {
      const csv = inputText(a, "csv", "csv_path", ".csv");
      const items = (a.invoices as Json[]).map((i, n) => {
        const raw = String(i.amount_due).trim();
        if (!/^\d+(\.\d{1,2})?$/.test(raw) || Number(raw) <= 0) throw new Error(`invoices[${n}].amount_due "${raw}" must be a positive SGD amount`);
        if (i.issue_date !== undefined && !isRealDate(i.issue_date as string)) throw new Error(`invoices[${n}].issue_date must be YYYY-MM-DD`);
        return {
          number: i.number as string,
          outstanding: Number(raw),
          issued: i.issue_date as string | undefined,
          po: i.purchase_order as string | undefined,
          names: (i.payer_names as string[] | undefined) ?? [],
        };
      });
      const dup = items.find((x, n) => items.findIndex(y => y.number === x.number) !== n);
      if (dup) throw new Error(`Invoice ${dup.number} is listed twice`);
      const parsed = parseBankCsv(csv, a.csv_path ? basename(a.csv_path as string) : "statement.csv", bankRowId);
      const skip = new Set((a.recorded_rows as string[] | undefined) ?? []);
      const credits = parsed.credits.filter(c => !skip.has(c.row));
      const r = reconcile(items, credits);
      const view = (c: (typeof credits)[number]) => ({
        date: c.date,
        amount: c.amount.toFixed(2),
        bank_text: c.text,
        ...(c.reference ? { reference: c.reference } : {}),
        row: c.row,
      });
      const done = new Set(r.matched.map(m => m.number));
      const open = items.filter(i => !done.has(i.number));
      return ok({
        summary: {
          bank_format: parsed.format,
          credits_read: credits.length,
          matched: r.matched.length,
          matched_total: money(r.matched.reduce((x, m) => x + m.credit.amount, 0)),
          needs_review: r.review.length,
          unmatched_credits: r.unmatched.length,
          still_open: open.length,
        },
        matched: r.matched.map(m => ({ invoice: m.number, ...view(m.credit), reason: m.reason })),
        needs_review: r.review.map(v => ({ ...view(v.credit), candidates: v.candidates.map(c => ({ invoice: c.number, amount_due: c.outstanding.toFixed(2), why: c.why })), ...(v.note ? { note: v.note } : {}) })),
        unmatched_credits: r.unmatched.map(view),
        still_open: open.map(i => ({ invoice: i.number, amount_due: i.outstanding.toFixed(2) })),
        warnings: parsed.warnings,
      });
    },
  },
];

/** Run one tool. Bad arguments and tool failures come back as isError, so that the model can correct itself. */
export async function callTool(name: string, args: unknown): Promise<ToolResult> {
  const tool = TOOLS.find(t => t.name === name);
  if (!tool) throw new Error(`Unknown tool "${name}"`);
  const problems = schemaProblems(args ?? {}, tool.inputSchema);
  if (problems.length) return { content: [{ type: "text", text: `Invalid arguments for ${name}:\n- ${problems.join("\n- ")}` }], isError: true };
  try {
    return await tool.run((args ?? {}) as Json);
  } catch (e) {
    return { content: [{ type: "text", text: `${name} failed: ${(e as Error).message}` }], isError: true };
  }
}
