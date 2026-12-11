// Deterministic PINT-SG (Singapore InvoiceNow) validator for UBL 2.1 invoices and credit notes.
//
// Three rule sources:
//   peppol  Official rules from Peppol PINT-SG 1.4.1 (8 June 2026). IDs match the official schematron.
//   ubl     UBL 2.1 schema structure: required children, order, cardinality, data types.
//   sgpay   Stricter local checks that the official rules do not make (exact GST cents, GST rate, UEN shape).
//
// Runs in Bun, Node, and the browser. No network, no AI, no dependencies.

import {
  ALLOWANCE_REASONS, CHARGE_REASONS, COUNTRIES, CREDIT_NOTE_TYPES, CURRENCIES,
  EAS_SCHEMES, ICD_SCHEMES, INVOICE_TYPES, PAYMENT_MEANS, UNIT_CODES,
} from "./codelists.ts";
import { abs, add, cmp, eq, fixed, mul, parseDec, percentOf, plain, round, sub, sum, ZERO, type Dec } from "./decimal.ts";
import { GST_CODES, gstRateOn, isRealDate } from "./gst.ts";
import { UBL_SEQUENCES } from "./ubl-schema.ts";
import { uenKind } from "./uen.ts";
import { all, descendants, first, norm, parseXml, pathOf, textOf, XmlError, type XmlNode } from "./xml.ts";

export const SPEC = "Peppol PINT-SG 1.4.1 (2026-06-08)";
export const CUSTOMIZATION_ID = "urn:peppol:pint:billing-1@sg-1";
export const PROFILE_ID = "urn:peppol:bis:billing";

export type Source = "peppol" | "ubl" | "sgpay";
export type Severity = "error" | "warning";

type Rule = {
  source: Source;
  severity: Severity;
  /** Business term in the Peppol model. */
  term: string;
  title: string;
  fix: string;
  /** Other official IDs that state the same rule. */
  also?: string[];
};

const p = (term: string, title: string, fix: string, also?: string[], severity: Severity = "error"): Rule => ({
  source: "peppol", severity, term, title, fix, also,
});
const u = (term: string, title: string, fix: string): Rule => ({ source: "ubl", severity: "error", term, title, fix });
const s = (term: string, title: string, fix: string, severity: Severity = "error"): Rule => ({
  source: "sgpay", severity, term, title, fix,
});

const GST_REGISTERED_CODES = new Set(["SR", "SRCA-S", "SRCA-C", "ZR", "SRRC", "SROVR-RS", "SROVR-LVG", "SRLVG", "NA"]);
const CODE_HINT: Record<string, string> = {
  ES: "ES33 (regulation 33 exempt supply) or ESN33 (other exempt supply)",
  E: "ES33 or ESN33", S: "SR", Z: "ZR", O: "OS, or NG if the seller is not GST-registered", G: "ZR",
  "TX": "SR (TX is an input-tax code for purchases)", AE: "SRRC or SRCA-S",
};
const UNIT_HINT: Record<string, string> = {
  PCS: "H87 (piece)", PC: "H87 (piece)", PIECE: "H87 (piece)", UNIT: "EA (each) or C62 (one)", UNITS: "EA (each) or C62 (one)",
  NOS: "EA (each)", HOUR: "HUR (hour)", HOURS: "HUR (hour)", HR: "HUR (hour)", DAYS: "DAY (day)", MONTH: "MON (month)",
  KG: "KGM (kilogram)", BOX: "XBX (box)", SET: "SET (set)", LOT: "EA (each)", M: "MTR (metre)",
};

export const RULES: Record<string, Rule> = {
  // ---------- XML and UBL structure ----------
  "XML-WF": u("Document", "The file must be well-formed XML.", "Fix the XML syntax at the line shown."),
  "UBL-ROOT": u("Document", "The root element must be a UBL 2.1 Invoice or CreditNote.", 'Use <Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2">.'),
  "UBL-ELEMENT": u("Structure", "This element is not allowed here in UBL 2.1.", "Remove it, or correct its name, prefix, or parent."),
  "UBL-ORDER": u("Structure", "UBL 2.1 elements must be in schema order.", "Move the element to its schema position."),
  "UBL-REQUIRED": u("Structure", "A required UBL 2.1 element is missing.", "Add the element."),
  "UBL-REPEAT": u("Structure", "This UBL 2.1 element may occur only once here.", "Remove the extra element."),
  "UBL-TYPE": u("Structure", "The value has the wrong data type.", "Use a plain decimal such as 1234.50. Do not use commas or currency signs."),

  // ---------- Document header ----------
  "PEPPOL-EN16931-R004-SG": p("IBT-024 Specification identifier", "CustomizationID must be the PINT-SG identifier.", `Set <cbc:CustomizationID>${CUSTOMIZATION_ID}</cbc:CustomizationID>.`, ["ibr-001"]),
  "ibr-sr-63": p("IBT-024 Specification identifier", "CustomizationID must not contain a wildcard.", `Set <cbc:CustomizationID>${CUSTOMIZATION_ID}</cbc:CustomizationID>.`),
  "PEPPOL-EN16931-R007-SG": p("IBT-023 Business process", "ProfileID must be the Peppol billing process.", `Set <cbc:ProfileID>${PROFILE_ID}</cbc:ProfileID>.`, ["ibr-076"]),
  "ibr-002": p("IBT-001 Invoice number", "The invoice number is missing.", "Add <cbc:ID> with your invoice number."),
  "ibr-003": p("IBT-002 Issue date", "The issue date is missing.", "Add <cbc:IssueDate>YYYY-MM-DD</cbc:IssueDate>."),
  "ibr-004": p("IBT-003 Type code", "The document type code is missing.", "Add <cbc:InvoiceTypeCode>380</cbc:InvoiceTypeCode> (or CreditNoteTypeCode 381)."),
  "ibr-cl-01": p("IBT-003 Type code", "The document type code is not in the Peppol code list.", "Use 380 for an invoice or 381 for a credit note."),
  "ibr-005": p("IBT-005 Invoice currency", "The invoice currency is missing.", "Add <cbc:DocumentCurrencyCode>SGD</cbc:DocumentCurrencyCode>."),
  "ibr-cl-04": p("IBT-005 Invoice currency", "The currency is not an ISO 4217 code.", "Use SGD."),
  "ibr-cl-05": p("IBT-006 Tax currency", "The tax currency is not an ISO 4217 code.", "Use SGD, or remove TaxCurrencyCode on an SGD invoice."),
  "ibr-073": p("Dates", "A date must be a real date as YYYY-MM-DD.", "Write the date as YYYY-MM-DD, for example 2026-12-31."),
  "ibr-077": p("IBT-006 Tax currency", "The tax currency must differ from the invoice currency.", "Remove <cbc:TaxCurrencyCode> when the invoice is in SGD."),
  "PEPPOL-EN16931-R003-SG": p("IBT-010 Buyer reference", "A buyer reference or a purchase order number is required.", "Add <cbc:BuyerReference>, or <cac:OrderReference><cbc:ID> with the PO number."),
  "BR-CO-25-SG": p("IBT-009 Due date", "A payable invoice needs a due date or payment terms.", "Add <cbc:DueDate>, or <cac:PaymentTerms><cbc:Note>."),
  "BR-109-GST-SG": p("BT-SG-003 UUID", "The invoice UUID has the wrong format.", "Use a standard 36-character UUID, for example 2523149b-cb40-4b32-9004-debca57b80ee."),
  "BR-CO-03-GST-SG": p("IBT-007 Tax point date", "Tax point date and tax point code cannot both be present.", "Keep TaxPointDate, or keep InvoicePeriod/DescriptionCode. Remove the other."),
  "BR-CL-06-GST-SG": p("IBT-008 Tax point code", "The tax point code is not valid.", "Use 3, 35, or 432."),
  "ibr-079": p("Document", "The document must not contain empty elements.", "Give the element a value, or remove it."),
  "ibr-119": p("IBT-168 Time", "A time must be hh:mm:ss.", "Write the time as 14:30:00."),

  // ---------- Seller and buyer ----------
  "ibr-006": p("IBT-027 Seller name", "The seller legal name is missing.", "Add cac:AccountingSupplierParty/cac:Party/cac:PartyLegalEntity/cbc:RegistrationName."),
  "ibr-007": p("IBT-044 Buyer name", "The buyer legal name is missing.", "Add cac:AccountingCustomerParty/cac:Party/cac:PartyLegalEntity/cbc:RegistrationName."),
  "ibr-008": p("IBG-05 Seller address", "The seller address is missing.", "Add cac:PostalAddress with street, postcode, and country to the seller."),
  "ibr-010": p("IBG-08 Buyer address", "The buyer address is missing.", "Add cac:PostalAddress with street, postcode, and country to the buyer."),
  "ibr-009": p("IBT-040 Seller country", "The seller country code is missing.", "Add <cac:Country><cbc:IdentificationCode>SG</cbc:IdentificationCode></cac:Country>."),
  "ibr-011": p("IBT-055 Buyer country", "The buyer country code is missing.", "Add <cac:Country><cbc:IdentificationCode>SG</cbc:IdentificationCode></cac:Country>.", ["BR-11-SG"]),
  "ibr-cl-14": p("Country code", "The country is not an ISO 3166 code.", "Use a two-letter code such as SG."),
  "ibr-081": p("IBT-034 Seller Peppol ID", "The seller Peppol ID is missing.", 'Add <cbc:EndpointID schemeID="0195">SGUEN followed by your UEN.'),
  "ibr-080": p("IBT-049 Buyer Peppol ID", "The buyer Peppol ID is missing.", 'Add <cbc:EndpointID schemeID="0195">SGUEN followed by the buyer UEN.'),
  "ibr-062": p("IBT-034-1 Seller scheme", "The seller Peppol ID has no scheme.", 'Add schemeID="0195" to the seller EndpointID.'),
  "ibr-063": p("IBT-049-1 Buyer scheme", "The buyer Peppol ID has no scheme.", 'Add schemeID="0195" to the buyer EndpointID.'),
  "ibr-cl-25": p("Peppol ID scheme", "The Peppol ID scheme is not in the EAS code list.", 'Use schemeID="0195" for a Singapore UEN.'),
  "ibr-cl-10": p("Party identifier scheme", "The party identifier scheme is not an ISO 6523 code.", "Use a four-digit ISO 6523 code, or remove schemeID."),
  "ibr-cl-11": p("Legal identifier scheme", "The company ID scheme is not an ISO 6523 code.", 'Use schemeID="0195", or remove schemeID and keep the bare UEN.'),
  "ibr-co-26": p("IBT-030 Seller identifier", "The seller has no identifier.", "Add the seller UEN in cac:PartyLegalEntity/cbc:CompanyID.", ["BR-CO-26-GST-SG"]),
  "ibr-sr-57": p("IBT-031 GST number", "PartyTaxScheme has no CompanyID.", "Add the GST registration number, or remove cac:PartyTaxScheme."),
  "SGPAY-SCHEME": s("IBT-034 / IBT-049 Peppol ID", "A Singapore party must use Peppol scheme 0195.", 'Use schemeID="0195" with the value SGUEN followed by the UEN.'),
  "SGPAY-UEN": s("IBT-034 / IBT-049 Peppol ID", "The 0195 Peppol ID must be SGUEN followed by a valid UEN.", "Use for example SGUEN202012345A. Check the UEN at uen.gov.sg."),
  "SGPAY-GST-NUMBER": s("IBT-031 GST number", "The seller GST number does not look like a Singapore GST number.", "Use the number on the IRAS approval letter: the UEN, or a form such as M2-1234567-X.", "warning"),
  "SGPAY-SELF": s("Parties", "The seller and the buyer have the same Peppol ID.", "Check both EndpointID values."),

  // ---------- GST-registered seller (IRAS) ----------
  "BR-105-GST-SG": p("IBT-031 GST number", "An invoice with GST codes must show the seller GST number.", "Add cac:PartyTaxScheme with the GST number, or use code NG if the seller is not GST-registered."),
  "BR-106-GST-SG": p("IBT-035 / IBT-038 Seller address", "A GST invoice must show the seller street and postcode.", "Add cbc:StreetName and cbc:PostalZone to the seller address."),
  "BR-107-GST-SG": p("IBT-050 / IBT-053 Buyer address", "A GST invoice must show the buyer street and postcode.", "Add cbc:StreetName and cbc:PostalZone to the buyer address."),
  "BR-108-GST-SG": p("BT-SG-003 UUID", "A GST invoice must have a UUID.", "Add <cbc:UUID> directly after <cbc:ID>."),
  "BR-111-GST-SG": p("IBT-022 Note", "A GST credit note must state the reason for the credit.", "Add <cbc:Note> with the reason."),
  "BR-112-GST-SG": p("IBT-030 Seller UEN", "A GST invoice must show the seller UEN.", "Add cac:PartyLegalEntity/cbc:CompanyID with the seller UEN."),
  "BR-113-GST-SG": p("IBT-006 Tax currency", "A GST invoice must report GST in SGD.", "Use SGD as the invoice currency. If the invoice is in another currency, add <cbc:TaxCurrencyCode>SGD</cbc:TaxCurrencyCode> and the SGD totals."),
  "BR-53-GST-SG": p("BT-SG-001 / BT-SG-002 SGD totals", "A foreign-currency GST invoice needs the SGD totals.", "Add the GST total in SGD, plus AdditionalDocumentReference sgdtotal-excl-gst and sgdtotal-incl-gst.", ["ibr-053"]),
  "BR-110-GST-SG": p("IBT-006 Tax currency", "SGD totals are present but the tax currency is missing.", "Add <cbc:TaxCurrencyCode>SGD</cbc:TaxCurrencyCode>, or remove the sgdtotal references."),
  "BR-100-GST-SG": p("BT-SG-002 SGD total including GST", "The SGD total including GST must be a number with at most 2 decimals.", "Write for example 1090.00 in DocumentDescription."),
  "BR-101-GST-SG": p("BT-SG-001 SGD total excluding GST", "The SGD total excluding GST must be a number with at most 2 decimals.", "Write for example 1000.00 in DocumentDescription."),
  "BR-103-GST-SG": p("BT-SG-002 SGD total including GST", "The SGD total reference ID must be SGD.", "Set the AdditionalDocumentReference <cbc:ID> to SGD."),
  "BR-104-GST-SG": p("BT-SG-001 SGD total excluding GST", "The SGD total reference ID must be SGD.", "Set the AdditionalDocumentReference <cbc:ID> to SGD."),

  // ---------- GST ----------
  "BR-CL-17-GST-SG": p("IBT-118 GST category", "The GST category code is not a Singapore code.", `Use one of: ${Object.keys(GST_CODES).join(", ")}.`),
  "BR-CL-18-GST-SG": p("IBT-151 Line GST category", "The line GST category code is not a Singapore code.", `Use one of: ${Object.keys(GST_CODES).join(", ")}.`),
  "BR-CO-04-GST-SG": p("IBT-151 Line GST category", "Each line needs a GST category.", "Add cac:ClassifiedTaxCategory with cbc:ID and <cac:TaxScheme><cbc:ID>GST</cbc:ID></cac:TaxScheme>.", ["ibr-sr-58"]),
  "PEPPOL-EN16931-R053-SG": p("IBG-23 GST breakdown", "The invoice needs exactly one GST total with a breakdown.", "Add one cac:TaxTotal with at least one cac:TaxSubtotal.", ["BR-CO-18-GST-SG"]),
  "PEPPOL-EN16931-R054-SG": p("IBT-111 GST total in SGD", "A second GST total is allowed only with a tax currency.", "Add exactly one cac:TaxTotal without a breakdown when TaxCurrencyCode is present. Otherwise remove it."),
  "BR-45-GST-SG": p("IBT-116 Taxable amount", "The GST breakdown has no taxable amount.", "Add <cbc:TaxableAmount>."),
  "BR-46-GST-SG": p("IBT-117 GST amount", "The GST breakdown has no GST amount.", "Add <cbc:TaxAmount>."),
  "BR-47-GST-SG": p("IBT-118 GST category", "The GST breakdown has no GST category code.", "Add cac:TaxCategory with cbc:ID and TaxScheme GST. Do not use VAT."),
  "SGPAY-GST-PERCENT": s("IBT-119 GST rate", "The GST breakdown has no rate.", "Add <cbc:Percent>9</cbc:Percent> for a standard-rated supply."),
  "BR-CO-14-GST-SG": p("IBT-110 GST total", "The GST total must equal the sum of the GST breakdown.", "Correct cac:TaxTotal/cbc:TaxAmount.", ["ibr-co-14"]),
  "BR-CO-15-GST-SG": p("IBT-112 Total with GST", "Total with GST must equal total without GST plus GST.", "Correct cbc:TaxInclusiveAmount.", ["ibr-co-15"]),
  "BR-CO-17-GST-SG": p("IBT-117 GST amount", "The GST amount does not agree with the taxable amount and rate.", "Set TaxAmount to TaxableAmount x rate, rounded to the cent."),
  "SGPAY-GST-RATE": s("IBT-119 GST rate", "The GST rate does not agree with the GST category and the invoice date.", "The Singapore rate is 9% from 1 January 2024."),
  "SGPAY-GST-EXACT": s("IBT-117 GST amount", "The GST amount is not exact to the cent.", "Set TaxAmount to the taxable amount x rate, rounded half up to the cent."),
  "SGPAY-GST-BASE": s("IBT-116 Taxable amount", "The GST breakdown does not agree with the invoice lines.", "Give one cac:TaxSubtotal for each GST category and rate, with the sum of its lines."),
  "BR-NG-01-GST-SG": p("IBT-118 GST category", "An NG invoice needs exactly one NG breakdown.", "Add one cac:TaxSubtotal with category NG and a GST amount of 0.00."),
  "BR-NG-02-GST-SG": p("IBT-031 GST number", "An NG line cannot appear on an invoice that shows a GST number.", "Remove cac:PartyTaxScheme from the seller and buyer, or use a GST-registered code such as SR.", ["BR-NG-03-GST-SG", "BR-NG-04-GST-SG"]),
  "BR-NG-08-GST-SG": p("IBT-116 Taxable amount", "The NG taxable amount must equal the sum of the NG lines, charges, and allowances.", "Correct cbc:TaxableAmount."),
  "BR-NG-09-GST-SG": p("IBT-117 GST amount", "The GST amount for NG must be 0.", "Set cbc:TaxAmount to 0.00."),
  "BR-NG-11-GST-SG": p("IBT-118 GST category", "An NG invoice cannot contain other GST categories.", "A seller is either GST-registered or not. Use NG for all lines, or for none.", ["BR-NG-12-GST-SG", "BR-NG-13-GST-SG", "BR-NG-14-GST-SG"]),
  "ibr-084": p("IBT-111 GST total in SGD", "Both GST totals must have the same sign.", "Correct the sign of cbc:TaxAmount."),
  "BR-56-GST-SG": p("IBT-063 Tax representative", "The tax representative has no GST number.", "Add cac:PartyTaxScheme/cbc:CompanyID with TaxScheme GST.", ["ibr-056"]),

  // ---------- Totals ----------
  "ibr-012": p("IBT-106 Sum of lines", "LineExtensionAmount is missing.", "Add it to cac:LegalMonetaryTotal."),
  "ibr-013": p("IBT-109 Total without GST", "TaxExclusiveAmount is missing.", "Add it to cac:LegalMonetaryTotal.", ["BR-13-GST-SG"]),
  "ibr-014": p("IBT-112 Total with GST", "TaxInclusiveAmount is missing.", "Add it to cac:LegalMonetaryTotal.", ["BR-14-GST-SG"]),
  "ibr-015": p("IBT-115 Amount due", "PayableAmount is missing.", "Add it to cac:LegalMonetaryTotal."),
  "ibr-co-10": p("IBT-106 Sum of lines", "The sum of lines is wrong.", "Set LineExtensionAmount to the sum of the line net amounts.", ["BR-CO-10-SG"]),
  "ibr-co-11": p("IBT-107 Sum of allowances", "The sum of document allowances is wrong.", "Set AllowanceTotalAmount to the sum of the document allowances.", ["BR-CO-11-SG"]),
  "ibr-co-12": p("IBT-108 Sum of charges", "The sum of document charges is wrong.", "Set ChargeTotalAmount to the sum of the document charges.", ["BR-CO-12-SG"]),
  "ibr-co-13": p("IBT-109 Total without GST", "Total without GST must equal lines minus allowances plus charges.", "Correct TaxExclusiveAmount.", ["BR-CO-13-GST-SG"]),
  "ibr-co-16": p("IBT-115 Amount due", "Amount due must equal total with GST minus prepaid plus rounding.", "Correct PayableAmount.", ["BR-CO-16-GST-SG"]),
  "BR-DEC": p("Amounts", "The amount has more than 2 decimals.", "Round the amount to the cent.", [
    "ibr-091", "ibr-121", "ibr-122", "ibr-123", "ibr-124", "ibr-125", "BR-DEC-01-SG", "BR-DEC-02-SG", "BR-DEC-05-SG", "BR-DEC-06-SG", "BR-DEC-09-SG", "BR-DEC-10-SG",
    "BR-DEC-11-SG", "BR-DEC-12-SG", "BR-DEC-14-SG", "BR-DEC-16-SG", "BR-DEC-17-SG", "BR-DEC-19-SG", "BR-DEC-20-SG",
  ]),
  "ibr-126": p("Currency", "The amount is not in the invoice currency.", "Set currencyID to the DocumentCurrencyCode."),
  "ibr-cl-03": p("Currency", "The amount has no valid currencyID.", 'Add currencyID="SGD".'),
  "ibr-093": p("IBT-113 Prepaid amount", "A prepayment is listed but PrepaidAmount is missing.", "Add cbc:PrepaidAmount to cac:LegalMonetaryTotal."),

  // ---------- Lines ----------
  "ibr-016": p("IBG-25 Invoice line", "The document has no lines.", "Add at least one cac:InvoiceLine."),
  "ibr-021": p("IBT-126 Line number", "The line has no ID.", "Add <cbc:ID>1</cbc:ID>."),
  "ibr-022": p("IBT-129 Quantity", "The line has no quantity.", 'Add <cbc:InvoicedQuantity unitCode="EA">.'),
  "ibr-023": p("IBT-130 Unit", "The quantity has no unit code.", 'Add unitCode="EA" to the quantity.'),
  "ibr-cl-23": p("IBT-130 Unit", "The unit code is not a UN/ECE code.", "Use EA (each), H87 (piece), HUR (hour), DAY, MON, or KGM."),
  "ibr-024": p("IBT-131 Line amount", "The line has no net amount.", "Add cbc:LineExtensionAmount."),
  "ibr-025": p("IBT-153 Item name", "The line has no item name.", "Add cac:Item/cbc:Name."),
  "ibr-026": p("IBT-146 Unit price", "The line has no unit price.", "Add cac:Price/cbc:PriceAmount."),
  "ibr-027": p("IBT-146 Unit price", "The unit price must not be negative.", "Use a positive price. Use a negative quantity or a credit note for a return."),
  "ibr-028": p("IBT-148 Gross price", "The gross price must not be negative.", "Use a positive gross price."),
  "ibr-087": p("IBT-149 Price base quantity", "The price base quantity must be more than 0.", "Remove cbc:BaseQuantity, or use 1."),
  "ibr-088": p("IBT-150 Price base unit", "The price unit must equal the quantity unit.", "Use the same unitCode on BaseQuantity and InvoicedQuantity."),
  "PEPPOL-EN16931-R120-SG": p("IBT-131 Line amount", "The line amount must equal quantity x price, plus charges, minus allowances.", "Correct cbc:LineExtensionAmount."),
  "PEPPOL-EN16931-R046-SG": p("IBT-146 Unit price", "Net price must equal gross price minus discount.", "Correct cbc:PriceAmount."),
  "ibr-054": p("IBG-32 Item attribute", "An item attribute needs a name and a value.", "Add cbc:Name and cbc:Value."),
  "ibr-064": p("IBT-157 Item standard ID", "The item standard identifier has no scheme.", 'Add schemeID, for example "0160" for a GTIN.'),
  "ibr-065": p("IBT-158 Item classification", "The item classification has no list ID.", "Add listID."),
  "BR-110-SG": p("IBT-013 Purchase order", "Give the PO on the document or on the lines, not both.", "Remove the line PO, or set the document PO to NA."),
  "ibr-092": p("IBT-184 Despatch reference", "Give the delivery order on the document or on the lines, not both.", "Remove one of the despatch references."),

  // ---------- Allowances and charges ----------
  "ibr-082": p("Allowance / charge", "ChargeIndicator must be true or false.", "Use true for a charge and false for a discount."),
  "ibr-083": p("IBT-147 Price discount", "A charge is not allowed on the price.", "Set ChargeIndicator to false, or move the charge to the line."),
  "ibr-031": p("IBT-092 Allowance amount", "The allowance or charge has no amount.", "Add cbc:Amount.", ["ibr-036", "ibr-041", "ibr-043", "BR-31-SG"]),
  "ibr-033": p("IBT-097 Allowance reason", "The allowance or charge has no reason.", "Add cbc:AllowanceChargeReason or a reason code.", ["ibr-038", "ibr-042", "ibr-044"]),
  "ibr-cl-19": p("IBT-098 Allowance reason code", "The allowance reason code is not in UNCL 5189.", "Use 95 (discount), or remove the code and keep the reason text."),
  "ibr-cl-20": p("IBT-105 Charge reason code", "The charge reason code is not in UNCL 7161.", "Use FC (freight), or remove the code and keep the reason text."),
  "PEPPOL-EN16931-R040-SG": p("IBT-092 Allowance amount", "Amount must equal base x percentage.", "Correct cbc:Amount."),
  "PEPPOL-EN16931-R041-SG": p("IBT-093 Allowance base", "A percentage needs a base amount.", "Add cbc:BaseAmount."),
  "PEPPOL-EN16931-R042-SG": p("IBT-094 Allowance percentage", "A base amount needs a percentage.", "Add cbc:MultiplierFactorNumeric."),

  // ---------- Payment ----------
  "ibr-049": p("IBT-081 Payment means", "The payment means code is missing.", "Add cbc:PaymentMeansCode: 30 (bank transfer) or Z02 (PayNow)."),
  "BR-CL-16-SG": p("IBT-081 Payment means", "The payment means code is not valid in Singapore.", "Use 30 (bank transfer), Z01 (SGQR), or Z02 (PayNow).", ["ibr-cl-16"]),
  "BR-50-SG": p("IBT-084 Payee account", "A bank transfer needs the payee account number.", "Add cac:PayeeFinancialAccount/cbc:ID."),
  "BR-51-SG": p("IBT-087 Card number", "The invoice shows a full card number.", "Show at most the first 6 and last 4 digits.", undefined, "warning"),
  "PEPPOL-EN16931-R061-SG": p("IBT-089 Mandate", "A direct debit needs a mandate reference.", "Add cac:PaymentMandate/cbc:ID."),
  "ibr-066": p("IBG-18 Card", "Only one payment card is allowed.", "Remove the extra cac:CardAccount."),
  "ibr-067": p("IBG-19 Mandate", "Only one payment mandate is allowed.", "Remove the extra cac:PaymentMandate."),
  "ibr-017": p("IBT-059 Payee", "The payee must have a name and must differ from the seller.", "Remove cac:PayeeParty, or give the factoring company name."),
  "ibr-018": p("IBT-062 Tax representative", "The tax representative has no name.", "Add cac:PartyName/cbc:Name."),
  "ibr-019": p("IBG-12 Tax representative", "The tax representative has no address.", "Add cac:PostalAddress."),

  // ---------- Periods and references ----------
  "ibr-029": p("IBG-14 Period", "The period ends before it starts.", "Correct StartDate and EndDate.", ["ibr-030"]),
  "ibr-co-19": p("IBG-14 Period", "The period has no dates.", "Add StartDate or EndDate.", ["ibr-co-20"]),
  "ibr-085": p("IBT-134 Line period", "The line period starts before the invoice period.", "Correct the line StartDate."),
  "ibr-086": p("IBT-135 Line period", "The line period ends after the invoice period.", "Correct the line EndDate."),
  "ibr-052": p("IBT-122 Supporting document", "The supporting document has no ID.", "Add cbc:ID."),
  "ibr-055": p("IBT-025 Preceding invoice", "The preceding invoice reference has no number.", "Add cac:InvoiceDocumentReference/cbc:ID.", ["ibr-sr-07"]),
  "ibr-057": p("IBT-080 Deliver-to country", "The delivery address has no country code.", "Add cac:Country/cbc:IdentificationCode."),
  "UBL-SR-43-GST-SG": p("Document references", "The document type code is not allowed here.", "Use 130, sgdtotal-incl-gst, or sgdtotal-excl-gst, or remove the code."),
  "BR-102-GST-SG": p("Document references", "This reference cannot carry an attachment.", "Remove cac:Attachment."),
  "ibr-071": p("IBT-018 Invoiced object", "An invoiced object reference cannot carry an attachment.", "Remove cac:Attachment."),
  "ibr-072": p("IBT-018 Invoiced object", "An invoiced object reference cannot carry a description.", "Remove cbc:DocumentDescription."),
  "ibr-074": p("IBT-125 Attachment", "The attachment has no mimeCode.", 'Add mimeCode="application/pdf".'),
  "ibr-075": p("IBT-125 Attachment", "The attachment has no file name.", 'Add filename="invoice.pdf".'),
  "ibr-cl-24": p("IBT-125 Attachment", "The attachment type is not allowed.", "Use PDF, PNG, JPEG, CSV, XLSX, ODS, or XML."),
  "ibr-MAX1": p("Cardinality", "This value may occur only once.", "Remove the extra value.", [
    "ibr-078", "ibr-089", "ibr-090", "ibr-094", "ibr-095", "ibr-096", "ibr-097", "ibr-098", "ibr-099", "ibr-100", "ibr-101", "ibr-102", "ibr-103", "ibr-104", "ibr-107",
    "ibr-108", "ibr-109", "ibr-110", "ibr-111", "ibr-112", "ibr-sr-06", "ibr-sr-16", "ibr-sr-30", "ibr-sr-31", "ibr-sr-33", "ibr-sr-34", "ibr-sr-50", "ibr-sr-51", "ibr-sr-52",
  ]),
};

/** Official Peppol rule IDs that this validator covers, including aliases. */
export const COVERED_PEPPOL_IDS: ReadonlySet<string> = new Set(
  Object.entries(RULES).flatMap(([id, r]) =>
    r.source !== "peppol" ? [] : [...(id === "BR-DEC" || id === "ibr-MAX1" ? [] : [id]), ...(r.also ?? [])],
  ),
);

export type Diagnostic = {
  rule: string;
  severity: Severity;
  source: Source;
  term: string;
  message: string;
  fix: string;
  found?: string;
  expected?: string;
  path: string;
  line: number;
};

export type ValidationReport = {
  /** True when there are no errors of any source. */
  valid: boolean;
  /** True when no covered official Peppol rule or UBL structure rule failed. */
  passesPeppolRules: boolean;
  spec: string;
  documentType: "Invoice" | "CreditNote" | null;
  invoiceNumber: string | null;
  errors: number;
  warnings: number;
  rulesAvailable: number;
  totals: { currency: string; withoutGst: string; gst: string; withGst: string; payable: string } | null;
  diagnostics: Diagnostic[];
};

const DECIMAL_ELEMENTS = new Set([
  "cbc:Amount", "cbc:BaseAmount", "cbc:PriceAmount", "cbc:TaxAmount", "cbc:TaxableAmount", "cbc:LineExtensionAmount", "cbc:TaxExclusiveAmount",
  "cbc:TaxInclusiveAmount", "cbc:AllowanceTotalAmount", "cbc:ChargeTotalAmount", "cbc:PrepaidAmount", "cbc:PayableRoundingAmount", "cbc:PayableAmount",
  "cbc:InvoicedQuantity", "cbc:CreditedQuantity", "cbc:BaseQuantity", "cbc:Percent", "cbc:MultiplierFactorNumeric", "cbc:PaidAmount",
]);
const AMOUNT_ELEMENTS = [...DECIMAL_ELEMENTS].filter(n => /Amount$/.test(n) && n !== "cbc:PaidAmount");
const TWO_DP_PATHS: Array<[string, string]> = [
  ["cac:LegalMonetaryTotal", "cbc:LineExtensionAmount"], ["cac:LegalMonetaryTotal", "cbc:TaxExclusiveAmount"], ["cac:LegalMonetaryTotal", "cbc:TaxInclusiveAmount"],
  ["cac:LegalMonetaryTotal", "cbc:AllowanceTotalAmount"], ["cac:LegalMonetaryTotal", "cbc:ChargeTotalAmount"], ["cac:LegalMonetaryTotal", "cbc:PrepaidAmount"],
  ["cac:LegalMonetaryTotal", "cbc:PayableRoundingAmount"], ["cac:LegalMonetaryTotal", "cbc:PayableAmount"], ["cac:TaxTotal", "cbc:TaxAmount"],
  ["cac:TaxTotal/cac:TaxSubtotal", "cbc:TaxableAmount"], ["cac:TaxTotal/cac:TaxSubtotal", "cbc:TaxAmount"],
  ["cac:AllowanceCharge", "cbc:Amount"], ["cac:AllowanceCharge", "cbc:BaseAmount"],
];
const SUPPLIER = "cac:AccountingSupplierParty/cac:Party";
const CUSTOMER = "cac:AccountingCustomerParty/cac:Party";
const MAX_ONE: string[] = [
  "cbc:Note", "cac:ContractDocumentReference/cbc:ID", "cac:ReceiptDocumentReference/cbc:ID", "cac:DespatchDocumentReference/cbc:ID",
  "cac:OriginatorDocumentReference/cbc:ID", "cac:InvoicePeriod", "cac:Delivery", "cac:ProjectReference",
  "cac:Delivery/cac:DeliveryParty/cac:PartyName/cbc:Name",
  `${SUPPLIER}/cac:PartyLegalEntity/cbc:RegistrationName`, `${SUPPLIER}/cac:PartyName/cbc:Name`, `${SUPPLIER}/cac:PartyLegalEntity/cbc:CompanyID`,
  `${SUPPLIER}/cac:PartyLegalEntity/cbc:CompanyLegalForm`, `${CUSTOMER}/cac:PartyLegalEntity/cbc:RegistrationName`, `${CUSTOMER}/cac:PartyName/cbc:Name`,
  `${CUSTOMER}/cac:PartyLegalEntity/cbc:CompanyID`, `${CUSTOMER}/cac:PartyTaxScheme/cbc:CompanyID`, `${CUSTOMER}/cac:PartyIdentification/cbc:ID`,
];
const MAX_ONE_LINE: string[] = [
  "cbc:Note", "cac:OrderLineReference/cbc:LineID", "cac:InvoicePeriod", "cac:Price/cac:AllowanceCharge/cbc:Amount", "cac:Item/cbc:Description",
];
const MIME_TYPES = new Set([
  "application/pdf", "image/png", "image/jpeg", "text/csv", "application/xml",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/vnd.oasis.opendocument.spreadsheet",
]);

const SLACK = parseDec("0.02")!;
const decimals = (t: string) => (t.split(".")[1] ?? "").length;
const r2 = (d: Dec) => round(d, 2);

export function validatePintSg(xml: string): ValidationReport {
  const diagnostics: Diagnostic[] = [];
  let root: XmlNode | null = null;

  const fail = (id: string, node: XmlNode | null, x: { message?: string; fix?: string; found?: string; expected?: string; line?: number } = {}) => {
    const r = RULES[id];
    diagnostics.push({
      rule: id,
      severity: r.severity,
      source: r.source,
      term: r.term,
      message: x.message ?? r.title,
      fix: x.fix ?? r.fix,
      ...(x.found !== undefined ? { found: x.found } : {}),
      ...(x.expected !== undefined ? { expected: x.expected } : {}),
      path: node ? pathOf(node) : "/",
      line: x.line ?? node?.line ?? 1,
    });
  };
  const report = (): ValidationReport => {
    const errors = diagnostics.filter(d => d.severity === "error").length;
    const money = (path: string) => {
      const d = root ? parseDec(textOf(root, path)) : null;
      return d ? fixed(d) : "";
    };
    return {
      valid: errors === 0,
      passesPeppolRules: !diagnostics.some(d => d.severity === "error" && d.source !== "sgpay"),
      spec: SPEC,
      documentType: root ? (root.name as "Invoice" | "CreditNote") : null,
      invoiceNumber: root ? textOf(root, "cbc:ID") || null : null,
      errors,
      warnings: diagnostics.length - errors,
      rulesAvailable: Object.keys(RULES).length,
      totals: root
        ? {
            currency: textOf(root, "cbc:DocumentCurrencyCode"),
            withoutGst: money("cac:LegalMonetaryTotal/cbc:TaxExclusiveAmount"),
            gst: money("cac:TaxTotal/cbc:TaxAmount"),
            withGst: money("cac:LegalMonetaryTotal/cbc:TaxInclusiveAmount"),
            payable: money("cac:LegalMonetaryTotal/cbc:PayableAmount"),
          }
        : null,
      diagnostics: diagnostics.sort((a, b) => (a.severity === b.severity ? a.line - b.line : a.severity === "error" ? -1 : 1)),
    };
  };

  // ---------- 1. Parse ----------
  let doc: XmlNode;
  try {
    doc = parseXml(xml);
  } catch (e) {
    if (!(e instanceof XmlError)) throw e;
    fail("XML-WF", null, { message: e.message, line: e.line });
    return report();
  }
  if (doc.name !== "Invoice" && doc.name !== "CreditNote") {
    fail("UBL-ROOT", null, { found: doc.name.replace(/^\{\}/, ""), line: doc.line });
    return report();
  }
  root = doc;
  const isCn = doc.name === "CreditNote";
  const lineName = isCn ? "cac:CreditNoteLine" : "cac:InvoiceLine";
  const qtyName = isCn ? "cbc:CreditedQuantity" : "cbc:InvoicedQuantity";
  const everything = descendants(doc, () => true);
  const byName = (n: string) => everything.filter(x => x.name === n);

  // ---------- 2. UBL structure ----------
  for (const node of [doc, ...everything]) {
    const spec = UBL_SEQUENCES[node.name];
    if (!spec) continue;
    let pos = -1;
    const count = new Map<string, number>();
    for (const c of node.children) {
      const at = spec.findIndex(x => x.name === c.name);
      if (at < 0) {
        fail("UBL-ELEMENT", c, { message: `${c.name.replace(/^\{\}/, "")} is not allowed inside ${node.name}.`, found: c.name.replace(/^\{\}/, "") });
        continue;
      }
      if (at < pos) fail("UBL-ORDER", c, { message: `${c.name} must come before ${spec[pos].name}.`, fix: `Move ${c.name} above ${spec[pos].name}.` });
      else pos = at;
      const n = (count.get(c.name) ?? 0) + 1;
      count.set(c.name, n);
      if (n > spec[at].max) fail("UBL-REPEAT", c, { message: `${c.name} may occur only once inside ${node.name}.` });
    }
    for (const x of spec) {
      // Elements with a clearer Peppol rule are reported by that rule instead.
      if (x.min && !count.get(x.name) && !["cbc:ID", "cbc:IssueDate", "cac:InvoiceLine", "cac:CreditNoteLine", "cbc:LineExtensionAmount", "cbc:PayableAmount", "cbc:Amount", "cbc:PriceAmount", "cbc:PaymentMeansCode"].includes(x.name)) {
        fail("UBL-REQUIRED", node, { message: `${node.name} must contain ${x.name}.`, fix: `Add ${x.name} inside ${node.name}.`, expected: x.name });
      }
    }
  }
  for (const n of everything) {
    if (!n.children.length && !n.text.trim()) {
      fail("ibr-079", n);
    } else if (DECIMAL_ELEMENTS.has(n.name) && !parseDec(n.text)) {
      fail("UBL-TYPE", n, { found: norm(n.text) });
    }
    if (/^cbc:(IssueDate|DueDate|TaxPointDate|StartDate|EndDate|ActualDeliveryDate)$/.test(n.name) && n.text.trim() && !isRealDate(n.text)) {
      fail("ibr-073", n, { found: norm(n.text) });
    }
    if (/^cbc:.*Time$/.test(n.name) && n.text.trim() && !/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d+)?(Z|[+-]\d{2}:\d{2})?$/.test(n.text)) {
      fail("ibr-119", n, { found: norm(n.text) });
    }
  }

  const num = (from: XmlNode | null, path: string): Dec | null => {
    const n = first(from, path);
    return n ? parseDec(n.text) : null;
  };
  const isGst = (cat: XmlNode) => textOf(cat, "cac:TaxScheme/cbc:ID").toUpperCase() === "GST";
  const indicator = (ac: XmlNode) => textOf(ac, "cbc:ChargeIndicator");

  // ---------- 3. Document header ----------
  const custom = textOf(doc, "cbc:CustomizationID");
  if (!custom.startsWith(CUSTOMIZATION_ID)) fail("PEPPOL-EN16931-R004-SG", first(doc, "cbc:CustomizationID") ?? doc, { found: custom || "(missing)", expected: CUSTOMIZATION_ID });
  if (custom.includes("*")) fail("ibr-sr-63", first(doc, "cbc:CustomizationID"), { found: custom });
  const profile = textOf(doc, "cbc:ProfileID");
  if (profile !== PROFILE_ID) fail("PEPPOL-EN16931-R007-SG", first(doc, "cbc:ProfileID") ?? doc, { found: profile || "(missing)", expected: PROFILE_ID });
  if (!textOf(doc, "cbc:ID")) fail("ibr-002", doc);
  const issued = textOf(doc, "cbc:IssueDate");
  if (!issued) fail("ibr-003", doc);
  const typeNode = first(doc, isCn ? "cbc:CreditNoteTypeCode" : "cbc:InvoiceTypeCode");
  if (!typeNode || !norm(typeNode.text)) fail("ibr-004", doc);
  else if (!(isCn ? CREDIT_NOTE_TYPES : INVOICE_TYPES).has(norm(typeNode.text))) fail("ibr-cl-01", typeNode, { found: norm(typeNode.text) });

  const cur = textOf(doc, "cbc:DocumentCurrencyCode");
  const taxCur = textOf(doc, "cbc:TaxCurrencyCode");
  if (!cur) fail("ibr-005", doc);
  else if (!CURRENCIES.has(cur)) fail("ibr-cl-04", first(doc, "cbc:DocumentCurrencyCode"), { found: cur });
  if (taxCur && !CURRENCIES.has(taxCur)) fail("ibr-cl-05", first(doc, "cbc:TaxCurrencyCode"), { found: taxCur });
  if (taxCur && taxCur === cur) fail("ibr-077", first(doc, "cbc:TaxCurrencyCode"), { found: taxCur });
  if (!first(doc, "cbc:BuyerReference") && !first(doc, "cac:OrderReference/cbc:ID")) fail("PEPPOL-EN16931-R003-SG", doc);

  const uuid = first(doc, "cbc:UUID");
  if (uuid && !/^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$/.test(norm(uuid.text))) fail("BR-109-GST-SG", uuid, { found: norm(uuid.text) });
  const payable = num(doc, "cac:LegalMonetaryTotal/cbc:PayableAmount");
  if (!isCn && payable && payable.n > 0n && !byName("cbc:DueDate").length && !descendants(doc, n => n.name === "cbc:Note" && n.parent?.name === "cac:PaymentTerms").length) {
    fail("BR-CO-25-SG", doc);
  }
  if (first(doc, "cbc:TaxPointDate") && first(doc, "cac:InvoicePeriod/cbc:DescriptionCode")) fail("BR-CO-03-GST-SG", first(doc, "cbc:TaxPointDate"));
  for (const n of byName("cbc:DescriptionCode")) {
    if (n.parent?.name === "cac:InvoicePeriod" && !["3", "35", "432"].includes(norm(n.text))) fail("BR-CL-06-GST-SG", n, { found: norm(n.text) });
  }
  for (const path of MAX_ONE) {
    const hits = all(doc, path);
    if (hits.length > 1) fail("ibr-MAX1", hits[1], { message: `${hits[1].name} may occur only once here.` });
  }

  // ---------- 4. Seller and buyer ----------
  const seller = first(doc, SUPPLIER);
  const buyer = first(doc, CUSTOMER);
  const endpoints: string[] = [];
  const party = (pt: XmlNode | null, role: "seller" | "buyer") => {
    const isSeller = role === "seller";
    const at = pt ?? doc;
    if (!textOf(pt, "cac:PartyLegalEntity/cbc:RegistrationName")) fail(isSeller ? "ibr-006" : "ibr-007", at);
    const addr = first(pt, "cac:PostalAddress");
    if (!addr) fail(isSeller ? "ibr-008" : "ibr-010", at);
    const country = textOf(addr, "cac:Country/cbc:IdentificationCode");
    if (addr && !country) fail(isSeller ? "ibr-009" : "ibr-011", addr);
    const ep = first(pt, "cbc:EndpointID");
    if (!ep) return fail(isSeller ? "ibr-081" : "ibr-080", at);
    const scheme = ep.attrs.schemeID;
    const value = norm(ep.text);
    if (scheme === undefined) return fail(isSeller ? "ibr-062" : "ibr-063", ep);
    endpoints.push(`${scheme}:${value.toUpperCase()}`);
    if (scheme === "0195") {
      const m = value.toUpperCase().match(/^SGUEN(.+)$/);
      if (!m || !uenKind(m[1])) {
        // SGTST IDs are the Peppol Singapore test range.
        if (!/^SGTST/i.test(value)) fail("SGPAY-UEN", ep, { found: value, message: `The ${role} Peppol ID must be SGUEN followed by a valid UEN.` });
      }
    } else if (country === "SG") {
      fail("SGPAY-SCHEME", ep, { found: scheme, expected: "0195", message: `The ${role} is in Singapore but uses Peppol scheme ${scheme || "(empty)"}.` });
    }
  };
  party(seller, "seller");
  party(buyer, "buyer");
  if (endpoints.length === 2 && endpoints[0] === endpoints[1]) fail("SGPAY-SELF", first(buyer, "cbc:EndpointID"), { found: endpoints[0] });
  for (const n of byName("cbc:EndpointID")) {
    if (n.attrs.schemeID !== undefined && !EAS_SCHEMES.has(n.attrs.schemeID)) fail("ibr-cl-25", n, { found: n.attrs.schemeID });
  }
  for (const n of everything) {
    if (n.attrs.schemeID === undefined || ICD_SCHEMES.has(n.attrs.schemeID)) continue;
    const sepaOk = n.attrs.schemeID === "SEPA" && n.parent?.parent !== buyer;
    if (n.name === "cbc:ID" && n.parent?.name === "cac:PartyIdentification" && !sepaOk) fail("ibr-cl-10", n, { found: n.attrs.schemeID });
    if (n.name === "cbc:CompanyID" && n.parent?.name === "cac:PartyLegalEntity") fail("ibr-cl-11", n, { found: n.attrs.schemeID });
  }
  if (seller && !first(seller, "cac:PartyTaxScheme/cbc:CompanyID") && !first(seller, "cac:PartyIdentification/cbc:ID") && !first(seller, "cac:PartyLegalEntity/cbc:CompanyID")) {
    fail("ibr-co-26", seller);
  }
  for (const n of byName("cac:PartyTaxScheme")) if (!first(n, "cbc:CompanyID")) fail("ibr-sr-57", n);
  for (const n of byName("cbc:IdentificationCode")) {
    if (n.parent?.name === "cac:Country" && norm(n.text) && !COUNTRIES.has(norm(n.text))) fail("ibr-cl-14", n, { found: norm(n.text) });
  }
  const gstIdOf = (pt: XmlNode | null) =>
    all(pt, "cac:PartyTaxScheme").filter(t => textOf(t, "cac:TaxScheme/cbc:ID").toUpperCase() === "GST").map(t => first(t, "cbc:CompanyID")).find(Boolean) ?? null;
  const taxRep = first(doc, "cac:TaxRepresentativeParty");
  const sellerGst = gstIdOf(seller);
  const repGst = gstIdOf(taxRep);
  const buyerGst = gstIdOf(buyer);
  if (sellerGst) {
    const g = norm(sellerGst.text).toUpperCase();
    if (!uenKind(g) && !/^M[0-9RBX]-?\d{7}-?[0-9A-Z]$/.test(g)) fail("SGPAY-GST-NUMBER", sellerGst, { found: g });
  }
  if (taxRep) {
    if (!textOf(taxRep, "cac:PartyName/cbc:Name")) fail("ibr-018", taxRep);
    if (!first(taxRep, "cac:PostalAddress")) fail("ibr-019", taxRep);
    if (!repGst) fail("BR-56-GST-SG", taxRep);
  }
  const payee = first(doc, "cac:PayeeParty");
  if (payee) {
    const nm = textOf(payee, "cac:PartyName/cbc:Name");
    const id = textOf(payee, "cac:PartyIdentification/cbc:ID");
    if (!nm || nm === textOf(seller, "cac:PartyName/cbc:Name") || (id && all(seller, "cac:PartyIdentification/cbc:ID").some(x => norm(x.text) === id))) fail("ibr-017", payee);
  }

  // ---------- 5. GST categories ----------
  const lineCats = byName("cac:ClassifiedTaxCategory");
  const docCats = byName("cac:TaxCategory");
  for (const [list, rule] of [[docCats, "BR-CL-17-GST-SG"], [lineCats, "BR-CL-18-GST-SG"]] as const) {
    for (const c of list) {
      const n = first(c, "cbc:ID");
      const code = norm(n?.text);
      if (n && code && !Object.hasOwn(GST_CODES, code)) {
        fail(rule, n, { found: code, ...(CODE_HINT[code.toUpperCase()] ? { fix: `Use ${CODE_HINT[code.toUpperCase()]}.` } : {}) });
      }
    }
  }
  const taxTotals = all(doc, "cac:TaxTotal");
  const mainTax = taxTotals.filter(t => first(t, "cac:TaxSubtotal"));
  if (mainTax.length !== 1) fail("PEPPOL-EN16931-R053-SG", taxTotals[0] ?? doc, { found: String(mainTax.length), expected: "1" });
  const plainTax = taxTotals.length - mainTax.length;
  const wantPlain = first(doc, "cbc:TaxCurrencyCode") ? 1 : 0;
  // With no breakdown at all, R053 already says what to fix; R054 still fires officially.
  if (plainTax !== wantPlain) fail("PEPPOL-EN16931-R054-SG", taxTotals[0] ?? doc, { found: String(plainTax), expected: String(wantPlain) });
  const subtotals = taxTotals.flatMap(t => all(t, "cac:TaxSubtotal"));
  const usesGstCode = subtotals.some(t => all(t, "cac:TaxCategory").some(c => GST_REGISTERED_CODES.has(textOf(c, "cbc:ID"))));

  if (usesGstCode) {
    if (!sellerGst && !repGst) fail("BR-105-GST-SG", seller ?? doc);
    for (const [pt, rule] of [[seller, "BR-106-GST-SG"], [buyer, "BR-107-GST-SG"]] as const) {
      if (!first(pt, "cac:PostalAddress/cbc:StreetName") || !first(pt, "cac:PostalAddress/cbc:PostalZone")) fail(rule, first(pt, "cac:PostalAddress") ?? pt ?? doc);
    }
    if (!uuid) fail("BR-108-GST-SG", doc);
    if (isCn && !first(doc, "cbc:Note")) fail("BR-111-GST-SG", doc);
    if (!first(seller, "cac:PartyLegalEntity/cbc:CompanyID")) fail("BR-112-GST-SG", seller ?? doc);
    const okCur = (cur === "SGD" && !first(doc, "cbc:TaxCurrencyCode")) || (cur !== "SGD" && taxCur === "SGD");
    if (!okCur) fail("BR-113-GST-SG", first(doc, "cbc:DocumentCurrencyCode") ?? doc, { found: `invoice ${cur || "(none)"}, tax ${taxCur || "(none)"}` });
  }
  const addRefs = all(doc, "cac:AdditionalDocumentReference");
  const refOf = (code: string) => addRefs.filter(r => textOf(r, "cbc:DocumentTypeCode") === code);
  if (first(doc, "cbc:TaxCurrencyCode")) {
    const hasTax = descendants(doc, n => n.name === "cbc:TaxAmount" && n.parent?.name === "cac:TaxTotal" && n.attrs.currencyID === taxCur).length > 0;
    if (!hasTax || !refOf("sgdtotal-incl-gst").length || !refOf("sgdtotal-excl-gst").length) fail("BR-53-GST-SG", first(doc, "cbc:TaxCurrencyCode"));
    const sign = (c: string) => taxTotals.map(t => first(t, "cbc:TaxAmount")).filter(n => n?.attrs.currencyID === c).map(n => parseDec(n!.text)?.n ?? 0n);
    const [a, b] = [sign(taxCur), sign(cur)];
    const le = a.some(x => x <= 0n) && b.some(x => x <= 0n);
    const ge = a.some(x => x >= 0n) && b.some(x => x >= 0n);
    if (!le && !ge) fail("ibr-084", taxTotals[0] ?? doc);
  } else if (refOf("sgdtotal-incl-gst").length || refOf("sgdtotal-excl-gst").length) {
    fail("BR-110-GST-SG", doc);
  }

  // Non-GST-registered (NG) seller rules
  const gstCat = (c: XmlNode, code: string) => isGst(c) && textOf(c, "cbc:ID") === code;
  const anyNg = [...lineCats, ...docCats].some(c => gstCat(c, "NG"));
  const ngBreakdown = subtotals.flatMap(t => all(t, "cac:TaxCategory")).filter(c => gstCat(c, "NG"));
  if (anyNg && ngBreakdown.length !== 1) fail("BR-NG-01-GST-SG", mainTax[0] ?? doc, { found: String(ngBreakdown.length), expected: "1" });
  const docAcs = all(doc, "cac:AllowanceCharge");
  const ngOnContent = lineCats.some(c => gstCat(c, "NG")) || docAcs.some(ac => all(ac, "cac:TaxCategory").some(c => gstCat(c, "NG")));
  if (ngOnContent && (sellerGst || repGst || buyerGst)) fail("BR-NG-02-GST-SG", (sellerGst ?? repGst ?? buyerGst)!);
  if (ngBreakdown.length) {
    const others = [...lineCats, ...subtotals.flatMap(t => all(t, "cac:TaxCategory")), ...descendants(doc, n => n.name === "cac:TaxCategory" && n.parent?.name === "cac:AllowanceCharge")]
      .filter(c => isGst(c) && first(c, "cbc:ID") && textOf(c, "cbc:ID") !== "NG");
    if (others.length) fail("BR-NG-11-GST-SG", first(others[0], "cbc:ID"), { found: textOf(others[0], "cbc:ID") });
  }

  // ---------- 6. Lines ----------
  const lines = all(doc, lineName);
  if (!lines.length) fail("ibr-016", doc);
  for (const l of lines) {
    if (!textOf(l, "cbc:ID")) fail("ibr-021", l);
    const q = first(l, qtyName);
    if (!q) fail("ibr-022", l);
    if (!q || q.attrs.unitCode === undefined) { if (q) fail("ibr-023", q); }
    if (!first(l, "cbc:LineExtensionAmount")) fail("ibr-024", l);
    if (!textOf(l, "cac:Item/cbc:Name")) fail("ibr-025", l);
    const price = first(l, "cac:Price/cbc:PriceAmount");
    if (!price) fail("ibr-026", l);
    const priceDec = price ? parseDec(price.text) : null;
    if (priceDec && priceDec.n < 0n) fail("ibr-027", price!, { found: norm(price!.text) });
    const gross = num(l, "cac:Price/cac:AllowanceCharge/cbc:BaseAmount");
    if (gross && gross.n < 0n) fail("ibr-028", l);
    const baseNode = first(l, "cac:Price/cbc:BaseQuantity");
    const base = baseNode ? parseDec(baseNode.text) : null;
    if (base && base.n <= 0n) fail("ibr-087", baseNode!, { found: norm(baseNode!.text) });
    if (baseNode?.attrs.unitCode !== undefined && q && baseNode.attrs.unitCode !== q.attrs.unitCode) fail("ibr-088", baseNode, { found: baseNode.attrs.unitCode, expected: q.attrs.unitCode });
    if (!all(l, "cac:Item/cac:ClassifiedTaxCategory").some(c => textOf(c, "cac:TaxScheme/cbc:ID") === "GST" && first(c, "cbc:ID"))) fail("BR-CO-04-GST-SG", l);

    const lineAmt = num(l, "cbc:LineExtensionAmount");
    const qty = q ? parseDec(q.text) : parseDec("1");
    const acs = all(l, "cac:AllowanceCharge");
    const side = (v: string) => sum(acs.filter(a => indicator(a) === v).map(a => num(a, "cbc:Amount") ?? ZERO));
    if (lineAmt && qty && priceDec) {
      const b = base && base.n > 0n ? base : parseDec("1")!;
      const adj = sub(side("true"), side("false"));
      // Multiply by the base quantity instead of dividing, so the check stays exact.
      const gap = abs(sub(mul(sub(lineAmt, adj), b), mul(qty, priceDec)));
      if (cmp(gap, mul(SLACK, b)) > 0) {
        const perBase = eq(b, parseDec("1")!) ? "" : ` / ${plain(b)}`;
        fail("PEPPOL-EN16931-R120-SG", first(l, "cbc:LineExtensionAmount"), {
          message: `Line ${textOf(l, "cbc:ID")}: ${plain(qty)} x ${plain(priceDec)}${perBase} does not give ${plain(lineAmt)}.`,
          found: fixed(lineAmt),
          ...(perBase ? {} : { expected: fixed(add(mul(qty, priceDec), adj)) }),
        });
      }
    }
    for (const path of MAX_ONE_LINE) {
      const hits = all(l, path);
      if (hits.length > 1) fail("ibr-MAX1", hits[1], { message: `${hits[1].name} may occur only once on a line.` });
    }
    const periodLine = first(l, "cac:InvoicePeriod");
    const periodDoc = first(doc, "cac:InvoicePeriod");
    if (periodLine && periodDoc) {
      const [ls, le, ds, de] = [textOf(periodLine, "cbc:StartDate"), textOf(periodLine, "cbc:EndDate"), textOf(periodDoc, "cbc:StartDate"), textOf(periodDoc, "cbc:EndDate")];
      if (ls && ds && ls < ds) fail("ibr-085", periodLine, { found: ls, expected: `${ds} or later` });
      if (le && de && le > de) fail("ibr-086", periodLine, { found: le, expected: `${de} or earlier` });
    }
  }
  for (const n of [...byName("cbc:InvoicedQuantity"), ...byName("cbc:CreditedQuantity"), ...byName("cbc:BaseQuantity")]) {
    const uc = n.attrs.unitCode;
    if (uc !== undefined && !UNIT_CODES.has(uc)) {
      const hint = UNIT_HINT[uc.toUpperCase()];
      fail("ibr-cl-23", n, { found: uc, ...(hint ? { fix: `Use ${hint}.` } : {}) });
    }
  }
  for (const n of byName("cac:AdditionalItemProperty")) if (!first(n, "cbc:Name") || !first(n, "cbc:Value")) fail("ibr-054", n);
  for (const n of byName("cbc:ItemClassificationCode")) if (n.attrs.listID === undefined) fail("ibr-065", n);
  for (const n of byName("cbc:ID")) if (n.parent?.name === "cac:StandardItemIdentification" && n.attrs.schemeID === undefined) fail("ibr-064", n);
  const docPo = first(doc, "cac:OrderReference/cbc:ID");
  if (docPo && docPo.text !== "NA" && lines.some(l => first(l, "cac:OrderLineReference/cac:OrderReference/cbc:ID"))) fail("BR-110-SG", docPo);
  if (all(doc, "cac:DespatchDocumentReference").length && lines.some(l => first(l, "cac:DespatchLineReference/cac:DocumentReference/cbc:ID"))) fail("ibr-092", first(doc, "cac:DespatchDocumentReference"));

  // ---------- 7. Allowances and charges ----------
  for (const ac of byName("cac:AllowanceCharge")) {
    const ind = indicator(ac);
    const onPrice = ac.parent?.name === "cac:Price";
    if (onPrice) {
      if (ind !== "false") fail("ibr-083", ac, { found: ind });
      const b = num(ac, "cbc:BaseAmount");
      const a = num(ac, "cbc:Amount");
      const pr = num(ac.parent, "cbc:PriceAmount");
      if (b && a && pr && !eq(pr, sub(b, a))) fail("PEPPOL-EN16931-R046-SG", first(ac.parent, "cbc:PriceAmount"), { found: plain(pr), expected: plain(sub(b, a)) });
    }
    if (ind !== "true" && ind !== "false") { fail("ibr-082", ac, { found: ind || "(missing)" }); continue; }
    if (!first(ac, "cbc:Amount")) fail("ibr-031", ac);
    const code = first(ac, "cbc:AllowanceChargeReasonCode");
    if (code && norm(code.text) && !(ind === "true" ? CHARGE_REASONS : ALLOWANCE_REASONS).has(norm(code.text))) fail(ind === "true" ? "ibr-cl-20" : "ibr-cl-19", code, { found: norm(code.text) });
    if (all(ac, "cbc:AllowanceChargeReason").length > 1) fail("ibr-MAX1", ac, { message: "cbc:AllowanceChargeReason may occur only once here." });
    if (onPrice) continue;
    if (!first(ac, "cbc:AllowanceChargeReason") && !code) fail("ibr-033", ac);
    const mult = first(ac, "cbc:MultiplierFactorNumeric");
    const baseAmt = first(ac, "cbc:BaseAmount");
    if (mult && !baseAmt) fail("PEPPOL-EN16931-R041-SG", ac);
    if (!mult && baseAmt) fail("PEPPOL-EN16931-R042-SG", ac);
    const [md, bd] = [mult && parseDec(mult.text), baseAmt && parseDec(baseAmt.text)];
    if (md && bd) {
      const want = percentOf(bd, md);
      const got = num(ac, "cbc:Amount") ?? ZERO;
      if (cmp(abs(sub(got, want)), SLACK) > 0) fail("PEPPOL-EN16931-R040-SG", first(ac, "cbc:Amount") ?? ac, { found: plain(got), expected: fixed(want) });
    }
  }

  // ---------- 8. GST breakdown ----------
  for (const tt of taxTotals) {
    const ta = num(tt, "cbc:TaxAmount");
    const subs = all(tt, "cac:TaxSubtotal");
    if (ta && subs.length) {
      const want = r2(sum(subs.map(x => num(x, "cbc:TaxAmount") ?? ZERO)));
      if (!eq(isCn ? r2(ta) : ta, want)) fail("BR-CO-14-GST-SG", first(tt, "cbc:TaxAmount"), { found: plain(ta), expected: fixed(want) });
    }
  }
  for (const st of subtotals) {
    const taxable = num(st, "cbc:TaxableAmount");
    const tax = num(st, "cbc:TaxAmount");
    if (!first(st, "cbc:TaxableAmount")) fail("BR-45-GST-SG", st);
    if (!first(st, "cbc:TaxAmount")) fail("BR-46-GST-SG", st);
    const cat = all(st, "cac:TaxCategory").find(c => textOf(c, "cac:TaxScheme/cbc:ID") === "GST" && first(c, "cbc:ID"));
    if (!cat) { fail("BR-47-GST-SG", st, { found: textOf(st, "cac:TaxCategory/cac:TaxScheme/cbc:ID") || "(missing)" }); continue; }
    const code = textOf(cat, "cbc:ID");
    const pctNode = first(cat, "cbc:Percent");
    const pct = pctNode ? parseDec(pctNode.text) : null;
    if (!pctNode && GST_CODES[code]?.rate) fail("SGPAY-GST-PERCENT", cat);

    if (tax && taxable) {
      const roundedPct = pct ? round(pct, 0) : null;
      const want = pct ? r2(percentOf(taxable, pct)) : ZERO;
      // Official tolerance is 2.00 either way; the exact-cent check below is stricter.
      const officialOk = !roundedPct || roundedPct.n === 0n
        ? round(tax, 0).n === 0n
        : cmp(abs(sub(abs(tax), r2(percentOf(abs(taxable), pct!)))), parseDec("2")!) < 0;
      if (!officialOk) fail("BR-CO-17-GST-SG", first(st, "cbc:TaxAmount"), { found: plain(tax), expected: fixed(want) });
      else if (!eq(tax, want)) {
        // IRAS also accepts GST computed and rounded line by line.
        const perLine = pct
          ? sum(lines.filter(l => textOf(l, "cac:Item/cac:ClassifiedTaxCategory/cbc:ID") === code).map(l => r2(percentOf(num(l, "cbc:LineExtensionAmount") ?? ZERO, pct))))
          : ZERO;
        if (docAcs.length || !eq(tax, perLine)) fail("SGPAY-GST-EXACT", first(st, "cbc:TaxAmount"), { found: plain(tax), expected: fixed(want), message: `GST on ${fixed(taxable)} at ${pct ? plain(pct) : "0"}% is ${fixed(want)}, not ${plain(tax)}.` });
      }
    }
    if (code === "NG") {
      const want = add(
        sum(lines.filter(l => all(l, "cac:Item/cac:ClassifiedTaxCategory").some(c => textOf(c, "cbc:ID") === "NG")).map(l => num(l, "cbc:LineExtensionAmount") ?? ZERO)),
        sum(docAcs.filter(a => all(a, "cac:TaxCategory").some(c => textOf(c, "cbc:ID") === "NG")).map(a => {
          const v = num(a, "cbc:Amount") ?? ZERO;
          return indicator(a) === "true" ? v : { n: -v.n, s: v.s };
        })),
      );
      if (taxable && !eq(taxable, want)) fail("BR-NG-08-GST-SG", first(st, "cbc:TaxableAmount"), { found: plain(taxable), expected: fixed(want) });
      if (tax && tax.n !== 0n) fail("BR-NG-09-GST-SG", first(st, "cbc:TaxAmount"), { found: plain(tax), expected: "0.00" });
    }
  }

  // GST rate for the category and date, on lines, allowances, and the breakdown
  if (isRealDate(issued)) {
    const std = String(gstRateOn(issued));
    for (const cat of [...docCats, ...lineCats]) {
      const code = textOf(cat, "cbc:ID");
      const pct = num(cat, "cbc:Percent");
      const known = Object.hasOwn(GST_CODES, code) ? GST_CODES[code] : null;
      if (!known || !pct) continue;
      const want = known.rate === 9 ? std : "0";
      if (!eq(pct, parseDec(want)!)) {
        fail("SGPAY-GST-RATE", first(cat, "cbc:Percent"), {
          message: known.rate === 9 ? `Category ${code} on ${issued} must be ${std}%, not ${plain(pct)}%.` : `Category ${code} must be 0%, not ${plain(pct)}%.`,
          found: plain(pct),
          expected: want,
        });
      }
    }
  }

  // Breakdown must cover the lines exactly, per category and rate
  if (mainTax.length === 1) {
    const key = (c: XmlNode | null) => `${textOf(c, "cbc:ID")}|${plain(num(c, "cbc:Percent") ?? ZERO)}`;
    const want = new Map<string, Dec>();
    const bump = (k: string, v: Dec) => want.set(k, add(want.get(k) ?? ZERO, v));
    for (const l of lines) bump(key(first(l, "cac:Item/cac:ClassifiedTaxCategory")), num(l, "cbc:LineExtensionAmount") ?? ZERO);
    for (const a of docAcs) {
      const v = num(a, "cbc:Amount") ?? ZERO;
      bump(key(first(a, "cac:TaxCategory")), indicator(a) === "true" ? v : { n: -v.n, s: v.s });
    }
    const have = new Map<string, Dec>();
    for (const st of all(mainTax[0], "cac:TaxSubtotal")) {
      const k = key(first(st, "cac:TaxCategory"));
      have.set(k, add(have.get(k) ?? ZERO, num(st, "cbc:TaxableAmount") ?? ZERO));
    }
    for (const k of new Set([...want.keys(), ...have.keys()])) {
      const [code, rate] = k.split("|");
      const [w, h] = [r2(want.get(k) ?? ZERO), r2(have.get(k) ?? ZERO)];
      if (!eq(w, h) && code !== "NG" && code) {
        fail("SGPAY-GST-BASE", mainTax[0], { message: `GST category ${code} at ${rate}%: lines add up to ${fixed(w)} but the breakdown says ${fixed(h)}.`, found: fixed(h), expected: fixed(w) });
      }
    }
  }

  // ---------- 9. Totals ----------
  const lmt = first(doc, "cac:LegalMonetaryTotal");
  if (lmt) {
    const t = (n: string) => num(lmt, `cbc:${n}`);
    for (const [n, rule] of [["LineExtensionAmount", "ibr-012"], ["TaxExclusiveAmount", "ibr-013"], ["TaxInclusiveAmount", "ibr-014"], ["PayableAmount", "ibr-015"]] as const) {
      if (!first(lmt, `cbc:${n}`)) fail(rule, lmt);
    }
    const [le, te, ti, pa] = [t("LineExtensionAmount"), t("TaxExclusiveAmount"), t("TaxInclusiveAmount"), t("PayableAmount")];
    const wrong = (rule: string, node: string, got: Dec, want: Dec) => fail(rule, first(lmt, `cbc:${node}`) ?? lmt, { found: plain(got), expected: fixed(want) });
    const lineSum = r2(sum(lines.map(l => num(l, "cbc:LineExtensionAmount") ?? ZERO)));
    if (le && !eq(le, lineSum)) wrong("ibr-co-10", "LineExtensionAmount", le, lineSum);
    for (const [el, v, rule] of [["AllowanceTotalAmount", "false", "ibr-co-11"], ["ChargeTotalAmount", "true", "ibr-co-12"]] as const) {
      const acs = docAcs.filter(a => indicator(a) === v);
      const want = r2(sum(acs.map(a => num(a, "cbc:Amount") ?? ZERO)));
      const got = t(el);
      if (got ? !eq(got, want) : acs.length > 0 && !first(lmt, `cbc:${el}`)) wrong(rule, el, got ?? ZERO, want);
    }
    if (le && te) {
      const want = r2(sub(add(le, t("ChargeTotalAmount") ?? ZERO), t("AllowanceTotalAmount") ?? ZERO));
      if (!eq(te, want)) wrong("ibr-co-13", "TaxExclusiveAmount", te, want);
    }
    const docTax = taxTotals.map(x => first(x, "cbc:TaxAmount")).find(n => n?.attrs.currencyID === cur);
    const gst = docTax ? parseDec(docTax.text) : null;
    if (te && ti) {
      if (!gst) fail("BR-CO-15-GST-SG", taxTotals[0] ?? lmt, { message: `The GST total in ${cur || "the invoice currency"} is missing.`, fix: "Add cac:TaxTotal/cbc:TaxAmount in the invoice currency." });
      else if (!eq(ti, r2(add(te, gst)))) wrong("BR-CO-15-GST-SG", "TaxInclusiveAmount", ti, add(te, gst));
    }
    if (ti && pa) {
      const want = r2(add(sub(ti, t("PrepaidAmount") ?? ZERO), t("PayableRoundingAmount") ?? ZERO));
      if (!eq(pa, want)) wrong("ibr-co-16", "PayableAmount", pa, want);
    }
    if (first(doc, "cac:PrepaidPayment") && !first(lmt, "cbc:PrepaidAmount")) fail("ibr-093", lmt);
  }
  for (const [path, el] of TWO_DP_PATHS) {
    for (const n of all(doc, `${path}/${el}`)) {
      if (decimals(n.text.trim()) > 2) fail("BR-DEC", n, { found: norm(n.text) });
    }
  }
  // Currency on every amount
  for (const n of everything) {
    if (!AMOUNT_ELEMENTS.includes(n.name)) continue;
    const c = n.attrs.currencyID;
    if (c === undefined || !CURRENCIES.has(c)) fail("ibr-cl-03", n, { found: c ?? "(missing)" });
    // A TaxTotal in the tax currency is the one legitimate exception.
    const taxTotal = n.name === "cbc:TaxAmount" && n.parent?.name === "cac:TaxTotal" ? n.parent : null;
    if (c !== undefined && cur && c !== cur && !(taxTotal && taxCur && c === taxCur)) fail("ibr-126", n, { found: c, expected: cur });
    else if (c === undefined && cur) fail("ibr-126", n, { found: "(missing)", expected: cur });
  }

  // ---------- 10. Payment ----------
  for (const pm of byName("cac:PaymentMeans")) {
    const n = first(pm, "cbc:PaymentMeansCode");
    const code = norm(n?.text);
    if (!n) { fail("ibr-049", pm); continue; }
    if (code && !PAYMENT_MEANS.has(code)) fail("BR-CL-16-SG", n, { found: code });
    const acct = first(pm, "cac:PayeeFinancialAccount");
    if ((code === "30" || code === "58") && acct && !textOf(acct, "cbc:ID")) fail("BR-50-SG", acct);
    if ((code === "49" || code === "59") && !first(pm, "cac:PaymentMandate/cbc:ID")) fail("PEPPOL-EN16931-R061-SG", pm);
  }
  if (all(doc, "cac:PaymentMeans/cac:CardAccount").length > 1) fail("ibr-066", doc);
  if (all(doc, "cac:PaymentMeans/cac:PaymentMandate").length > 1) fail("ibr-067", doc);
  for (const n of byName("cbc:PrimaryAccountNumberID")) if (norm(n.text).length > 10) fail("BR-51-SG", n);

  // ---------- 11. Periods, references, attachments ----------
  for (const per of byName("cac:InvoicePeriod")) {
    const [a, b] = [textOf(per, "cbc:StartDate"), textOf(per, "cbc:EndDate")];
    if (a && b && b < a) fail("ibr-029", per, { found: `${a} to ${b}` });
    if (!first(per, "cbc:StartDate") && !first(per, "cbc:EndDate") && !(per.parent === doc && first(per, "cbc:DescriptionCode"))) fail("ibr-co-19", per);
  }
  for (const code of ["130", "50"]) {
    const hits = addRefs.filter(r => textOf(r, "cbc:DocumentTypeCode") === code);
    if (hits.length > 1) fail("ibr-MAX1", hits[1], { message: `Only one cac:AdditionalDocumentReference may have type code ${code}.` });
  }
  for (const r of addRefs) {
    if (!textOf(r, "cbc:ID")) fail("ibr-052", r);
    if (all(r, "cbc:DocumentDescription").length > 1) fail("ibr-MAX1", r, { message: "cbc:DocumentDescription may occur only once here." });
    const codeNode = first(r, "cbc:DocumentTypeCode");
    if (!codeNode) continue;
    const code = norm(codeNode.text);
    const known = ["130", "sgdtotal-incl-gst", "sgdtotal-excl-gst"].includes(code) || (isCn && code === "50");
    if (!known) fail("UBL-SR-43-GST-SG", codeNode, { found: code });
    if (first(r, "cac:Attachment")) fail("BR-102-GST-SG", r);
    if (code === "130") {
      if (first(r, "cac:Attachment")) fail("ibr-071", r);
      if (first(r, "cbc:DocumentDescription")) fail("ibr-072", r);
    }
    for (const [tc, num_, id] of [["sgdtotal-incl-gst", "BR-100-GST-SG", "BR-103-GST-SG"], ["sgdtotal-excl-gst", "BR-101-GST-SG", "BR-104-GST-SG"]] as const) {
      if (code !== tc) continue;
      const desc = textOf(r, "cbc:DocumentDescription");
      if (!parseDec(desc) || decimals(desc) > 2) fail(num_, r, { found: desc });
      if (textOf(r, "cbc:ID") !== "SGD") fail(id, r, { found: textOf(r, "cbc:ID") });
    }
  }
  for (const r of all(doc, "cac:BillingReference")) {
    if (!first(r, "cac:InvoiceDocumentReference/cbc:ID")) fail("ibr-055", r);
    if (all(r, "cac:InvoiceDocumentReference").length > 1) fail("ibr-MAX1", r, { message: "cac:InvoiceDocumentReference may occur only once here." });
  }
  for (const a of all(doc, "cac:Delivery/cac:DeliveryLocation/cac:Address")) if (!first(a, "cac:Country/cbc:IdentificationCode")) fail("ibr-057", a);
  for (const n of byName("cbc:EmbeddedDocumentBinaryObject")) {
    if (n.attrs.mimeCode === undefined) fail("ibr-074", n);
    else if (!MIME_TYPES.has(n.attrs.mimeCode)) fail("ibr-cl-24", n, { found: n.attrs.mimeCode });
    if (n.attrs.filename === undefined) fail("ibr-075", n);
  }

  return report();
}

/** Plain-text report for a terminal. */
export function formatValidationReport(r: ValidationReport): string {
  const head = r.valid
    ? `PASS  ${r.documentType} ${r.invoiceNumber ?? ""} meets ${r.spec}${r.warnings ? ` with ${r.warnings} warning${r.warnings === 1 ? "" : "s"}` : ""}.`
    : `FAIL  ${r.errors} error${r.errors === 1 ? "" : "s"}, ${r.warnings} warning${r.warnings === 1 ? "" : "s"} against ${r.spec}.`;
  const body = r.diagnostics.flatMap(d => [
    "",
    `${d.severity === "error" ? "ERROR" : "WARN "} ${d.rule} (line ${d.line}, ${d.term})`,
    `  ${d.message}`,
    ...(d.found !== undefined ? [`  Found: ${d.found}${d.expected !== undefined ? `   Expected: ${d.expected}` : ""}`] : []),
    `  Fix: ${d.fix}`,
    `  At: ${d.path}`,
  ]);
  return [head, ...body].join("\n");
}
