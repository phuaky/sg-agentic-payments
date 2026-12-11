// Small, strict, namespace-aware XML reader for UBL documents. No dependencies.
// It rejects DOCTYPE (no external entities, no entity expansion) and reports line numbers.

export type XmlNode = {
  /** Canonical name: cbc:/cac:/ext: for UBL namespaces, bare for the document root namespace. */
  name: string;
  ns: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
  line: number;
  parent: XmlNode | null;
};

export class XmlError extends Error {
  readonly line: number;
  constructor(message: string, line: number) {
    super(`Line ${line}: ${message}`);
    this.name = "XmlError";
    this.line = line;
  }
}

export const NS = {
  invoice: "urn:oasis:names:specification:ubl:schema:xsd:Invoice-2",
  creditNote: "urn:oasis:names:specification:ubl:schema:xsd:CreditNote-2",
  cac: "urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2",
  cbc: "urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2",
  ext: "urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2",
} as const;

const PREFIX: Record<string, string> = {
  [NS.invoice]: "",
  [NS.creditNote]: "",
  [NS.cac]: "cac:",
  [NS.cbc]: "cbc:",
  [NS.ext]: "ext:",
};

const MAX_BYTES = 20_000_000;
const MAX_DEPTH = 100;
const NAME = /^[A-Za-z_][\w.\-]*(?::[A-Za-z_][\w.\-]*)?/;

export function xmlEsc(s: string): string {
  return s
    // Characters that XML 1.0 cannot carry at all.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function parseXml(input: string): XmlNode {
  const src = input.replace(/^﻿/, "");
  if (src.length > MAX_BYTES) throw new XmlError("Document is larger than 20 MB", 1);
  let i = 0;
  let line = 1;
  let root: XmlNode | null = null;
  let cur: XmlNode | null = null;
  let depth = 0;
  const rawNames: string[] = [];
  const scopes: Array<Record<string, string>> = [{ xml: "http://www.w3.org/XML/1998/namespace" }];

  const fail = (m: string): never => { throw new XmlError(m, line); };
  const advance = (to: number) => {
    for (; i < to; i++) if (src.charCodeAt(i) === 10) line++;
  };
  const until = (token: string, what: string): string => {
    const j = src.indexOf(token, i);
    if (j < 0) fail(`Unclosed ${what}`);
    const s = src.slice(i, j);
    advance(j + token.length);
    return s;
  };
  const decode = (s: string): string =>
    s.replace(/&([^;\s&<]*)(;?)/g, (_, ref: string, semi: string) => {
      const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
      if (semi && Object.hasOwn(named, ref)) return named[ref];
      const num = semi ? ref.match(/^#(?:x([0-9a-fA-F]+)|(\d+))$/) : null;
      if (num) {
        const cp = num[1] ? parseInt(num[1], 16) : parseInt(num[2], 10);
        if (cp > 0 && cp <= 0x10ffff) return String.fromCodePoint(cp);
      }
      return fail(`Bad entity "&${ref}${semi}". Write & as &amp;`);
    });

  while (i < src.length) {
    if (src[i] !== "<") {
      const j = src.indexOf("<", i);
      const raw = src.slice(i, j < 0 ? src.length : j);
      if (cur) cur.text += decode(raw);
      else if (raw.trim()) fail(root ? "Text after the root element" : "Text before the root element. Paste the XML only");
      advance(i + raw.length);
      continue;
    }
    if (src.startsWith("<!--", i)) { advance(i + 4); until("-->", "comment"); continue; }
    if (src.startsWith("<![CDATA[", i)) {
      if (!cur) fail("CDATA outside the root element");
      advance(i + 9);
      cur!.text += until("]]>", "CDATA section");
      continue;
    }
    if (src.startsWith("<!", i)) fail("DOCTYPE is not allowed in a UBL invoice");
    if (src.startsWith("<?", i)) { advance(i + 2); until("?>", "processing instruction"); continue; }

    if (src.startsWith("</", i)) {
      advance(i + 2);
      const nm = until(">", "closing tag").trim();
      const open = rawNames.pop();
      if (!cur || !open) fail(`Unexpected </${nm}>`);
      if (open !== nm) fail(`Expected </${open}> but found </${nm}>`);
      cur = cur!.parent;
      scopes.pop();
      depth--;
      continue;
    }

    // Start tag
    const startLine = line;
    advance(i + 1);
    const m = src.slice(i, i + 200).match(NAME);
    if (!m) fail("Bad tag name");
    const raw = m![0];
    advance(i + raw.length);
    const rawAttrs: Array<[string, string]> = [];
    let selfClose = false;
    for (;;) {
      const ws = src.slice(i).match(/^\s+/)?.[0].length ?? 0;
      advance(i + ws);
      if (src.startsWith("/>", i)) { selfClose = true; advance(i + 2); break; }
      if (src[i] === ">") { advance(i + 1); break; }
      if (i >= src.length) fail(`Unclosed tag <${raw}>`);
      if (!ws) fail(`Malformed tag <${raw}>`);
      const am = src.slice(i, i + 200).match(NAME);
      if (!am) fail(`Malformed attribute in <${raw}>`);
      advance(i + am![0].length);
      const eqm = src.slice(i, i + 50).match(/^\s*=\s*(["'])/);
      if (!eqm) fail(`Attribute "${am![0]}" in <${raw}> needs a quoted value`);
      advance(i + eqm![0].length);
      const val = until(eqm![1], `attribute "${am![0]}"`);
      if (val.includes("<")) fail(`Attribute "${am![0]}" contains "<"`);
      if (rawAttrs.some(([k]) => k === am![0])) fail(`Duplicate attribute "${am![0]}"`);
      rawAttrs.push([am![0], decode(val)]);
    }

    const scope = { ...scopes[scopes.length - 1] };
    const attrs: Record<string, string> = {};
    for (const [k, v] of rawAttrs) {
      if (k === "xmlns") scope[""] = v;
      else if (k.startsWith("xmlns:")) scope[k.slice(6)] = v;
      else attrs[k] = v;
    }
    const [pfx, local] = raw.includes(":") ? raw.split(":") : ["", raw];
    if (pfx && !Object.hasOwn(scope, pfx)) fail(`Prefix "${pfx}:" is not declared. Add xmlns:${pfx}="..." to the root element`);
    const ns = scope[pfx] ?? "";
    const node: XmlNode = {
      name: Object.hasOwn(PREFIX, ns) ? PREFIX[ns] + local : ns ? `{${ns}}${local}` : `{}${local}`,
      ns,
      attrs,
      children: [],
      text: "",
      line: startLine,
      parent: cur,
    };
    if (cur) cur.children.push(node);
    else if (root) fail("More than one root element");
    else root = node;
    if (!selfClose) {
      if (++depth > MAX_DEPTH) fail("XML is nested too deeply");
      cur = node;
      rawNames.push(raw);
      scopes.push(scope);
    }
  }
  if (cur) fail(`Unclosed <${rawNames[rawNames.length - 1]}>`);
  if (!root) fail("No XML element found");
  return root!;
}

/** All nodes at a slash path below `from`, for example "cac:Party/cac:PostalAddress". */
export function all(from: XmlNode | null | undefined, path: string): XmlNode[] {
  let cur: XmlNode[] = from ? [from] : [];
  for (const step of path.split("/")) cur = cur.flatMap(n => n.children.filter(c => c.name === step));
  return cur;
}
export const first = (from: XmlNode | null | undefined, path: string): XmlNode | null => all(from, path)[0] ?? null;
export const textOf = (from: XmlNode | null | undefined, path: string): string => norm(first(from, path)?.text);
export const norm = (s: string | undefined): string => (s ?? "").replace(/\s+/g, " ").trim();

/** Every descendant (not including `from`) that passes the test. */
export function descendants(from: XmlNode, test: (n: XmlNode) => boolean): XmlNode[] {
  const out: XmlNode[] = [];
  const walk = (n: XmlNode) => { for (const c of n.children) { if (test(c)) out.push(c); walk(c); } };
  walk(from);
  return out;
}

/** Human-readable location such as /Invoice/cac:InvoiceLine[2]/cbc:LineExtensionAmount. */
export function pathOf(node: XmlNode): string {
  const parts: string[] = [];
  for (let n: XmlNode | null = node; n; n = n.parent) {
    const twins: XmlNode[] = n.parent ? n.parent.children.filter(c => c.name === n!.name) : [n];
    parts.unshift(twins.length > 1 ? `${n.name}[${twins.indexOf(n) + 1}]` : n.name);
  }
  return "/" + parts.join("/");
}
