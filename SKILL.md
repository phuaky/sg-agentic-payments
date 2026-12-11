---
name: sg-agentic-payments
description: Generate zero-fee Singapore PayNow Corporate QR codes, ASD-STE100 A4 invoice PDFs, Peppol/InvoiceNow lookups, UBL 2.1 PINT-SG XML, and bank CSV reconciliation with the sgpay CLI or the sg-payments MCP server.
---

# sg-agentic-payments Skill

Use this skill when a Singapore small-business founder asks to:
- Generate a dynamic PayNow Corporate QR code (UEN or mobile, locked amount and reference, 0% gateway fee).
- Create a clean ASD-STE100 A4 invoice PDF with embedded PayNow QR and a WhatsApp payment message.
- Check if a Singapore buyer is registered on InvoiceNow (Peppol).
- Make or check UBL 2.1 / PINT-SG XML for InvoiceNow.
- Reconcile incoming bank CSV credits against open invoices.

## MCP tools

If the `sg-payments` MCP server is connected, use its tools: `sg_paynow_qr`, `sg_peppol_lookup`, `sg_invoicenow_generate`, `sg_invoicenow_validate`, `sg_invoice_html`, `sg_bank_reconcile`. They keep no records. Use the CLI below when you need invoice numbers and a payment register.

- Never invent a UEN, bank account, address, or PO number. Ask the founder.
- Show the UEN, the amount, and the reference to the founder before you share a QR code.
- If validation fails, apply the `fix` in each diagnostic, then validate again. Do not tell the founder that IRAS accepts the file: the Access Point makes the final check.
- A bank match is a suggestion. Ask the founder before you record a payment.

## Setup (first run)

1. Run `bun src/cli.ts init` to create `./data/billing.json` (gitignored).
2. Ask the founder for their company legal name, ACRA UEN, business address, email, bank account details, and PayNow UEN. Write those values into `./data/billing.json`.
3. Never commit `./data/`, `billing.json`, `register.json`, `invoices/`, or `bank-exports/`.

## Core workflow

1. **Before scope sign-off:** Run `bun src/cli.ts invoice <client> --item "<Headline | Detail>" --amount <N> --draft`. Drafts never write to `register.json` and never include a live scannable QR code.
2. **Check Peppol for corporate buyers:** Run `bun src/cli.ts peppol --uen <BUYER_UEN>` before issuing a corporate invoice.
   `sgpay validate <file.xml>` checks any InvoiceNow file.
3. **Issue official invoice (after founder confirms):**
   ```bash
   bun src/cli.ts invoice <client> \
     --item "Milestone 1: Kickoff deposit (50%) | Scope: <short scope> | Deliverable: <short deliverable>" \
     --amount <N> \
     [--deposit] [--po <PO>] [--quote <REF>] [--pay-link <URL>] [--pint-xml]
   ```
4. **Hand off to founder:** Return the PDF path, standalone `-paynow-qr.png` path (for WhatsApp), and the printed copy-ready payment message. Never email or message a customer without explicit founder approval.
5. **Reconcile bank statement CSV:**
   - Preview first: `bun src/cli.ts reconcile <file.csv> --dry-run`
   - Apply matches after review: `bun src/cli.ts reconcile <file.csv>`

## Line-item writing rules (ASD-STE100)

- Write one short headline followed by 1 to 3 short bullet points separated by ` | `.
- Use active voice. Put one fact per bullet. Avoid long paragraphs and em dashes (U+2014).

## Hard safety rules

- Never execute outgoing money transfers or send emails/WhatsApp messages without explicit human approval.
- Never rewrite or delete a sent invoice in `register.json`. Use `bun src/cli.ts void <INV-NO> --reason "..."` and issue a new invoice.
