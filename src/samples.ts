// Sample data for docs, tests, and the playground. All companies, UENs, and accounts are made up.

import type { InvoiceInput } from "./pint-sg-xml.ts";

export const SAMPLE_INVOICE: InvoiceInput = {
  invoice_number: "INV-2026-0042",
  issue_date: "2026-12-11",
  due_date: "2027-01-10",
  purchase_order: "PO-7788",
  seller: {
    name: "Example Automation Pte. Ltd.",
    uen: "202000000A",
    gst_number: "202000000A",
    address: { street: "1 Sample Road, #01-01", postal_code: "000001" },
    email: "billing@example.com",
  },
  buyer: {
    name: "Example Buyer Pte. Ltd.",
    uen: "201500000C",
    address: { street: "2 Sample Street", postal_code: "000002" },
  },
  lines: [
    { description: "Conveyor sensor kit", quantity: 12, unit: "H87", unit_price: "148.50" },
    { description: "On-site calibration", quantity: "3.5", unit: "HUR", unit_price: "120.00" },
  ],
  payment: { paynow_uen: "202000000A", bank_account: "000000001", account_name: "EXAMPLE AUTOMATION PTE. LTD.", bank_name: "Example Bank" },
};
