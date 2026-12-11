// Differential test: compare this repo's validator with the official Peppol PINT-SG schematron.
//
// It needs the network once, then caches under .cache/ (gitignored). It is not part of `bun test`.
//   bun scripts/crosscheck-official.mjs            all single-edit mutations of one sample
//   bun scripts/crosscheck-official.mjs --full     all single-edit mutations of every sample
//
// saxon-js and xslt3 are free npm tools. They run only here and are never a dependency of sgpay.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { buildInvoiceXml } from "../src/pint-sg-xml.ts";
import { COVERED_PEPPOL_IDS, RULES, validatePintSg } from "../src/pint-sg-validate.ts";
import { SAMPLE_INVOICE } from "../src/samples.ts";

const CACHE = join(import.meta.dirname, "..", ".cache", "pint-sg");
const RES = "https://docs.peppol.eu/poac/sg/pint-sg/resources.zip";
mkdirSync(CACHE, { recursive: true });
if (!existsSync(join(CACHE, "trn-invoice"))) {
  const r = await fetch(RES);
  if (!r.ok) throw new Error(`${RES}: HTTP ${r.status}`);
  writeFileSync(join(CACHE, "resources.zip"), Buffer.from(await r.arrayBuffer()));
  execFileSync("unzip", ["-qo", "resources.zip"], { cwd: CACHE });
}
if (!existsSync(join(CACHE, "node_modules", "saxon-js"))) {
  writeFileSync(join(CACHE, "package.json"), '{"private":true}');
  execFileSync("npm", ["i", "--no-audit", "--no-fund", "saxon-js@2.7.0", "xslt3@2.7.0"], { cwd: CACHE, stdio: "ignore" });
}
const SHEETS = ["PINT-UBL-validation-preprocessed", "PINT-jurisdiction-aligned-rules"].map(n => {
  const sef = join(CACHE, `${n}.sef.json`);
  if (!existsSync(sef)) {
    execFileSync("node", ["node_modules/xslt3/xslt3.js", `-xsl:trn-invoice/schematron/${n}.xslt`, `-export:${sef}`, "-nogo"], { cwd: CACHE });
  }
  return JSON.parse(readFileSync(sef, "utf8"));
});
const SaxonJS = createRequire(join(CACHE, "package.json"))("saxon-js");

const official = xml => {
  const ids = new Set();
  for (const stylesheetInternal of SHEETS) {
    const out = SaxonJS.transform({ stylesheetInternal, sourceText: xml, destination: "serialized" }, "sync").principalResult;
    for (const m of out.matchAll(/<svrl:failed-assert[^>]*?\bid="([^"]+)"/g)) ids.add(m[1]);
  }
  return ids;
};

// Aliases collapse to one canonical ID so the two sides can be compared.
const canon = new Map();
for (const [id, r] of Object.entries(RULES)) for (const a of [id, ...(r.also ?? [])]) canon.set(a, id);

function* mutate(xml) {
  yield ["original", xml];
  const els = [...xml.matchAll(/<(c[ba]c:\w+)([^<>]*)>([^<>]*)<\/\1>/g)];
  for (const m of els) {
    const at = t => xml.slice(0, m.index) + t + xml.slice(m.index + m[0].length);
    const mk = v => `<${m[1]}${m[2]}>${v}</${m[1]}>`;
    yield [`delete ${m[1]}`, at("")];
    yield [`duplicate ${m[1]}`, at(m[0] + m[0])];
    yield [`empty ${m[1]}`, at(mk(""))];
    if (/^-?[\d.]+$/.test(m[3])) {
      for (const v of [`-${m[3]}`, `${Number(m[3]) + 1}`, `${Number(m[3]) + 0.01}`, `${m[3].includes(".") ? m[3] : m[3] + "."}001`, "0"]) yield [`${m[1]}=${v}`, at(mk(v))];
    } else {
      for (const v of ["ZZTOP", "NG", "SR", "ZR", "EUR", "SGD", "2026-02-30", "1 2"]) yield [`${m[1]}=${v}`, at(mk(v))];
    }
    if (m[2].trim()) {
      yield [`strip attrs ${m[1]}`, at(`<${m[1]}>${m[3]}</${m[1]}>`)];
      yield [`bad attr ${m[1]}`, at(`<${m[1]}${m[2].replace(/="[^"]*"/, '="XX"')}>${m[3]}</${m[1]}>`)];
    }
  }
  for (const g of ["cac:TaxTotal", "cac:TaxSubtotal", "cac:PostalAddress", "cac:PartyTaxScheme", "cac:PartyLegalEntity", "cac:InvoiceLine", "cac:CreditNoteLine", "cac:ClassifiedTaxCategory", "cac:Price", "cac:AllowanceCharge", "cac:PaymentMeans", "cac:PaymentTerms", "cac:OrderReference", "cac:LegalMonetaryTotal", "cac:Country", "cac:PayeeFinancialAccount", "cac:AdditionalDocumentReference"]) {
    for (const m of xml.matchAll(new RegExp(`<${g}>[\\s\\S]*?</${g}>`, "g"))) {
      yield [`delete block ${g}`, xml.slice(0, m.index) + xml.slice(m.index + m[0].length)];
      yield [`duplicate block ${g}`, xml.slice(0, m.index) + m[0] + m[0] + xml.slice(m.index + m[0].length)];
    }
  }
}

const samples = [["generated sample", buildInvoiceXml(SAMPLE_INVOICE)]];
if (process.argv.includes("--full")) {
  const dir = join(CACHE, "trn-invoice", "example");
  for (const f of readdirSync(dir).sort()) samples.push([f, readFileSync(join(dir, f), "utf8").replace(/<!--[\s\S]*?-->/g, "")]);
}

// Rules that the specification states in words but that the official stylesheet cannot always fire.
// We apply them as written. Reasons, from reading the 1.4.1 files:
//   BR-DEC         BR-DEC-19/20 share a context with an earlier rule in the same pattern, so they never run.
//   ibr-079        The empty-element rule is skipped when an earlier rule in its pattern matched the node.
//   BR-111-GST-SG  Its XPath looks for cn:CreditNote below cac:TaxCategory, where it can never be.
const KNOWN_STRICTER = new Set(["BR-DEC", "ibr-079", "BR-111-GST-SG"]);

let total = 0, exact = 0, crashed = 0;
const falsePass = new Map(), falseAlarm = new Map(), differs = new Map(), fired = new Set();
const bump = (map, k, eg) => map.set(k, { n: (map.get(k)?.n ?? 0) + 1, eg: map.get(k)?.eg ?? eg });
for (const [name, xml] of samples) {
  for (const [what, doc] of mutate(xml)) {
    let all;
    // The schematron itself crashes on some non-numeric amounts. The UBL schema check normally runs first.
    try { all = official(doc); } catch { crashed++; continue; }
    total++;
    const eg = `${name}: ${what}`;
    const want = new Set([...all].filter(id => COVERED_PEPPOL_IDS.has(id)).map(id => canon.get(id)));
    const ours = validatePintSg(doc).diagnostics.filter(d => d.source !== "sgpay");
    const got = new Set(ours.filter(d => d.source === "peppol").map(d => d.rule));
    for (const id of want) if (got.has(id)) fired.add(id);
    if (want.size && !ours.length) bump(falsePass, [...want].join(" + "), eg);
    if (!all.size && [...got].some(id => !KNOWN_STRICTER.has(id))) bump(falseAlarm, [...got].join(" + "), eg);
    if (want.size === got.size && [...want].every(id => got.has(id))) exact++;
    // When an element is missing or empty we report that cause only, not every total that depends on it.
    else for (const id of want) if (!got.has(id)) bump(differs, id, eg);
  }
}
console.log(`documents compared      ${total} (${crashed} more skipped: the official stylesheet crashed)`);
console.log(`same failed rule IDs    ${exact} (${((exact / total) * 100).toFixed(1)}%)`);
console.log(`official rules matched  ${fired.size} distinct`);
for (const [label, map] of [["FALSE PASS  (official fails, sgpay passes)", falsePass], ["FALSE ALARM (official passes, sgpay fails a Peppol rule)", falseAlarm], ["Both fail, official lists this extra rule", differs]]) {
  console.log(`\n${label}: ${[...map.values()].reduce((a, v) => a + v.n, 0)}`);
  for (const [id, v] of [...map].sort((a, b) => b[1].n - a[1].n)) console.log(`  ${id} x${v.n}   e.g. ${v.eg}`);
}
process.exit(falsePass.size || falseAlarm.size ? 1 : 0);
