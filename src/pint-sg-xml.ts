// UBL 2.1 / Peppol PINT-SG invoice generator for Singapore InvoiceNow.
// Send the output through an IMDA-accredited Access Point. This module does not transmit.

import { UNIT_CODES } from "./codelists.ts";
import { dec, fixed, plain, type Dec } from "./decimal.ts";
import { computeTotals, GST_CODES, isRealDate } from "./gst.ts";
import { invoiceUuid } from "./hash.ts";
import type { Config, Invoice, Line } from "./invoice-core.ts";
import { CUSTOMIZATION_ID, PROFILE_ID } from "./pint-sg-validate.ts";
import { cleanUen, requireUen } from "./uen.ts";
import { xmlEsc } from "./xml.ts";

export type Address = { street?: string; additional?: string; city?: string; postal_code?: string; country?: string };
export type Party = {
  name: string;
  uen: string;
  /** Override the Peppol participant, for example "0195:SGUEN202012345A". */
  peppol_id?: string;
  gst_number?: string;
  address: Address;
  email?: string;
};
export type InvoiceLineInput = {
  description: string;
  /** Extra detail under the headline. */
  details?: string;
  quantity: number | string;
  /** UN/ECE unit code. Default: EA. */
  unit?: string;
  unit_price: number | string;
  /** Default: SR when the seller has a GST number, NG otherwise. */
  gst_category?: string;
};
export type InvoiceInput = {
  invoice_number: string;
  issue_date: string;
  due_date?: string;
  payment_terms?: string;
  uuid?: string;
  note?: string;
  purchase_order?: string;
  buyer_reference?: string;
  seller: Party;
  buyer: Party;
  lines: InvoiceLineInput[];
  payment?: { paynow_uen?: string; bank_account?: string; account_name?: string; bank_name?: string; bank_code?: string; branch_code?: string; swift?: string };
};

const el = (name: string, value: string | undefined, attrs = ""): string =>
  value === undefined || value.trim() === "" ? "" : `<${name}${attrs}>${xmlEsc(value.trim())}</${name}>`;
const group = (name: string, ...kids: string[]): string => {
  const inner = kids.filter(Boolean).join("\n");
  return inner ? `<${name}>\n${inner.replace(/^/gm, "  ")}\n</${name}>` : "";
};

function endpoint(pt: Party, role: string): { scheme: string; id: string } {
  if (pt.peppol_id) {
    const m = pt.peppol_id.trim().match(/^(\d{4}):(\S+)$/);
    if (!m) throw new Error(`${role} peppol_id "${pt.peppol_id}" must look like 0195:SGUEN202012345A`);
    return { scheme: m[1], id: m[1] === "0195" ? m[2].toUpperCase() : m[2] };
  }
  return { scheme: "0195", id: `SGUEN${requireUen(pt.uen, `${role} UEN`)}` };
}

export function checkInvoiceInput(i: InvoiceInput): void {
  if (!i.invoice_number?.trim()) throw new Error("invoice_number is required");
  for (const k of ["issue_date", "due_date"] as const) {
    const v = i[k];
    if (v !== undefined && !isRealDate(v)) throw new Error(`${k} "${v}" must be a real date as YYYY-MM-DD`);
  }
  if (!i.issue_date) throw new Error("issue_date is required");
  if (i.due_date && i.due_date < i.issue_date) throw new Error(`due_date ${i.due_date} is before issue_date ${i.issue_date}`);
  for (const [role, pt] of [["seller", i.seller], ["buyer", i.buyer]] as const) {
    if (!pt?.name?.trim()) throw new Error(`${role}.name is required`);
    if (!pt.peppol_id || role === "seller") requireUen(pt.uen ?? "", `${role}.uen`);
    if (!pt.address) throw new Error(`${role}.address is required`);
    if (i.seller?.gst_number && (!pt.address.street?.trim() || !pt.address.postal_code?.trim())) {
      throw new Error(`${role}.address needs street and postal_code on a GST invoice`);
    }
  }
  i.lines?.forEach((l, n) => {
    if (!l.description?.trim()) throw new Error(`lines[${n}].description is required`);
    if (l.unit && !UNIT_CODES.has(l.unit)) throw new Error(`lines[${n}].unit "${l.unit}" is not a UN/ECE code. Use EA, H87 (piece), HUR (hour), DAY, MON, or KGM`);
  });
}

/** Build a PINT-SG invoice in SGD. Throws a clear error when the input cannot make a correct invoice. */
export function buildInvoiceXml(i: InvoiceInput): string {
  checkInvoiceInput(i);
  if (!i.purchase_order?.trim() && !i.buyer_reference?.trim()) {
    throw new Error("Give purchase_order or buyer_reference. PINT-SG requires one. If the buyer gave neither, use the name of the person who ordered.");
  }
  if (!i.due_date && !i.payment_terms?.trim()) throw new Error("Give due_date or payment_terms. PINT-SG requires one.");
  const gstNumber = i.seller.gst_number?.trim();
  const t = computeTotals(
    i.lines.map(l => ({ qty: l.quantity, unitPrice: l.unit_price, gst: l.gst_category })),
    { gstRegistered: !!gstNumber, date: i.issue_date },
  );
  const amt = (name: string, d: Dec) => el(name, fixed(d), ' currencyID="SGD"');
  const scheme = group("cac:TaxScheme", el("cbc:ID", "GST"));
  const category = (name: string, code: string, rate: number) => group(name, el("cbc:ID", code), el("cbc:Percent", String(rate)), scheme);

  const party = (wrapper: string, pt: Party, role: "seller" | "buyer") => {
    const ep = endpoint(pt, role);
    const a = pt.address;
    // An NG invoice must not show any GST number, so the buyer number appears only on a GST invoice.
    const gst = role === "seller" ? gstNumber : gstNumber ? pt.gst_number?.trim() : undefined;
    return group(wrapper, group("cac:Party",
      el("cbc:EndpointID", ep.id, ` schemeID="${xmlEsc(ep.scheme)}"`),
      group("cac:PartyName", el("cbc:Name", pt.name)),
      group("cac:PostalAddress",
        el("cbc:StreetName", a.street),
        el("cbc:AdditionalStreetName", a.additional),
        el("cbc:CityName", a.city ?? ((a.country ?? "SG") === "SG" ? "Singapore" : undefined)),
        el("cbc:PostalZone", a.postal_code),
        group("cac:Country", el("cbc:IdentificationCode", a.country ?? "SG"))),
      gst ? group("cac:PartyTaxScheme", el("cbc:CompanyID", gst), scheme) : "",
      group("cac:PartyLegalEntity", el("cbc:RegistrationName", pt.name), el("cbc:CompanyID", pt.uen ? cleanUen(pt.uen) : undefined)),
      pt.email ? group("cac:Contact", el("cbc:ElectronicMail", pt.email)) : "",
    ));
  };

  const pay = i.payment ?? {};
  const bank = pay.bank_account
    ? group("cac:PaymentMeans",
        el("cbc:PaymentMeansCode", "30", ' name="Bank transfer"'),
        el("cbc:PaymentID", i.invoice_number),
        group("cac:PayeeFinancialAccount",
          el("cbc:ID", pay.bank_account.replace(/[^A-Za-z0-9]/g, "")),
          el("cbc:Name", pay.account_name),
          pay.swift ? group("cac:FinancialInstitutionBranch", el("cbc:ID", pay.swift)) : ""))
    : "";
  const paynow = pay.paynow_uen
    ? group("cac:PaymentMeans",
        el("cbc:PaymentMeansCode", "Z02", ' name="PayNow"'),
        el("cbc:PaymentID", i.invoice_number),
        group("cac:PayeeFinancialAccount", el("cbc:ID", cleanUen(pay.paynow_uen))))
    : "";

  const lines = i.lines.map((l, n) => {
    const c = t.lines[n];
    return group("cac:InvoiceLine",
      el("cbc:ID", String(n + 1)),
      el("cbc:InvoicedQuantity", plain(dec(l.quantity)), ` unitCode="${xmlEsc(l.unit ?? "EA")}"`),
      amt("cbc:LineExtensionAmount", c.net),
      group("cac:Item", el("cbc:Description", l.details), el("cbc:Name", l.description), category("cac:ClassifiedTaxCategory", c.code, c.rate)),
      group("cac:Price", el("cbc:PriceAmount", priceText(dec(l.unit_price)), ' currencyID="SGD"')));
  });

  const body = [
    el("cbc:CustomizationID", CUSTOMIZATION_ID),
    el("cbc:ProfileID", PROFILE_ID),
    el("cbc:ID", i.invoice_number),
    el("cbc:UUID", i.uuid ?? invoiceUuid(cleanUen(i.seller.uen), i.invoice_number.trim())),
    el("cbc:IssueDate", i.issue_date),
    el("cbc:DueDate", i.due_date),
    el("cbc:InvoiceTypeCode", "380"),
    el("cbc:Note", i.note),
    el("cbc:DocumentCurrencyCode", "SGD"),
    el("cbc:BuyerReference", i.buyer_reference),
    i.purchase_order ? group("cac:OrderReference", el("cbc:ID", i.purchase_order)) : "",
    party("cac:AccountingSupplierParty", i.seller, "seller"),
    party("cac:AccountingCustomerParty", i.buyer, "buyer"),
    bank,
    paynow,
    i.payment_terms ? group("cac:PaymentTerms", el("cbc:Note", i.payment_terms)) : "",
    group("cac:TaxTotal", amt("cbc:TaxAmount", t.gst),
      ...t.groups.map(g => group("cac:TaxSubtotal", amt("cbc:TaxableAmount", g.taxable), amt("cbc:TaxAmount", g.tax), category("cac:TaxCategory", g.code, g.rate)))),
    group("cac:LegalMonetaryTotal",
      amt("cbc:LineExtensionAmount", t.withoutGst), amt("cbc:TaxExclusiveAmount", t.withoutGst),
      amt("cbc:TaxInclusiveAmount", t.payable), amt("cbc:PayableAmount", t.payable)),
    ...lines,
  ].filter(Boolean).join("\n").replace(/^/gm, "  ");

  return `<?xml version="1.0" encoding="UTF-8"?>
<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2"
         xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2"
         xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">
${body}
</Invoice>
`;
}

/** At least 2 decimals, and more only when the price needs them. */
function priceText(d: Dec): string {
  const t = plain(d);
  return (t.split(".")[1] ?? "").length >= 2 ? t : fixed(d);
}

/** Pull street and postcode out of free-form address lines. Never invents a postcode. */
function parseAddress(lines: string[] = []): Address {
  const postal = lines.join(" ").match(/\b(\d{6})\b/)?.[1];
  const streets = lines.map(s => s.replace(/,?\s*\bSingapore\b\s*\d{6}\b.*$/i, "").replace(/\b\d{6}\b/, "").trim()).filter(s => s && !/^singapore$/i.test(s));
  return { street: streets[0], additional: streets.slice(1).join(", ") || undefined, postal_code: postal, country: "SG" };
}

const splitDescription = (raw: string): { description: string; details?: string } => {
  const [head, ...rest] = raw.split(/\r?\n|\s+\|\s+/).map(x => x.trim()).filter(Boolean);
  return { description: head ?? raw, ...(rest.length ? { details: rest.join("; ") } : {}) };
};

/** Bridge from the CLI register (billing.json + register.json) to the generator input. */
export function invoiceInputFromRegister(cfg: Config, inv: Invoice): InvoiceInput {
  const c = cfg.clients[inv.client];
  if (!c) throw new Error(`Unknown client "${inv.client}"`);
  if (!c.uen) throw new Error(`Client "${inv.client}" needs a "uen" field in billing.json for PINT-SG XML`);
  if (inv.currency !== "SGD") throw new Error(`Only SGD invoices are supported. ${inv.number} is in ${inv.currency}`);
  const s = cfg.seller;
  if (s.gstRegistered && !s.gstNumber) throw new Error('seller.gstNumber is required in billing.json when "gstRegistered" is true');
  return {
    invoice_number: inv.number,
    issue_date: inv.issued,
    due_date: inv.due,
    uuid: inv.uuid,
    note: inv.note,
    purchase_order: inv.po,
    buyer_reference: inv.quote ?? c.attention ?? c.legalName,
    seller: { name: s.legalName, uen: s.uen, gst_number: s.gstRegistered ? s.gstNumber : undefined, address: parseAddress(s.address), email: s.email },
    buyer: { name: c.legalName, uen: c.uen, address: parseAddress(c.address) },
    lines: inv.lines.map(l => ({ ...splitDescription(l.description), quantity: l.qty, unit: l.unit, unit_price: l.unitPrice, gst_category: l.gst })),
    payment: { paynow_uen: cfg.paynow?.uen, bank_account: cfg.bank.accountNumber, account_name: cfg.bank.accountName, swift: cfg.bank.swift },
  };
}

export const buildPintSgInvoiceXml = (cfg: Config, inv: Invoice): string => buildInvoiceXml(invoiceInputFromRegister(cfg, inv));

/** Bridge from generator input to the A4 invoice template. */
export function registerFromInvoiceInput(i: InvoiceInput): { cfg: Config; inv: Invoice } {
  checkInvoiceInput(i);
  const gst = i.seller.gst_number?.trim();
  const lines: Line[] = i.lines.map(l => ({
    description: l.details ? `${l.description} | ${l.details.split(/;\s*/).join(" | ")}` : l.description,
    qty: Number(l.quantity),
    unitPrice: Number(l.unit_price),
    gst: l.gst_category,
    unit: l.unit,
  }));
  const t = computeTotals(lines, { gstRegistered: !!gst, date: i.issue_date });
  const addr = (a: Address) => [a.street, a.additional, [a.city ?? "Singapore", a.postal_code].filter(Boolean).join(" ")].filter((x): x is string => !!x);
  const p = i.payment ?? {};
  const cfg: Config = {
    seller: {
      legalName: i.seller.name, uen: cleanUen(i.seller.uen), address: addr(i.seller.address), email: i.seller.email ?? "",
      gstRegistered: !!gst, gstNumber: gst,
      gstNote: gst ? "" : `No GST is charged. ${i.seller.name} is not GST-registered.`,
    },
    bank: {
      accountName: p.account_name ?? i.seller.name, bankName: p.bank_name ?? "", accountNumber: p.bank_account ?? "", accountType: "SGD",
      bankCode: p.bank_code ?? "", branchCode: p.branch_code ?? "", swift: p.swift ?? "", currency: "SGD",
    },
    ...(p.paynow_uen ? { paynow: { uen: cleanUen(p.paynow_uen), name: i.seller.name } } : {}),
    defaults: { termsDays: 30, currency: "SGD", prefix: "INV" },
    clients: {
      buyer: { legalName: i.buyer.name, uen: i.buyer.uen ? cleanUen(i.buyer.uen) : undefined, address: addr(i.buyer.address), billingType: i.purchase_order ? "corporate" : "sme", matchNames: [i.buyer.name] },
    },
  };
  const inv: Invoice = {
    number: i.invoice_number.trim(), client: "buyer", issued: i.issue_date, due: i.due_date ?? i.issue_date, currency: "SGD",
    po: i.purchase_order, note: [i.payment_terms, i.note].filter(Boolean).join(" ") || undefined, lines, total: Number(fixed(t.payable)), payments: [],
  };
  return { cfg, inv };
}

export { GST_CODES };
