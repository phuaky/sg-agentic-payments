# The Agentic Guide to Payments in Singapore (2026–2027)

*Written in ASD-STE100 style for AI-native small-business founders operating a Singapore Pte. Ltd.*

---

## 1. The problem

Small founders lose hours each week to two manual loops:

1. **Receiving money (AR):** Write a PDF, chase the customer, export a bank CSV, and match transfers by hand.
2. **Paying money (AP):** Log in to a legacy corporate bank portal, type account numbers, wait for OTP tokens, and chase receipts.

Most founders solve this by paying monthly software fees plus 1% to 3.4% payment-gateway fees on every local transfer. In Singapore, you do not need to pay those fees for local B2B bank transfers.

---

## 2. What open-source replaces vs. what stays regulated

Know the line between software (which you can own for S$0) and licensed financial rails (which MAS regulates).

### Replace with open-source (S$0 fee)
- **Dynamic PayNow QR generation:** Singapore PayNow QR codes follow the public EMVCo Merchant-Presented Mode (SGQR) specification. Generate per-invoice QR codes offline with your company UEN, a locked SGD amount, and a locked invoice reference (`src/paynow-qr.ts`).
- **Invoice PDF & WhatsApp snippet generation:** Render clean single-page A4 PDFs, standalone QR PNGs for mobile WhatsApp users, and plain-text copy blocks (`src/invoice-core.ts`).
- **Peppol / InvoiceNow lookup:** Query the live Peppol network (DNS, then the buyer's SMP) by Singapore UEN (`0195:SGUEN<UEN>`) to see if a buyer accepts structured e-invoices (`src/peppol-lookup.ts`). The public Peppol Directory is voluntary, so a company that is not in it can still be on the network.
- **PINT-SG / UBL 2.1 XML generation and validation:** Convert invoice JSON into structured Peppol XML, and check it against the PINT-SG rules before an Access Point does (`src/pint-sg-xml.ts`, `src/pint-sg-validate.ts`).
- **Bank CSV credit reconciliation:** Match incoming credits to open invoices by exact amount plus locked invoice reference or payer name (`src/reconcile-core.ts`).

### Keep on licensed rails (MAS / ABS boundaries)
- **Card acquiring (Visa, Mastercard, Apple Pay):** Requires a licensed payment processor (Stripe, HitPay, or Airwallex).
- **PayNow Gen2 app-to-app deep linking & instant webhooks:** Direct bank corporate APIs require enterprise onboarding. Small businesses get hosted deep links through a licensed gateway (HitPay at `0.65% + S$0.30` from S$100, Stripe at `1.3%`, or Airwallex at `S$0.50 + payment method fee`).
- **eGIRO direct debit pulls:** Requires registration as a bank Billing Organisation or an aggregator (such as HitPay).
- **Peppol network transmission:** You can generate PINT-SG XML yourself, but sending it across the Peppol AS4 network requires an IMDA-accredited Access Point (such as Storecove API or a free IMDA InvoiceNow-Ready Solution Provider).

---

## 3. The S$0/month two-account banking stack

A key Singapore regulatory distinction shapes your setup:

- **MAS-licensed banks** (DBS, OCBC, UOB, ANEXT Bank, MariBank) can register your bare ACRA UEN as a native **PayNow Corporate** receiving proxy and handle **IRAS / CPF GIRO**. However, their corporate APIs are either closed to micro-SMEs or locked behind enterprise compliance.
- **MAS Major Payment Institutions (MPIs)** (Airwallex, Aspire, Wise Business, Revolut Business) give you modern **REST APIs, webhooks, capped virtual cards, and OCR bill pay**. However, they cannot register your bare ACRA UEN as a native PayNow Corporate proxy.

Run a **two-account stack** for **S$0/month**:

| Role | Recommended Provider | Monthly Fee | Why |
|---|---|---:|---|
| **1. Primary SGD receiving vault** | **ANEXT Bank** or **MariBank Business** *(or existing traditional bank if already on MNC vendor lists)* | **S$0** | MAS-licensed bank. Native bare-UEN PayNow Corporate (`0%` incoming fee). Free unlimited FAST. IRAS/CPF compatibility. |
| **2. Agentic operating & AP hub** | **Airwallex (Explore)** or **Aspire** | **S$0** | Self-serve REST API and webhooks. Multi-currency accounts (USD/EUR/MYR). Capped virtual cards per vendor. OCR Bill Pay with 1-tap mobile approval. |

*Check each bank's current fees and features before you decide. They change.*

*Note on legacy banks:* Traditional accounts such as OCBC Business Growth cost S$10/month (S$120/year) after the first 2 months, charge fall-below fees if the monthly average balance drops below the threshold (S$20/month below S$1,000 on OCBC Business Growth), and lack self-serve SME APIs. OCBC is also discontinuing built-in InvoiceNow on OCBC Velocity on 15 March 2027. However, if listed or mid-market buyers already have your local bank details on file, keeping that account for S$120/year avoids triggering formal vendor bank-change reviews across corporate AP teams. If you do migrate off a legacy bank, open the new S$0 account first, wait for all open invoices to clear, move your UEN PayNow registration, and update client vendor records before closing the old account.

### Published 2026 Singapore bank and gateway fees (verified Dec 2026)

All rates below were verified against each provider's published Singapore fee schedule in December 2026. Check the linked source before opening an account, because banks revise waivers and promotions.

#### Corporate banks (FAST and PayNow Corporate)

| Bank & Account / Portal | Account & Fall-Below Fees | Outgoing FAST | PayNow Corporate (In / Out) | Source |
|---|---|---|---|---|
| **OCBC Business Growth / Velocity** | `S$10/month` (first 2 months waived). Fall-below `S$20/month` if monthly avg balance < `S$1,000` (`S$50/month` if < `S$50,000` with interest promo). | First `80/month` free via Velocity; `S$0.50/txn` from 81st onward. | In: `S$0` (standard `S$0.20/txn`, waived till 31 Dec 2028). Out: FAST/GIRO fee (`S$0.20` lookup fee waived till 31 Dec 2028). | [OCBC Account](https://www.ocbc.com/business-banking/smes/accounts/business-growth-account), [OCBC Pricing Guide](https://www.ocbc.com/business-banking/help-and-support/accounts-and-services/business-pricing-guide) (verified Dec 2026) |
| **DBS Business MCA / IDEAL** | Standard MCA: `S$50/year` + `S$40/month` service charge (waived if avg daily balance >= `S$10,000`). Starter Bundle (< 3 yrs inc.): `S$10/month`, `S$0` fall-below. | Standard MCA: First `50/month` free via IDEAL; `S$0.50/txn` thereafter. Starter Bundle: Unlimited free non-bulk FAST via IDEAL. | In: `S$0` (waived till 31 Dec 2028; bank reserves `S$0.20` right for certain use cases). Out: FAST (`S$0.50/txn` outside free tier) or GIRO (`S$0.20/txn`); lookup waived till 31 Dec 2028. | [DBS SME Pricing Guide PDF](https://www.dbs.com.sg/documents/276102/282855/pricing-guide.pdf) (verified Dec 2026) |
| **UOB eBusiness / Infinity** | `S$35/calendar year` (waived in opening year). Fall-below `S$15/month` if avg daily balance < `S$5,000` (waived for first 12 months). | Standard `S$0.50/txn`; eBusiness rebates `S$0.50/txn` on up to `60/month` outgoing FAST/PayNow via Infinity or UOB SME App. | In (FAST): `S$0` (standard `S$0.20/txn`, waived till 31 Dec 2028); In (GIRO): free. Out (FAST): `S$0.50/item` (within 60/mo rebate on eBusiness); lookup waived. | [UOB eBusiness](https://www.uob.com.sg/business/accounts/uob-ebusiness-account.page), [UOB PayNow Corporate](https://www.uob.com.sg/business/transact/payments/paynow-corporate.page) (verified Dec 2026) |

#### Payment gateways and multi-currency operating accounts

| Provider | Monthly Fee | PayNow (Online) | eGIRO / Direct Debit | Cards & Domestic SGD Transfers | Source |
|---|---|---|---|---|---|
| **HitPay Singapore** | `S$0` (pay-per-transaction) | `0.65% + S$0.30` (>= `S$100`); `0.9%` min `S$0.20` (< `S$100`) | `0.65% + S$2.25` per GIRO recurring debit | Online cards: Domestic `2.8% + S$0.50`, International `3.65% + S$0.50` (+`2%` FX). | [HitPay SG Pricing](https://hitpayapp.com/sg/pricing) (verified Dec 2026) |
| **Stripe Singapore** | `S$0` (pay-as-you-go) | `1.3%` per successful transfer (SGD domestic) | Not listed as a standard self-serve Singapore method (use HitPay or a bank billing setup for eGIRO) | Online cards: Domestic `3.4% + S$0.50`, International `+0.5%`, currency conversion `+2%`. | [Stripe SG Pricing](https://stripe.com/en-sg/pricing), [Stripe SG Local Methods](https://stripe.com/en-sg/pricing/local-payment-methods) (verified Dec 2026) |
| **Airwallex Singapore** | `S$0/month` (Explore); `S$79/month` (Grow) | Local payment method acceptance: `S$0.50 + payment method fee` | Not offered for Singapore eGIRO collections | Domestic SGD local transfers: `S$0` (free local rails). Corporate cards: `0%` FX fee in held currencies (`0.4%` FX markup on major pairs). Online card acquiring: Domestic `3.30% + S$0.50`, International `3.60% + S$0.50`. | [Airwallex SG Pricing](https://www.airwallex.com/en-sg/pricing) (verified Dec 2026) |

---

## 4. Receiving money (AR) by buyer type

Different buyers pay through different channels. Match the rail to the buyer.

### A. One-off SME setup & milestone invoices (S$1,000 – S$15,000)
- **Rail:** Direct **Dynamic PayNow QR** (`0%` fee, instant FAST settlement up to S$200,000/txn).
- **How to send:** Attach the invoice PDF **and** the standalone `-paynow-qr.png` image in WhatsApp or email. Paste the generated copy-ready payment message.
- **Why it works:** On desktop, the buyer scans the QR on screen. On mobile, the buyer saves the QR PNG to Photos and imports it in DBS, OCBC, or UOB. Amount and invoice reference are locked, so reconciliation requires zero remittance emails.

### B. Monthly recurring retainers & SaaS (S$150 – S$2,000/month)
- **Do not** send 12 manual PDFs per year. Chasing monthly transfers leaks cash and time.
- **Rail option 1 (SMEs comfortable with cards):** **Stripe Subscriptions (SGD)** or **HitPay Recurring**. Auto-charges the buyer's corporate card every month and fires a webhook when paid.
- **Rail option 2 (Companies that refuse cards for S$500–S$2,000/mo):** **eGIRO** through an aggregator (such as HitPay). You send one link. The buyer logs in to their bank with Singpass or digital token and approves the mandate in under 3 minutes. Monthly collections pull automatically.

### C. Mid-market & enterprise AP departments (PO-based)
- **Check Peppol first:** Run `sgpay peppol --uen <BUYER_UEN>` before you send the first invoice.
- **If registered on InvoiceNow (Peppol):** Generate structured **PINT-SG XML** (`sgpay pint-xml <INV-NO>`) and send it through an IMDA-accredited Access Point (Storecove API or a free IMDA IRSP package). The invoice drops directly into their SAP, NetSuite, Xero, or AutoCount AP ledger with zero manual re-keying.
- **If not on Peppol:** Send the corporate-layout PDF (`billingType: "corporate"`), which places the PO number, bank account, bank/branch code, and SWIFT code at the top.

*[IRAS GST InvoiceNow timeline](https://www.iras.gov.sg/taxes/goods-services-tax-(gst)/gst-invoicenow-requirement)* (checked 12 December 2026):

| From | Who must send invoice data to IRAS through InvoiceNow |
|---|---|
| 1 Nov 2025 | Companies that register for GST voluntarily within 6 months of incorporation |
| 1 Apr 2026 | All new voluntary GST registrants |
| 1 Apr 2028 | New compulsory registrants, and existing businesses with annual supplies of S$200,000 or less |
| 1 Apr 2029 | Existing businesses with annual supplies of S$1 million or less |
| 1 Apr 2030 | Existing businesses with annual supplies of S$4 million or less |
| 1 Apr 2031 | All other GST-registered businesses, and GST groups |

---

## 5. Paying money (AP) with near-zero desk time

Eliminate manual bank-portal logins with three layers:

1. **One virtual card per vendor or agent (Airwallex / Aspire):** Issue a separate virtual card for cloud hosting, AI APIs, and software tools. Set a hard monthly spend limit on each card. Bills pay themselves, receipts attach automatically, and a compromised or runaway tool cannot exceed its cap.
2. **OCR Bill Pay + 1-tap approval:** Forward every local vendor PDF to your Aspire or Airwallex bill-pay inbox. OCR extracts the payee, bank account, amount, and due date and stages the FAST payout. You approve in one tap on your phone.
3. **API-assisted agent staging:** Connect your local payables CLI to the Airwallex or Aspire REST API. Your agent checks balances, creates draft payouts from approved bills, and notifies you for human approval. Never give an agent unilateral payout execution without a hard cap or human sign-off.

---

## 6. USD / SGD FX and multi-currency realities (first principles)

Founders who bill in USD or pay USD software bills often hunt for a single "0% FX" account. No single venue in Singapore does all three jobs at once:

| Venue | Receives corporate USD cleanly | Moves USD out free | Converts near spot |
|---|---|---|---|
| **Local Big-3 bank** (DBS, OCBC, UOB) | Yes | Only to another account at the same bank | No (typical spread ~`0.3%` hidden in the rate) |
| **Airwallex** (`S$0/mo` Explore) | Yes (US/global local details) | Low/zero local rails | No (`0.40%` on major pairs; `0%` card FX fee) |
| **Wise Business** (`S$99` one-time setup) | Yes (US/global local details; `US$6.11` per incoming USD wire) | Small transfer fee | Near-low (`~0.18%` to `0.23%`) |
| **Revolut Business** (`S$0` to `S$417/mo`) | Yes | Plan-limited | Only inside a tight monthly cap (`0.6%` above cap on lower tiers) |
| **Interactive Brokers (IBKR)** | **No** (own-name deposits only) | Yes (collects USD at DBS) | Yes (`0.2 bps`, min `US$2`), but 3 to 6 working days and account-lock risk if used only to convert and withdraw |

### Why corporate buyers push back on non-bank USD accounts

Nothing legally stops a listed company from paying a Singapore supplier's Wise or Airwallex USD account. In practice, corporate AP teams often reject or delay the switch for four reasons:

1. **Vendor change controls:** Changing bank details requires formal sign-off, proof of account, and callback checks.
2. **Fraud red flags:** A Singapore Pte. Ltd. asking to be paid into a US partner bank matches common invoice-fraud patterns.
3. **Bank-only treasury rules:** Some corporate policies allow payouts only to licensed banks (fintech MPIs are payment institutions, not banks).
4. **Higher payer fees:** Switching away from a local bank can turn a free domestic bank-to-bank USD transfer into an international wire with fees on both ends.

### Match your FX setup to your actual volume

Do not optimize the wrong leak:

- **Small AI founders (under ~US$5,000/month in USD software and cloud spend):**
  FX spread is small (`0.40%` on US$500 is US$2). The real leaks are **fall-below bank fees**, **~3% foreign-currency markups on local bank cards**, and **mixing personal cards with company expenses** (which forces you to reconstruct director capital contributions at year end).
  **Simple fix:** Keep your local bank for customer receipts. Top up a `S$0` **Airwallex Explore** (or **Aspire**) virtual company card via FAST and move all USD software subscriptions onto it.
- **High-volume USD B2B SMEs (S$100,000 to S$1,000,000+ tickets):**
  Wiring USD out of a local bank to a fintech just to convert often loses money once outward wire fees apply (standard corporate outward USD wires can reach ~`S$260` with commission in lieu of exchange; accounts such as DBS Business Multi-Currency Account reduce outward wires to a flat `S$30`).
  **Better levers:** Keep corporate USD receipts at your local bank, negotiate a rate directly with your bank's FX desk on large tickets (using Wise's published `~0.18%` rate as a reference), and move idle USD out of a `0%` current account into short-term USD fixed deposits or Treasury bills.

*Note on Singapore holding limits:* The `S$20,000` e-wallet holding cap under MAS rules applies to personal accounts, not registered business accounts.

---

## 7. Frontier agentic payment rails (2026–2027)

Global protocols are emerging for autonomous machine-to-machine spend:

- **Scoped agent card tokens:** Stripe Agentic Commerce Protocol (ACP), Visa Intelligent Commerce, and Mastercard Agent Pay issue single-use tokenized cards with strict merchant and dollar caps. Useful for autonomous SaaS, compute, and travel bookings.
- **HTTP `402` micropayments (x402):** Open standard (Coinbase / Cloudflare / Linux Foundation) for sub-dollar API and data calls over stablecoins without human clicks.

**Pragmatic rule for 2026–2027:** Use capped virtual cards and emerging agent protocols for *your own* software/API spend. Keep Singapore B2B customer collections on **PayNow QR, eGIRO, FAST, and InvoiceNow (Peppol)**. Those are the rails your buyers' finance teams trust today.

---

## 8. Operational safety checklist for AI agents

Follow these five rules when an AI agent manages billing files:

1. **Draft first:** Run `sgpay invoice ... --draft` until the buyer confirms scope in writing. Drafts never enter `register.json` and never contain a live QR code.
2. **Human approval gate:** An agent prepares PDFs, QR codes, XML files, and draft messages. The founder approves and sends.
3. **Append-only ledger:** Never delete or edit a sent invoice. Void unpaid errors (`sgpay void`) and issue a new number.
4. **Dry-run reconciliation:** Run `sgpay reconcile --dry-run` before committing bank matches if you inspect a new CSV format.
5. **No secrets in git:** Keep `data/`, `billing.json`, `register.json`, and `bank-exports/` strictly local and ignored by git.
