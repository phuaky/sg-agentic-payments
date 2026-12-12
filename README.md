# sg-agentic-payments

Singapore payment tools for people and AI agents: PayNow QR codes, InvoiceNow e-invoices, A4 invoices, and bank matching.

![Version 1.0.0](https://img.shields.io/badge/version-1.0.0-11211d) ![MIT licence](https://img.shields.io/badge/licence-MIT-07664c) ![0 runtime dependencies](https://img.shields.io/badge/runtime_dependencies-0-07664c) ![MCP server](https://img.shields.io/badge/MCP-6_tools-1c4f8a) ![PINT-SG 1.4.1](https://img.shields.io/badge/Peppol_PINT--SG-1.4.1-c4122f)

**Try it with no install:** open the [live browser playground](https://phuaky.github.io/sg-agentic-payments/) (runs 100% in your browser, zero network requests), or open [`playground/index.html`](./playground/index.html) locally as one offline file.

## 30-second quickstart

You need [Bun](https://bun.sh). There is nothing else to install.

```bash
git clone https://github.com/phuaky/sg-agentic-payments.git && cd sg-agentic-payments

# A PayNow QR code with the amount and the reference locked
bun src/cli.ts qr --uen 202000000A --name "Example Automation" --amount 2400.18 --ref INV-2026-0042

# Can this company receive InvoiceNow e-invoices? Asks the live Peppol network.
bun src/cli.ts peppol --uen <BUYER-UEN>

# Does this e-invoice meet the Singapore rules?
bun src/cli.ts validate invoice.xml
```

Use your own UEN before you share a QR code. `202000000A` is a sample.

## Give it to your agent (MCP)

The MCP server runs on your computer over stdio. Replace `/path/to` with your folder.

**Claude Code**

```bash
claude mcp add sg-payments -- bun /path/to/sg-agentic-payments/src/mcp-server.ts
```

**Cursor** (`.cursor/mcp.json`) and **Claude Desktop** (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "sg-payments": {
      "command": "bun",
      "args": ["/path/to/sg-agentic-payments/src/mcp-server.ts"],
      "env": { "SGPAY_OUTPUT_DIR": "/path/to/invoices" }
    }
  }
}
```

**Codex** (`~/.codex/config.toml`)

```toml
[mcp_servers.sg-payments]
command = "bun"
args = ["/path/to/sg-agentic-payments/src/mcp-server.ts"]
```

No Bun? Node 23.6 or later runs the same file: use `"command": "node"`.

| Tool | What it does |
|---|---|
| `sg_paynow_qr` | Makes a PayNow QR code for a UEN or a mobile number. Returns the EMVCo payload, its decoded fields, and an SVG or PNG image. |
| `sg_peppol_lookup` | Asks the live Peppol network if a Singapore company can receive InvoiceNow invoices. |
| `sg_invoicenow_generate` | Builds a PINT-SG (UBL 2.1) invoice XML and validates it. |
| `sg_invoicenow_validate` | Checks any invoice or credit note XML. Returns the rule, the line, and the fix for each error. |
| `sg_invoice_html` | Makes a one-page A4 invoice with a PayNow QR code. |
| `sg_bank_reconcile` | Matches bank CSV credits to open invoices. Changes nothing. |

Then ask, for example:

> Check if UEN 2015xxxxxC is on InvoiceNow. If it is, make the e-invoice for PO-7788 and validate it. If it is not, make an A4 invoice with a PayNow QR code.

## The InvoiceNow validator

The validator makes 147 checks against Peppol PINT-SG 1.4.1, the Singapore e-invoice format. It is plain code with no AI, so the same file always gives the same answer.

```text
FAIL  1 error, 0 warnings against Peppol PINT-SG 1.4.1 (2026-06-08).

ERROR ibr-cl-23 (line 102, IBT-130 Unit)
  The unit code is not a UN/ECE code.
  Found: PCS
  Fix: Use H87 (piece).
```

It checks:

- the UBL 2.1 structure, element order, and data types
- the Peppol IDs (scheme `0195`, then `SGUEN` and the UEN)
- the GST codes, the GST rate on the invoice date, and the GST number
- the totals, with exact decimals and no floating-point money
- the mandatory fields, currency, dates, units, and payment codes

**How we tested it.** [`scripts/crosscheck-official.mjs`](./scripts/crosscheck-official.mjs) takes our sample and the official Peppol examples, breaks one thing at a time, and compares our answer with the official schematron. Result on 12 December 2026, over 15,691 documents:

| | Documents |
|---|---:|
| The official rules fail it, we pass it | 0 |
| The official rules pass it, we fail it on a Peppol rule (*) | 0 |
| Both list exactly the same rule IDs | 14,745 (94.0%) |

(*) Three rules are stricter here than in the official file, on purpose. The script names them and gives the reason. When an element is missing, we report that cause only and not each total that depends on it. That is most of the other 6%. The official stylesheet crashed on 1,494 more documents, so we could not compare those.

**What it does not prove.** A pass here is not an acceptance by IRAS or by your Access Point. The official schematron and your Access Point make the final check.

## Safe by design

- **No money moves.** The tools prepare documents. A person approves and pays in a bank app.
- **Nothing is sent.** Only `sg_peppol_lookup` uses the network.
- **Nothing is overwritten.** The MCP server writes a file only when you ask, only in `SGPAY_OUTPUT_DIR`, and never over an existing file.
- **Unclear payments go to a person.** A bank credit matches only when the amount is exact and the bank text names the invoice, the PO, or the payer.

## The command line

```bash
bun src/cli.ts init                       # create data/billing.json (ignored by git)
bun src/cli.ts invoice demo-sme --item "Setup | Scope: 20 files" --amount 2500 --draft
bun src/cli.ts pint-xml INV-20261211-01   # InvoiceNow XML for a saved invoice
bun src/cli.ts reconcile statement.csv --dry-run
bun src/cli.ts help                       # all commands
```

Google Chrome is needed only to print an invoice to PDF. Without it you get HTML.

## What open source cannot replace

- **Card payments** need a licensed processor.
- **eGIRO collections** need a bank billing arrangement or an aggregator.
- **InvoiceNow transmission** needs an IMDA-accredited Access Point. This toolkit makes and checks the XML. It does not send it.

IRAS is phasing in [InvoiceNow for GST-registered businesses](https://www.iras.gov.sg/taxes/goods-services-tax-(gst)/gst-invoicenow-requirement). New voluntary registrants are in scope since 1 April 2026. Existing businesses join in stages from 1 April 2028 to 1 April 2031. See [GUIDE.md](./GUIDE.md).

## The other side: checking what suppliers bill you

This toolkit helps you send a correct invoice. The invoices that you receive are a different problem. Someone must compare each one with the purchase order and the delivery order. [Matchdesk](https://workflowlab.sg/matchdesk) by [WorkflowLab](https://workflowlab.sg) does that check.

## Develop

```bash
bun install            # development tools only: TypeScript and types
bun run check          # typecheck and all tests
bun run build          # dist/cli.js and dist/mcp-server.js for plain Node
bun run build:playground
bun scripts/verify-playground.ts   # use the playground in headless Chrome
bun run crosscheck     # compare with the official Peppol rules (downloads them once)
```

Corrections to the rules are welcome. Open an issue with the XML, the rule ID, and the official text. Remove real company data first.

## License

MIT. Not affiliated with IRAS, IMDA, ABS, or OpenPeppol. This is not tax advice.
