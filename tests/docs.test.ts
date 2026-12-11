// Guards for the public files: house style, made-up sample data, and numbers that must stay true.

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { TOOLS } from "../src/mcp-tools.ts";
import { RULES } from "../src/pint-sg-validate.ts";

const ROOT = join(import.meta.dir, "..");
const SKIP = new Set([".git", "node_modules", ".cache", "dist", "data", "sgpay-output"]);
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap(n => (SKIP.has(n) ? [] : statSync(join(dir, n)).isDirectory() ? files(join(dir, n)) : [join(dir, n)]));
const TEXT = files(ROOT).filter(f => /\.(md|html|css|ts|mjs|json|toml)$/.test(f) || /(?:LICENSE|_headers)$/.test(f));
const read = (f: string) => readFileSync(join(ROOT, f), "utf8");

test("no em dash in any public file", () => {
  expect(TEXT.length).toBeGreaterThan(30);
  expect(TEXT.filter(f => readFileSync(f, "utf8").includes(String.fromCharCode(0x2014))).map(f => relative(ROOT, f))).toEqual([]);
});

describe("playground/index.html", () => {
  const html = read("playground/index.html");
  test("is self-contained", () => {
    expect(html).not.toMatch(/<(script|img|iframe)[^>]*\ssrc=/i);
    expect(html).not.toMatch(/<link[^>]*href="(?!data:)/i);
    expect(html).not.toMatch(/@import|url\(\s*["']?https?:/i);
    expect(html).not.toMatch(/\b(fetch|XMLHttpRequest|WebSocket|importScripts)\s*\(/);
  });
  test("is built from the current source", () => {
    const out = join(tmpdir(), `sgpay-playground-${process.pid}.html`);
    const r = Bun.spawnSync([process.execPath, join(ROOT, "scripts/build-playground.ts"), out]);
    expect(r.exitCode).toBe(0);
    expect(readFileSync(out, "utf8") === html).toBe(true); // If false, run: bun run build:playground
  });
});

describe("dist-playground deploy bundle", () => {
  const html = read("dist-playground/index.html");
  const headers = read("dist-playground/_headers");
  test("matches playground/index.html with zero external trackers or inline handlers", () => {
    expect(html === read("playground/index.html")).toBe(true);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toMatch(/googletagmanager|google-analytics|plausible|posthog|mixpanel|segment|cloudflareinsights/i);
  });
  test("_headers enforces a strict CSP matching the inline script hash", () => {
    const m = html.match(/<script>([\s\S]*?)<\/script>/);
    expect(m).not.toBeNull();
    const expectedHash = createHash("sha256").update(m![1], "utf8").digest("base64");
    expect(headers).toContain(`script-src 'sha256-${expectedHash}'`);
    expect(headers).not.toMatch(/script-src[^;\n]*unsafe-inline/);
    expect(headers).toContain("default-src 'none'");
    expect(headers).toContain("connect-src 'none'");
    expect(headers).toContain("frame-ancestors 'none'");
    expect(headers).toContain("X-Content-Type-Options: nosniff");
    expect(headers).toContain("Referrer-Policy: no-referrer");
  });
});

test("README numbers and names are true", () => {
  const md = read("README.md");
  expect(md).toContain(`${Object.keys(RULES).length} checks`);
  for (const t of TOOLS) expect(md).toContain(`\`${t.name}\``);
  expect(md).toContain(`Version ${pkg.version}`);
  expect((pkg as { dependencies?: unknown }).dependencies).toBeUndefined();
});

test("every relative link in the docs points at a file", () => {
  for (const f of ["README.md", "GUIDE.md", "SKILL.md", "AGENTS.md"]) {
    for (const [, to] of read(f).matchAll(/\]\((\.\/[^)#]+)\)/g)) expect(statSync(join(ROOT, to)).isFile()).toBe(true);
  }
});
