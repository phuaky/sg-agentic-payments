// PINT-SG / InvoiceNow generator and validator. Each case breaks one thing in a valid invoice
// and names the rule that must catch it.
// The wider check, against the official Peppol schematron, is scripts/crosscheck-official.mjs.

import { describe, expect, test } from "bun:test";
import { buildInvoiceXml, type InvoiceInput } from "../src/pint-sg-xml.ts";
import { COVERED_PEPPOL_IDS, CUSTOMIZATION_ID, formatValidationReport, PROFILE_ID, RULES, validatePintSg } from "../src/pint-sg-validate.ts";
import { SAMPLE_INVOICE } from "../src/samples.ts";

const XML = buildInvoiceXml(SAMPLE_INVOICE);
const rules = (xml: string) => validatePintSg(xml).diagnostics.map(d => d.rule);
const swap = (a: string | RegExp, b: string, xml = XML): string => {
  const out = xml.replace(a, b);
  if (out === xml) throw new Error(`Nothing to replace: ${a}`);
  return out;
};
/** The same sample from a seller that is not GST-registered. */
const { gst_number: _gst, ...PLAIN_SELLER } = SAMPLE_INVOICE.seller;
const NO_GST: InvoiceInput = { ...SAMPLE_INVOICE, seller: PLAIN_SELLER };

describe("generator output is valid", () => {
  const cases: Record<string, InvoiceInput> = {
    "GST invoice": SAMPLE_INVOICE,
    "seller not GST-registered": NO_GST,
    "mixed GST categories": {
      ...SAMPLE_INVOICE,
      lines: [
        { description: "Local", quantity: 3, unit_price: "33.33" },
        { description: "Export", quantity: 1, unit_price: "0.005", gst_category: "ZR" },
        { description: "Exempt", quantity: 2, unit_price: 10, gst_category: "ES33" },
        { description: "Return", quantity: -1, unit_price: "12.50" },
      ],
    },
    "special characters": { ...SAMPLE_INVOICE, lines: [{ description: `A < B & "C" 'D' > E é 多谢`, quantity: 1, unit_price: 1 }] },
    "no PO, buyer reference only": { ...SAMPLE_INVOICE, purchase_order: undefined, buyer_reference: "Accounts Payable" },
  };
  for (const [name, input] of Object.entries(cases)) {
    test(name, () => expect(formatValidationReport(validatePintSg(buildInvoiceXml(input)))).toStartWith("PASS"));
  }

  test("identifiers, exact GST, and a stable UUID", () => {
    expect(XML).toContain(`<cbc:CustomizationID>${CUSTOMIZATION_ID}</cbc:CustomizationID>`);
    expect(XML).toContain(`<cbc:ProfileID>${PROFILE_ID}</cbc:ProfileID>`);
    expect(XML).toContain('<cbc:EndpointID schemeID="0195">SGUEN202000000A</cbc:EndpointID>');
    expect(validatePintSg(XML).totals).toEqual({ currency: "SGD", withoutGst: "2202.00", gst: "198.18", withGst: "2400.18", payable: "2400.18" });
    expect(buildInvoiceXml(SAMPLE_INVOICE)).toBe(XML);
    expect(buildInvoiceXml({ ...SAMPLE_INVOICE, invoice_number: "INV-X" }).match(/<cbc:UUID>(.*)</)![1]).not.toBe(XML.match(/<cbc:UUID>(.*)</)![1]);
  });

  test("the old GST rate applies to an old invoice date", () => {
    const old = { ...SAMPLE_INVOICE, issue_date: "2023-06-01", due_date: "2023-07-01" };
    expect(buildInvoiceXml(old)).toContain("<cbc:Percent>8</cbc:Percent>");
    expect(validatePintSg(buildInvoiceXml(old)).valid).toBe(true);
  });
});

describe("generator refuses bad input", () => {
  const line = SAMPLE_INVOICE.lines[0];
  const cases: Array<[string, Partial<InvoiceInput>, string]> = [
    ["impossible date", { issue_date: "2026-02-30" }, "real date"],
    ["due before issue", { due_date: "2026-01-01" }, "before issue_date"],
    ["bad UEN", { buyer: { ...SAMPLE_INVOICE.buyer, uen: "12345" } }, "UEN"],
    ["no postcode on a GST invoice", { buyer: { ...SAMPLE_INVOICE.buyer, address: { street: "2 Sample Street" } } }, "postal_code"],
    ["unknown GST code", { lines: [{ ...line, gst_category: "S" }] }, "not supported"],
    ["ES is not a PINT-SG code", { lines: [{ ...line, gst_category: "ES" }] }, "ES33 or ESN33"],
    ["NG from a GST-registered seller", { lines: [{ ...line, gst_category: "NG" }] }, "NG is only for"],
    ["SR from a seller without a GST number", { seller: PLAIN_SELLER, lines: [{ ...line, gst_category: "SR" }] }, "NG"],
    ["unknown unit", { lines: [{ ...line, unit: "PCS" }] }, "PCS"],
    ["negative price", { lines: [{ ...line, unit_price: -1 }] }, "negative"],
    ["no lines", { lines: [] }, "line"],
    ["no PO and no buyer reference", { purchase_order: undefined }, "purchase_order"],
  ];
  for (const [name, patch, why] of cases) test(name, () => expect(() => buildInvoiceXml({ ...SAMPLE_INVOICE, ...patch })).toThrow(why));
});

describe("validator finds one broken thing", () => {
  const cut = (tag: string) => swap(new RegExp(`\\s*<${tag}[ >][\\s\\S]*?</${tag}>`), "");
  const cases: Array<[string, string, string]> = [
    // Header
    ["wrong CustomizationID", swap(CUSTOMIZATION_ID, "urn:cen.eu:en16931:2017"), "PEPPOL-EN16931-R004-SG"],
    ["missing ProfileID", cut("cbc:ProfileID"), "PEPPOL-EN16931-R007-SG"],
    ["missing issue date (BT-2)", cut("cbc:IssueDate"), "ibr-003"],
    ["missing type code (BT-3)", cut("cbc:InvoiceTypeCode"), "ibr-004"],
    ["bad type code", swap("<cbc:InvoiceTypeCode>380", "<cbc:InvoiceTypeCode>999"), "ibr-cl-01"],
    ["missing currency (BT-5)", cut("cbc:DocumentCurrencyCode"), "ibr-005"],
    ["GST invoice in USD without SGD totals", XML.replaceAll("SGD", "USD"), "BR-113-GST-SG"],
    ["impossible date", swap("2026-12-11", "2026-02-30"), "ibr-073"],
    ["no PO and no buyer reference (BT-10, BT-13)", cut("cac:OrderReference"), "PEPPOL-EN16931-R003-SG"],
    ["no due date (BT-9)", cut("cbc:DueDate"), "BR-CO-25-SG"],
    ["missing UUID", cut("cbc:UUID"), "BR-108-GST-SG"],
    ["empty element", swap(/<cbc:DueDate>.*?</, "<cbc:DueDate><"), "ibr-079"],
    // Parties
    ["scheme is not 0195", swap('schemeID="0195">SGUEN201500000C', 'schemeID="0088">SGUEN201500000C'), "SGPAY-SCHEME"],
    ["bare UEN as the Peppol ID", swap(">SGUEN201500000C<", ">201500000C<"), "SGPAY-UEN"],
    ["malformed UEN", swap(">SGUEN201500000C<", ">SGUEN2015C<"), "SGPAY-UEN"],
    ["buyer is the seller", swap(">SGUEN201500000C<", ">SGUEN202000000A<"), "SGPAY-SELF"],
    ["missing GST number (BT-31)", cut("cac:PartyTaxScheme"), "BR-105-GST-SG"],
    ["missing seller name (BT-27)", cut("cbc:RegistrationName"), "ibr-006"],
    ["missing postcode (BT-38)", cut("cbc:PostalZone"), "BR-106-GST-SG"],
    ["unknown country", swap("<cbc:IdentificationCode>SG", "<cbc:IdentificationCode>ZZ"), "ibr-cl-14"],
    // GST
    ["GST code ES", XML.replaceAll("<cbc:ID>SR</cbc:ID>", "<cbc:ID>ES</cbc:ID>"), "BR-CL-18-GST-SG"],
    ["8% on a 2026 invoice", XML.replaceAll("<cbc:Percent>9<", "<cbc:Percent>8<"), "SGPAY-GST-RATE"],
    ["GST is one cent wrong", XML.replaceAll(">198.18<", ">198.19<").replaceAll(">2400.18<", ">2400.19<"), "SGPAY-GST-EXACT"],
    ["GST total is not the breakdown", swap('<cbc:TaxAmount currencyID="SGD">198.18', '<cbc:TaxAmount currencyID="SGD">198.17'), "BR-CO-14-GST-SG"],
    ["tax scheme is VAT", XML.replaceAll("<cbc:ID>GST</cbc:ID>", "<cbc:ID>VAT</cbc:ID>"), "BR-CO-04-GST-SG"],
    // Totals
    ["sum of lines (BT-106)", swap(/(<cac:LegalMonetaryTotal>\s*<cbc:LineExtensionAmount currencyID="SGD">)2202.00/, "$12202.10"), "ibr-co-10"],
    ["total without GST (BT-109)", swap(/(TaxExclusiveAmount currencyID="SGD">)2202.00/, "$12201.00"), "ibr-co-13"],
    ["total with GST (BT-112)", swap(/(TaxInclusiveAmount currencyID="SGD">)2400.18/, "$12400.00"), "BR-CO-15-GST-SG"],
    ["missing amount due (BT-115)", cut("cbc:PayableAmount"), "ibr-015"],
    ["wrong amount due (BT-115)", swap(/(PayableAmount currencyID="SGD">)2400.18/, "$12400.17"), "ibr-co-16"],
    ["three decimals", swap(/(PayableAmount currencyID="SGD">)2400.18/, "$12400.180"), "BR-DEC"],
    ["a line in another currency", swap(/(<cbc:PriceAmount currencyID=")SGD/, "$1USD"), "ibr-126"],
    ["comma in an amount", swap(/(PayableAmount currencyID="SGD">)2400.18/, "$12,400.18"), "UBL-TYPE"],
    // Lines
    ["line amount (BT-131)", swap(/(<cbc:InvoicedQuantity unitCode="H87">)12</, "$113<"), "PEPPOL-EN16931-R120-SG"],
    ["unknown unit", swap('unitCode="H87"', 'unitCode="PCS"'), "ibr-cl-23"],
    ["missing item name (BT-153)", swap("<cbc:Name>Conveyor sensor kit</cbc:Name>", ""), "ibr-025"],
    // Payment
    ["unknown payment code", swap(">Z02<", ">99<"), "BR-CL-16-SG"],
    // Structure
    ["not XML", "hello", "XML-WF"],
    ["unclosed tag", swap("</cac:Item>", ""), "XML-WF"],
    ["DOCTYPE (XXE)", `<!DOCTYPE a [<!ENTITY x SYSTEM "file:///etc/passwd">]>` + XML.replace(/<\?xml.*?\?>/, ""), "XML-WF"],
    ["wrong root", `<Order xmlns="urn:oasis:names:specification:ubl:schema:xsd:Order-2"/>`, "UBL-ROOT"],
    ["unknown element", swap("<cbc:DueDate>", "<cbc:Wrong>1</cbc:Wrong><cbc:DueDate>"), "UBL-ELEMENT"],
    ["wrong order", swap(/(<cbc:ID>INV-2026-0042<\/cbc:ID>)(\s*)(<cbc:UUID>.*?<\/cbc:UUID>)/, "$3$2$1"), "UBL-ORDER"],
    ["invoice number twice", swap("<cbc:ID>INV-2026-0042</cbc:ID>", "<cbc:ID>1</cbc:ID><cbc:ID>2</cbc:ID>"), "UBL-REPEAT"],
  ];
  for (const [name, xml, rule] of cases) {
    test(`${rule}: ${name}`, () => {
      const r = validatePintSg(xml);
      expect(r.diagnostics.map(d => d.rule)).toContain(rule);
      expect(r.valid).toBe(false);
      const d = r.diagnostics.find(x => x.rule === rule)!;
      expect(d.line).toBeGreaterThan(0);
      expect(d.message.length).toBeGreaterThan(5);
      expect(d.fix.length).toBeGreaterThan(5);
    });
  }

  test("NG: a seller that is not registered cannot charge GST", () => {
    const xml = buildInvoiceXml(NO_GST);
    expect(rules(xml)).toEqual([]);
    expect(rules(swap(/(<cbc:TaxAmount currencyID="SGD">)0.00/g, "$110.00", xml))).toContain("BR-NG-09-GST-SG");
  });

  test("ES gives a hint, and the line points at the bad element", () => {
    const xml = XML.replaceAll("<cbc:ID>SR</cbc:ID>", "<cbc:ID>ES</cbc:ID>");
    const d = validatePintSg(xml).diagnostics.find(x => x.rule === "BR-CL-18-GST-SG")!;
    expect(`${d.fix} ${d.expected ?? ""}`).toContain("ES33");
    expect(xml.split("\n")[d.line - 1]).toContain("ES");
  });

  test("a different namespace prefix is still valid", () => {
    const xml = XML.replaceAll("cbc:", "b:").replaceAll("cac:", "a:").replace("xmlns:cbc=", "xmlns:b=").replace("xmlns:cac=", "xmlns:a=");
    expect(rules(xml)).toEqual([]);
  });

  test("hostile input returns quickly and never throws", () => {
    for (const x of ["", " ", "<", "<a", "\u0000", "<a>".repeat(5000), "&".repeat(10000), `<a b="${"x".repeat(100000)}`, "<!--".repeat(1000)]) {
      const t = performance.now();
      expect(validatePintSg(x).valid).toBe(false);
      expect(performance.now() - t).toBeLessThan(2000);
    }
  });
});

test("the rule book is complete", () => {
  expect(Object.keys(RULES).length).toBeGreaterThanOrEqual(140);
  expect(COVERED_PEPPOL_IDS.size).toBeGreaterThanOrEqual(200);
  for (const r of Object.values(RULES)) {
    expect(r.title).toEndWith(".");
    expect(r.fix.length).toBeGreaterThan(5);
  }
});
