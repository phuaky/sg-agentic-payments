# AGENTS.md

Instructions for AI coding agents (Claude Code, Codex, Cursor, Antigravity) operating in this repository.

- Read `SKILL.md` for the exact `sgpay` invoicing, PayNow QR, Peppol lookup, PINT-SG XML, and bank reconciliation workflow.
- Read `GUIDE.md` for the Singapore 2026–2027 B2B payments architecture (S$0 two-account stack, eGIRO, InvoiceNow, and AP automation).
- The MCP server is `src/mcp-server.ts`. Its tools are in `src/mcp-tools.ts`.
- Before you finish a change, run `bun run check`. After a change to `playground/` or to a module that it uses, also run `bun run build:playground` and `bun scripts/verify-playground.ts`.
- After a change to `src/pint-sg-validate.ts`, run `bun run crosscheck`. It must report 0 false passes and 0 false alarms.
- Runtime dependencies stay at zero. All money is exact decimals (`src/decimal.ts`), never floats.
- Keep all real company data, bank details, invoices, and CSV exports inside `./data/` (gitignored). Never commit real UENs, account numbers, or client PII to git.
- Default to `--draft` until the founder confirms the invoice is ready to number and send.
- Never send emails, WhatsApp messages, or outgoing bank payouts without explicit founder approval.
