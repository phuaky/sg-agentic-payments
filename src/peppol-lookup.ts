// Live Singapore Peppol / InvoiceNow participant lookup. No dependencies, no API key.
//
// The authoritative check has two steps, the same two that an Access Point makes:
//   1. SML: a DNS NAPTR query on the hashed participant ID gives the SMP address.
//   2. SMP: an HTTP GET gives the document types that the participant can receive.
// The Peppol Directory is a voluntary phone book. It adds the company name, but a company that is
// not in the Directory can still be on the network.

import { createHash } from "node:crypto";
import { resolveNaptr } from "node:dns/promises";
import { readFileSync } from "node:fs";
import { requireUen } from "./uen.ts";
import { parseXml } from "./xml.ts";

export const SML_ZONE = "participant.sml.prod.tech.peppol.org";
const SCHEME = "iso6523-actorid-upis";
const DIRECTORY = "https://directory.peppol.eu/search/1.0/json";
const TIMEOUT_MS = 10_000;

export type PeppolLookup = {
  uen: string;
  participantId: string;
  registered: boolean;
  /** Can receive a PINT-SG invoice. */
  acceptsPintSg: boolean;
  /** Can receive the older SG BIS Billing 3.0 invoice. */
  acceptsSgBis3: boolean;
  /** Registered to exchange a PINT-SG credit note. */
  acceptsPintSgCreditNote: boolean;
  documentTypes: string[];
  smp: string | null;
  name: string | null;
  source: "live" | "fixture";
};

export type Naptr = { flags: string; service: string; regexp: string; order: number; preference: number };
export type Transport = {
  naptr: (host: string) => Promise<Naptr[]>;
  get: (url: string) => Promise<{ status: number; text: string }>;
};

export const liveTransport: Transport = {
  naptr: host => resolveNaptr(host),
  get: async url => {
    const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { Accept: "application/xml, application/json" } });
    return { status: res.status, text: await res.text() };
  },
};

export const formatSgPeppolId = (uen: string): string => `0195:SGUEN${requireUen(uen)}`;

function base32(bytes: Uint8Array): string {
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let out = "";
  let v = 0;
  let bits = 0;
  for (const b of bytes) {
    v = (v << 8) | b;
    bits += 8;
    while (bits >= 5) { out += A[(v >>> (bits - 5)) & 31]; bits -= 5; }
    v &= (1 << bits) - 1;
  }
  return bits ? out + A[(v << (5 - bits)) & 31] : out;
}

/** DNS name for a participant in the Peppol SML: base32(sha256(lowercase id)). */
export function smlHost(participantId: string): string {
  const hash = createHash("sha256").update(participantId.toLowerCase()).digest();
  return `${base32(hash)}.${SCHEME}.${SML_ZONE}`;
}

function smpUrl(records: Naptr[]): string | null {
  const rec = records
    .filter(r => r.service === "Meta:SMP" && r.flags.toUpperCase() === "U")
    .sort((a, b) => a.order - b.order || a.preference - b.preference)[0];
  if (!rec) return null;
  const url = rec.regexp.split(rec.regexp[0])[2] ?? "";
  return /^https?:\/\//.test(url) ? url.replace(/\/+$/, "") : null;
}

const isInvoice = (d: string, root: "Invoice" | "CreditNote") => d.includes(`:${root}-2::${root}##`);
// Wildcard registrations end in *, for example billing-1@sg-1* or billing-1*.
const isPintSg = (d: string) => /urn:peppol:pint:billing-1(@sg-1\*?|\*)(::|$)/.test(d);
const isSgBis3 = (d: string) => d.includes("poacc:billing:international:sg:3.0");

function result(uen: string, source: PeppolLookup["source"], x: { registered: boolean; documentTypes?: string[]; smp?: string | null; name?: string | null }): PeppolLookup {
  const docs = x.documentTypes ?? [];
  return {
    uen,
    participantId: formatSgPeppolId(uen),
    registered: x.registered,
    acceptsPintSg: docs.some(d => isInvoice(d, "Invoice") && isPintSg(d)),
    acceptsSgBis3: docs.some(d => isInvoice(d, "Invoice") && isSgBis3(d)),
    acceptsPintSgCreditNote: docs.some(d => isInvoice(d, "CreditNote") && isPintSg(d)),
    documentTypes: docs,
    smp: x.smp ?? null,
    name: x.name ?? null,
    source,
  };
}

/**
 * Look up one Singapore UEN. A network failure throws: it is never reported as "not registered".
 * Set SGPAY_PEPPOL_FIXTURE to a JSON file to work offline (see tests/fixtures/peppol.json).
 */
export async function lookupPeppolByUen(rawUen: string, transport: Transport = liveTransport): Promise<PeppolLookup> {
  const uen = requireUen(rawUen);
  const fixturePath = process.env.SGPAY_PEPPOL_FIXTURE;
  if (fixturePath && transport === liveTransport) {
    const rec = (JSON.parse(readFileSync(fixturePath, "utf8")) as Record<string, { documentTypes: string[]; smp?: string; name?: string }>)[uen];
    return result(uen, "fixture", rec ? { registered: true, ...rec } : { registered: false });
  }

  const pid = formatSgPeppolId(uen).toLowerCase();
  let records: Naptr[];
  try {
    records = await transport.naptr(smlHost(pid));
  } catch (e) {
    const code = (e as { code?: string }).code ?? "";
    if (/ENOTFOUND|ENODATA|NXDOMAIN/.test(code)) return result(uen, "live", { registered: false });
    throw new Error(`Peppol DNS lookup failed (${code || (e as Error).message}). Try again. This does not mean that the company is not registered.`);
  }
  const smp = smpUrl(records);
  if (!smp) return result(uen, "live", { registered: false });

  let res: { status: number; text: string };
  try {
    res = await transport.get(`${smp}/${encodeURIComponent(`${SCHEME}::${pid}`)}`);
  } catch (e) {
    throw new Error(`The Peppol SMP ${smp} did not answer (${(e as Error).message}). Try again.`);
  }
  if (res.status === 404) return result(uen, "live", { registered: false, smp });
  if (res.status !== 200) throw new Error(`The Peppol SMP ${smp} returned HTTP ${res.status}`);

  const group = parseXml(res.text);
  const local = (n: string) => n.replace(/^\{[^}]*\}/, "");
  const refs = group.children.filter(c => local(c.name) === "ServiceMetadataReferenceCollection").flatMap(c => c.children);
  const documentTypes = refs
    .map(r => r.attrs.href?.split("/services/")[1])
    .filter((x): x is string => !!x)
    .map(x => decodeURIComponent(x).replace(/^(busdox-docid-qns|peppol-doctype-wildcard)::/, ""))
    .sort();
  const name = await lookupPeppolName(pid, transport).catch(() => null);
  return result(uen, "live", { registered: true, documentTypes, smp, name });
}

async function lookupPeppolName(pid: string, transport: Transport): Promise<string | null> {
  const res = await transport.get(`${DIRECTORY}?participant=${encodeURIComponent(`${SCHEME}::${pid}`)}`);
  return res.status === 200 ? (parsePeppolDirectoryResponse(JSON.parse(res.text))[0]?.name || null) : null;
}

// ---------- Peppol Directory (voluntary phone book) ----------

export type PeppolParticipant = {
  participantId: string;
  name: string;
  country: string;
  regDate: string | null;
  supportsPintSg: boolean;
  supportsBis3Sg: boolean;
  docTypes: string[];
};

export function parsePeppolDirectoryResponse(json: unknown): PeppolParticipant[] {
  const data = json as { matches?: Array<Record<string, unknown>> };
  const matches = Array.isArray(data?.matches) ? data.matches : [];
  return matches.map(m => {
    const pid = (m.participantID as { value?: string } | undefined)?.value ?? "";
    const entities = Array.isArray(m.entities) ? (m.entities as Array<Record<string, unknown>>) : [];
    const ent = entities[0] ?? {};
    const names = Array.isArray(ent.name) ? (ent.name as Array<{ name?: string }>) : [];
    const docTypes = Array.isArray(m.docTypes) ? (m.docTypes as Array<{ value?: string }>).map(d => String(d.value ?? "")).filter(Boolean) : [];
    return {
      participantId: pid,
      name: names[0]?.name ?? "",
      country: String(ent.countryCode ?? "SG"),
      regDate: ent.regDate ? String(ent.regDate) : null,
      supportsPintSg: docTypes.some(d => isInvoice(d, "Invoice") && isPintSg(d)),
      supportsBis3Sg: docTypes.some(d => isInvoice(d, "Invoice") && isSgBis3(d)),
      docTypes,
    };
  });
}

export async function lookupPeppolByName(name: string, country = "SG", transport: Transport = liveTransport): Promise<PeppolParticipant[]> {
  const res = await transport.get(`${DIRECTORY}?name=${encodeURIComponent(name.trim())}&country=${encodeURIComponent(country)}`);
  if (res.status !== 200) throw new Error(`Peppol Directory returned HTTP ${res.status}`);
  return parsePeppolDirectoryResponse(JSON.parse(res.text));
}
