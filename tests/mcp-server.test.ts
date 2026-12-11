// End-to-end: spawn the real MCP server process and talk JSON-RPC over stdio, as Claude or Cursor does.
// Runs twice: the TypeScript source under Bun, and the published bundle under Node.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { decodePayNowPayload } from "../src/paynow-qr.ts";
import { SAMPLE_INVOICE } from "../src/samples.ts";

const ROOT = join(import.meta.dir, "..");
const TMP = mkdtempSync(join(tmpdir(), "sgpay-mcp-"));
const OUT = join(TMP, "out");
const ENV = { ...process.env, SGPAY_PEPPOL_FIXTURE: join(ROOT, "tests/fixtures/peppol.json"), SGPAY_OUTPUT_DIR: OUT };

type Rpc = { jsonrpc: "2.0"; id: number | string | null; result?: any; error?: { code: number; message: string } };
type Call = { content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>; structuredContent?: any; isError?: boolean };

class Client {
  readonly proc;
  readonly lines: string[] = [];
  private id = 0;
  private waiting = new Map<number | string, (m: Rpc) => void>();
  readonly loose: any[] = [];
  private looseWaiters: Array<(m: any) => void> = [];
  constructor(cmd: string[]) {
    this.proc = Bun.spawn(cmd, { cwd: TMP, env: ENV, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    void this.read();
  }
  private async read() {
    const dec = new TextDecoder();
    let buf = "";
    for await (const chunk of this.proc.stdout as unknown as AsyncIterable<Uint8Array>) {
      buf += dec.decode(chunk, { stream: true });
      const parts = buf.split("\n");
      buf = parts.pop()!;
      for (const l of parts) {
        this.lines.push(l);
        const m = JSON.parse(l);
        const w = !Array.isArray(m) && m.id !== null ? this.waiting.get(m.id) : undefined;
        if (w) { this.waiting.delete(m.id); w(m); }
        else { const lw = this.looseWaiters.shift(); if (lw) lw(m); else this.loose.push(m); }
      }
    }
  }
  raw(s: string | Uint8Array) { this.proc.stdin.write(s); this.proc.stdin.flush(); }
  nextLoose(): Promise<any> {
    return this.loose.length ? Promise.resolve(this.loose.shift()) : new Promise(r => this.looseWaiters.push(r));
  }
  rpc(method: string, params?: unknown): Promise<Rpc> {
    const id = ++this.id;
    const p = new Promise<Rpc>(r => this.waiting.set(id, r));
    this.raw(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) }) + "\n");
    return p;
  }
  notify(method: string) { this.raw(JSON.stringify({ jsonrpc: "2.0", method }) + "\n"); }
  async call(name: string, args: unknown): Promise<Call> {
    const r = await this.rpc("tools/call", { name, arguments: args });
    if (r.error) throw new Error(`${r.error.code} ${r.error.message}`);
    return r.result as Call;
  }
  async close(): Promise<number> { this.proc.stdin.end(); return this.proc.exited; }
}

const NODE = Bun.which("node");
const TARGETS: Array<[string, string[]]> = [["source under Bun", [process.execPath, join(ROOT, "src/mcp-server.ts")]]];
if (NODE) TARGETS.push(["bundle under Node", [NODE, join(TMP, "dist/mcp-server.js")]]);

beforeAll(() => {
  const r = Bun.spawnSync([process.execPath, join(ROOT, "scripts/build.ts"), join(TMP, "dist")]);
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
});
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

const SAMPLE = SAMPLE_INVOICE;
const BANK_CSV = [
  "Account Details For:,Example Account",
  "Transaction date,Value date,Description,Debit (SGD),Credit (SGD)",
  "15/12/2026,15/12/2026,PAYNOW EXAMPLE BUYER INV-2026-0042,,\"2,400.18\"",
  "16/12/2026,16/12/2026,FAST EXAMPLE TWO INV-2026-0043,,500.00",
  "17/12/2026,17/12/2026,INTEREST CREDIT,,1.25",
  "18/12/2026,18/12/2026,SUPPLIER PAYMENT,88.00,",
].join("\n");

describe.each(TARGETS)("MCP stdio server: %s", (label, cmd) => {
  let c: Client;
  beforeAll(() => { c = new Client(cmd); });
  afterAll(async () => { await c.close(); });

  test("initialize negotiates the protocol version", async () => {
    const r = await c.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
    expect(r.result.protocolVersion).toBe("2025-06-18");
    expect(r.result.serverInfo).toMatchObject({ name: "sg-agentic-payments", version: pkg.version });
    expect(r.result.capabilities.tools).toBeDefined();
    expect((await c.rpc("initialize", { protocolVersion: "1999-01-01" })).result.protocolVersion).toBe("2025-11-25");
    c.notify("notifications/initialized");
    expect((await c.rpc("ping")).result).toEqual({});
  });

  test("tools/list returns six typed tools", async () => {
    const { tools } = (await c.rpc("tools/list")).result;
    expect(tools.map((t: any) => t.name)).toEqual([
      "sg_paynow_qr", "sg_peppol_lookup", "sg_invoicenow_generate", "sg_invoicenow_validate", "sg_invoice_html", "sg_bank_reconcile",
    ]);
    for (const t of tools) {
      expect(t.description.length).toBeGreaterThan(80);
      expect(t.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
      expect(t.outputSchema.type).toBe("object");
      for (const k of t.outputSchema.required) expect(t.outputSchema.properties).toHaveProperty(k);
      expect(t.annotations.destructiveHint).toBe(false);
      expect(t).not.toHaveProperty("run");
    }
  });

  test("sg_paynow_qr: payload, decoded fields, SVG, PNG", async () => {
    const args = { uen: "202000000a", name: "Example Automation Pte. Ltd.", amount: "2500.00", reference: "INV-2026-0042" };
    const r = await c.call("sg_paynow_qr", args);
    expect(r.isError).toBeUndefined();
    const s = r.structuredContent;
    expect(s.decoded).toMatchObject({ proxyType: "UEN", proxy: "202000000A", amount: "2500.00", reference: "INV-2026-0042", editable: false, crc_ok: true });
    expect(decodePayNowPayload(s.payload).crcOk).toBe(true);
    expect(s.svg).toStartWith("<svg");
    expect(JSON.parse(r.content[0].text!)).toEqual(s);

    const png = await c.call("sg_paynow_qr", { ...args, format: "png" });
    expect(png.content[1]).toMatchObject({ type: "image", mimeType: "image/png" });
    expect(Buffer.from(png.content[1].data!, "base64").subarray(1, 4).toString()).toBe("PNG");

    const mobile = await c.call("sg_paynow_qr", { mobile: "91234567", name: "Example" });
    expect(mobile.structuredContent.decoded).toMatchObject({ proxy: "+6591234567", editable: true });
  });

  test("sg_paynow_qr: refuses bad input with a clear reason", async () => {
    for (const [args, why] of [
      [{ uen: "NOTAUEN", name: "X" }, "UEN"],
      [{ uen: "202000000A", name: "X", amount: "abc" }, "amount"],
      [{ uen: "202000000A", name: "X", amount: -5 }, "amount"],
      [{ uen: "202000000A", name: "X", amount: 1.234 }, "amount"],
      [{ uen: "202000000A", name: "X", reference: "R".repeat(26) }, "25"],
      [{ name: "X" }, "uen"],
      [{ uen: "202000000A" }, "name is required"],
      [{ uen: "202000000A", name: "X", ammount: 5 }, "ammount is not a known argument"],
    ] as const) {
      const r = await c.call("sg_paynow_qr", args);
      expect(r.isError).toBe(true);
      expect(r.content[0].text!.toLowerCase()).toContain(why.toLowerCase());
    }
  });

  test("sg_peppol_lookup: registered, older format only, and not registered (offline fixture)", async () => {
    const yes = (await c.call("sg_peppol_lookup", { uen: "201500000C" })).structuredContent;
    expect(yes).toMatchObject({ participantId: "0195:SGUEN201500000C", registered: true, acceptsPintSg: true, acceptsPintSgCreditNote: true, source: "fixture" });
    const old = (await c.call("sg_peppol_lookup", { uen: "201800000B" })).structuredContent;
    expect(old).toMatchObject({ registered: true, acceptsPintSg: false, acceptsSgBis3: true });
    expect((await c.call("sg_peppol_lookup", { uen: "202000000A" })).structuredContent.registered).toBe(false);
    expect((await c.call("sg_peppol_lookup", { uen: "123" })).isError).toBe(true);
  });

  test("sg_invoicenow_generate then sg_invoicenow_validate: round trip passes", async () => {
    const g = (await c.call("sg_invoicenow_generate", SAMPLE)).structuredContent;
    expect(g.totals).toMatchObject({ currency: "SGD", without_gst: "2202.00", gst: "198.18", payable: "2400.18" });
    expect(g.validation).toMatchObject({ valid: true, passes_peppol_rules: true, errors: 0 });
    const v = (await c.call("sg_invoicenow_validate", { xml: g.xml })).structuredContent;
    expect(v).toMatchObject({ valid: true, errors: 0, warnings: 0, invoice_number: "INV-2026-0042", document_type: "Invoice" });
    expect((await c.call("sg_invoicenow_generate", SAMPLE)).structuredContent.xml).toBe(g.xml);
  });

  test("sg_invoicenow_validate: reports the rule, the line, and the fix", async () => {
    const { xml } = (await c.call("sg_invoicenow_generate", SAMPLE)).structuredContent;
    const path = join(TMP, "bad.xml");
    writeFileSync(path, xml.replace("<cbc:Percent>9</cbc:Percent>", "<cbc:Percent>8</cbc:Percent>"));
    const bad = (await c.call("sg_invoicenow_validate", { xml_path: path })).structuredContent;
    expect(bad.valid).toBe(false);
    for (const d of bad.diagnostics) {
      expect(d.line).toBeGreaterThan(0);
      expect(d.fix.length).toBeGreaterThan(5);
    }
    const broken = (await c.call("sg_invoicenow_validate", { xml: "<Invoice><oops></Invoice>" })).structuredContent;
    expect(broken.valid).toBe(false);
    expect((await c.call("sg_invoicenow_validate", {})).isError).toBe(true);
    expect((await c.call("sg_invoicenow_validate", { xml_path: "/etc/hosts" })).isError).toBe(true);
  });

  test("sg_invoicenow_generate: refuses an invoice that it cannot make correctly", async () => {
    const bad = await c.call("sg_invoicenow_generate", { ...SAMPLE, issue_date: "2026-02-30" });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toContain("real date");
    const { lines: _lines, ...noLines } = SAMPLE;
    expect((await c.call("sg_invoicenow_generate", noLines)).content[0].text).toContain("lines is required");
    const nested = await c.call("sg_invoicenow_generate", { ...SAMPLE, seller: { name: "X", uen: "202000000A" } });
    expect(nested.content[0].text).toContain("seller.address is required");
  });

  test("sg_invoice_html: one A4 page with a QR code, and a draft without one", async () => {
    const r = (await c.call("sg_invoice_html", SAMPLE)).structuredContent;
    expect(r.html).toStartWith("<!doctype html>");
    for (const t of ["TAX INVOICE", "GST Reg No.", "2,400.18", "<svg", "size: A4", "INV-2026-0042"]) expect(r.html).toContain(t);
    expect(r.html).not.toContain("<script");
    expect(r.payment_message).toContain("SGD 2,400.18");
    const draft = (await c.call("sg_invoice_html", { ...SAMPLE, draft: true })).structuredContent;
    expect(draft.html).toContain("DRAFT");
    expect(draft.html).not.toContain("<svg");
    expect(draft).not.toHaveProperty("payment_message");
    const { payment: _payment, ...noPay } = SAMPLE;
    expect((await c.call("sg_invoice_html", noPay)).isError).toBe(true);
  });

  test("sg_bank_reconcile: exact matches only, the rest goes to a person", async () => {
    const invoices = [
      { number: "INV-2026-0042", amount_due: "2400.18", issue_date: "2026-12-11" },
      { number: "INV-2026-0043", amount_due: 1200, issue_date: "2026-12-11" },
    ];
    const r = (await c.call("sg_bank_reconcile", { csv: BANK_CSV, invoices })).structuredContent;
    expect(r.summary).toMatchObject({ credits_read: 3, matched: 1, matched_total: "2,400.18", needs_review: 1, unmatched_credits: 1, still_open: 1 });
    expect(r.matched[0]).toMatchObject({ invoice: "INV-2026-0042", amount: "2400.18", date: "2026-12-15" });
    expect(r.needs_review[0].note).toContain("Part payment");
    const again = (await c.call("sg_bank_reconcile", { csv: BANK_CSV, invoices, recorded_rows: [r.matched[0].row] })).structuredContent;
    expect(again.summary.matched).toBe(0);
    expect((await c.call("sg_bank_reconcile", { csv: "a,b\n1,2", invoices })).isError).toBe(true);
    expect((await c.call("sg_bank_reconcile", { csv: BANK_CSV, invoices: [invoices[0], invoices[0]] })).isError).toBe(true);
  });

  test("save_as writes inside SGPAY_OUTPUT_DIR only, and never overwrites", async () => {
    const name = `${label.replace(/\W/g, "")}.xml`;
    const r = (await c.call("sg_invoicenow_generate", { ...SAMPLE, save_as: name })).structuredContent;
    expect(r.saved_to).toBe(join(OUT, name));
    expect(r).not.toHaveProperty("xml");
    expect(readFileSync(r.saved_to, "utf8")).toContain("<Invoice");
    expect((await c.call("sg_invoicenow_generate", { ...SAMPLE, save_as: name })).content[0].text).toContain("already exists");
    for (const bad of ["../x.xml", "/tmp/x.xml", "a/b.xml", "x.html", ".xml", "..xml"]) {
      expect((await c.call("sg_invoicenow_generate", { ...SAMPLE, save_as: bad })).isError).toBe(true);
    }
    expect(existsSync(join(TMP, "x.xml"))).toBe(false);
  });

  test("JSON-RPC errors, notifications, batches, and split UTF-8 chunks", async () => {
    expect((await c.rpc("nope/nope")).error!.code).toBe(-32601);
    expect((await c.rpc("tools/call", { name: "rm_rf", arguments: {} })).error!.code).toBe(-32602);
    expect((await c.rpc("tools/call", [])).error!.code).toBe(-32602);
    c.raw("{not json\n");
    expect((await c.nextLoose()).error.code).toBe(-32700);
    c.raw('{"id":7,"method":"ping"}\n');
    expect((await c.nextLoose()).error.code).toBe(-32600);
    c.raw("\r\n\n");
    c.notify("notifications/cancelled");
    c.raw('[{"jsonrpc":"2.0","id":"a","method":"ping"},{"jsonrpc":"2.0","method":"notifications/x"}]\n');
    expect(await c.nextLoose()).toEqual([{ jsonrpc: "2.0", id: "a", result: {} }]);

    // A multi-byte character cut in half between two writes must survive.
    const line = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: "utf", method: "tools/call", params: { name: "sg_invoice_html", arguments: { ...SAMPLE, note: "多谢 \u{1F64F}" } } }) + "\n");
    const cut = line.indexOf(Buffer.from("多")) + 1;
    c.raw(line.subarray(0, cut));
    await Bun.sleep(40);
    c.raw(line.subarray(cut));
    const m = await c.nextLoose();
    expect(m.id).toBe("utf");
    expect(m.result.structuredContent.html).toContain("多谢 \u{1F64F}");
    expect(c.loose).toHaveLength(0);
  });

  test("stdout carries protocol lines only, and the process exits when stdin closes", async () => {
    const x = new Client(cmd);
    // Closing stdin right after a request must still deliver the answer.
    const answer = x.rpc("tools/call", { name: "sg_peppol_lookup", arguments: { uen: "201500000C" } });
    expect(await x.close()).toBe(0);
    expect((await answer).result.structuredContent.registered).toBe(true);
    for (const l of [...x.lines, ...c.lines]) expect([].concat(JSON.parse(l)).every((m: any) => m.jsonrpc === "2.0")).toBe(true);
  });
});

test("the version matches package.json", async () => {
  const { VERSION } = await import("../src/version.ts");
  expect(VERSION).toBe(pkg.version);
});
