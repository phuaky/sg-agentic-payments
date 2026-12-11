// Build playground/index.html and dist-playground/ (Cloudflare Pages deploy bundle).
//   bun scripts/build-playground.ts [outfile]
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const dir = join(root, "playground");
const built = await Bun.build({ entrypoints: [join(dir, "app.ts")], target: "browser", format: "iife", minify: true });
if (!built.success) throw new AggregateError(built.logs, "Build failed");

const js = (await built.outputs[0].text()).trim().replace(/<\/(script)/gi, "<\\/$1").replace(/<!--/g, "<\\!--");
const css = readFileSync(join(dir, "style.css"), "utf8").trim();
const styleBody = `\n${css}\n`;
const scriptBody = `\n${js}\n`;
const html = readFileSync(join(dir, "template.html"), "utf8")
  .replace("/*STYLE*/", () => styleBody)
  .replace("/*SCRIPT*/", () => scriptBody);

const explicitOut = process.argv[2];
if (explicitOut) {
  writeFileSync(explicitOut, html);
  console.log(`${explicitOut}  ${(Buffer.byteLength(html) / 1024).toFixed(0)} KB`);
  process.exit(0);
}

const playgroundOut = join(dir, "index.html");
writeFileSync(playgroundOut, html);
console.log(`${playgroundOut}  ${(Buffer.byteLength(html) / 1024).toFixed(0)} KB`);

const scriptHash = createHash("sha256").update(scriptBody, "utf8").digest("base64");
const csp = [
  "default-src 'none'",
  `script-src 'sha256-${scriptHash}'`,
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src 'none'",
  "connect-src 'none'",
  "media-src 'none'",
  "object-src 'none'",
  "frame-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "upgrade-insecure-requests",
].join("; ");

const headers = [
  "/*",
  `  Content-Security-Policy: ${csp}`,
  "  X-Content-Type-Options: nosniff",
  "  X-Frame-Options: DENY",
  "  Referrer-Policy: no-referrer",
  "  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), interest-cohort=()",
  "  Cross-Origin-Opener-Policy: same-origin",
  "  Cross-Origin-Resource-Policy: same-origin",
  "",
].join("\n");

const distDir = join(root, "dist-playground");
mkdirSync(distDir, { recursive: true });
const distHtml = join(distDir, "index.html");
const distHeaders = join(distDir, "_headers");
writeFileSync(distHtml, html);
writeFileSync(distHeaders, headers);
console.log(`${distHtml}  ${(Buffer.byteLength(html) / 1024).toFixed(0)} KB`);
console.log(`${distHeaders}  ${Buffer.byteLength(headers)} B (script-src sha256-${scriptHash.slice(0, 12)}...)`);
