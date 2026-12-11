#!/usr/bin/env node
// Model Context Protocol server over stdio (newline-delimited JSON-RPC 2.0). Zero dependencies.
//
//   bun src/mcp-server.ts        or        node src/mcp-server.ts   (Node 22.18 or later)
//
// stdout carries protocol messages only. Diagnostics go to stderr.

import { StringDecoder } from "node:string_decoder";
import { callTool, TOOLS } from "./mcp-tools.ts";
import { VERSION } from "./version.ts";

const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const MAX_LINE = 32_000_000;
const INSTRUCTIONS = [
  "Singapore payments and InvoiceNow tools.",
  "These tools prepare documents. They never move money, send email, or transmit to Peppol.",
  "Ask the user for a UEN, bank detail, or PO number. Never invent one.",
  "Show the user the amount, the UEN, and the reference before you share a PayNow QR code.",
].join(" ");

type Id = string | number | null;
type Message = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };

class RpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

async function dispatch(method: string, params: Record<string, unknown>): Promise<unknown> {
  switch (method) {
    case "initialize": {
      const asked = params.protocolVersion;
      return {
        protocolVersion: typeof asked === "string" && PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "sg-agentic-payments", title: "Singapore Agentic Payments", version: VERSION },
        instructions: INSTRUCTIONS,
      };
    }
    case "ping":
      return {};
    case "tools/list":
      return { tools: TOOLS.map(({ run: _run, ...t }) => t) };
    case "tools/call": {
      const name = params.name;
      if (typeof name !== "string" || !TOOLS.some(t => t.name === name)) throw new RpcError(-32602, `Unknown tool: ${String(name)}`);
      return callTool(name, params.arguments);
    }
    default:
      throw new RpcError(-32601, `Method not found: ${method}`);
  }
}

const error = (id: Id, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });

/** Handle one JSON-RPC message. Returns null when no response is due. */
export async function handle(msg: unknown): Promise<object | null> {
  if (typeof msg !== "object" || msg === null || Array.isArray(msg)) return error(null, -32600, "Invalid Request");
  const m = msg as Message;
  const hasId = typeof m.id === "string" || typeof m.id === "number";
  const id = hasId ? (m.id as Id) : null;
  if (m.jsonrpc !== "2.0") return error(id, -32600, "Invalid Request: jsonrpc must be \"2.0\"");
  if (typeof m.method !== "string") return "result" in m || "error" in m ? null : error(id, -32600, "Invalid Request: method is missing");
  if (!hasId) return m.id === undefined ? null : error(null, -32600, "Invalid Request: id must be a string or a number");
  const params = m.params ?? {};
  if (typeof params !== "object" || Array.isArray(params)) return error(id, -32602, "params must be an object");
  try {
    return { jsonrpc: "2.0", id, result: await dispatch(m.method, params as Record<string, unknown>) };
  } catch (e) {
    if (e instanceof RpcError) return error(id, e.code, e.message);
    console.error(e);
    return error(id, -32603, "Internal error");
  }
}

async function onLine(line: string): Promise<void> {
  let msg: unknown;
  try {
    msg = JSON.parse(line);
  } catch {
    return send(error(null, -32700, "Parse error"));
  }
  // Protocol 2025-03-26 allows a batch.
  if (Array.isArray(msg)) {
    if (!msg.length) return send(error(null, -32600, "Invalid Request: empty batch"));
    const replies = (await Promise.all(msg.map(handle))).filter(r => r !== null);
    return replies.length ? send(replies) : undefined;
  }
  const reply = await handle(msg);
  if (reply) send(reply);
}

const send = (x: unknown): void => void process.stdout.write(JSON.stringify(x) + "\n");

/** Serve on stdin and stdout until stdin closes. */
export function serve(): void {
  const utf8 = new StringDecoder("utf8");
  let buf = "";
  process.stdin.on("data", (chunk: Buffer) => {
    buf += utf8.write(chunk);
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) void onLine(line);
    }
    if (buf.length > MAX_LINE) {
      buf = "";
      send(error(null, -32600, "Message is too large"));
    }
  });
  process.stdin.on("end", () => {
    const line = (buf + utf8.end()).trim();
    if (line) void onLine(line);
  });
  // The client closed the pipe. There is nobody left to answer.
  process.stdout.on("error", () => process.exit(0));
}

const entry = process.argv[1] ?? "";
if (/mcp-server\.(ts|js)$|sgpay-mcp$/.test(entry)) serve();
