# Changelog

## 1.0.0

Added

- MCP server over stdio with six tools.
- InvoiceNow validator: 147 checks against Peppol PINT-SG 1.4.1, with the line and the fix for each error. New command: `sgpay validate`.
- Browser playground in one offline file.
- Live Peppol lookup through DNS and SMP. Before, it used only the voluntary Peppol Directory.

Fixed

- GST was in the e-invoice XML, but not in the invoice total or in the PayNow QR code. A GST-registered seller asked the buyer for too little. Now all three agree.
- GST e-invoices had no UUID or buyer reference, and a missing postcode became `000000`. The official rules reject that.
- All money is now exact decimals.
- `qr --amount abc` made a QR code with an open amount. Now it is an error.
- Bank matching: `INV-100` matched `INV-1001`, a dry run could match one invoice twice, an empty payer name matched every credit, and two equal credits on one day counted as one.
- A shortened payment reference never matches a bank statement, so a reference of more than 25 characters is now an error.

Changed

- `lookupPeppolByUen` returns one object, not a list.
- `invoice.total` in `register.json` is the amount payable, including GST. Re-create any GST invoice that version 0.1 made.
