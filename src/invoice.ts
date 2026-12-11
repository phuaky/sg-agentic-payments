// File-system side of invoicing: config, append-only JSON ledger, PDF printing, and QR PNG export.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { invoicePayNowPayload, type Config, type Invoice } from "./invoice-core.ts";
import { encodeQrMatrix } from "./paynow-qr.ts";
import { qrMatrixToPng } from "./qr-png.ts";

export * from "./invoice-core.ts";

export function loadConfig(dataDir: string): Config {
  const p = join(dataDir, "billing.json");
  if (!existsSync(p)) throw new Error(`Missing ${p}. Run "sgpay init" first.`);
  return JSON.parse(readFileSync(p, "utf8"));
}

export function loadRegister(dataDir: string): { invoices: Invoice[] } {
  const p = join(dataDir, "register.json");
  return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : { invoices: [] };
}

export function saveRegister(dataDir: string, reg: { invoices: Invoice[] }) {
  mkdirSync(dataDir, { recursive: true });
  // Write then rename, so a crash cannot leave a half-written ledger.
  const target = join(dataDir, "register.json");
  writeFileSync(`${target}.tmp`, JSON.stringify(reg, null, 2) + "\n");
  renameSync(`${target}.tmp`, target);
}

function findChrome(): string | null {
  const candidates = [
    process.env.CHROME,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean) as string[];
  return candidates.find(p => existsSync(p)) ?? null;
}

export async function printPdf(html: string, pdfPath: string): Promise<boolean> {
  const htmlPath = pdfPath.replace(/\.pdf$/, ".html");
  writeFileSync(htmlPath, html);
  const chrome = findChrome();
  if (!chrome) return false;
  rmSync(pdfPath, { force: true });
  const profile = mkdtempSync(join(tmpdir(), "sgpay-chrome-"));
  const proc = spawn(
    chrome,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-pdf-header-footer",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-component-update",
      "--disable-background-networking",
      `--user-data-dir=${profile}`,
      `--print-to-pdf=${pdfPath}`,
      pathToFileURL(htmlPath).href,
    ],
    { stdio: "ignore" },
  );
  const exited = new Promise<void>(done => {
    proc.once("exit", () => done());
    proc.once("error", () => done());
  });
  const pdfSize = () => (existsSync(pdfPath) ? statSync(pdfPath).size : 0);
  // Headless Chrome on macOS can stay open after it writes the PDF, so watch the file instead.
  let last = -1;
  for (let i = 0; i < 120; i++) {
    await sleep(250);
    const size = pdfSize();
    if (size > 0 && size === last) break;
    last = size;
    if ((proc.exitCode !== null || proc.signalCode !== null) && size === 0) break;
  }
  proc.kill();
  await exited;
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (pdfSize() === 0) throw new Error(`Chrome could not print ${pdfPath}`);
  return true;
}

export function writePayNowQrPng(cfg: Config, inv: Invoice, pdfPath: string): string | null {
  const payload = invoicePayNowPayload(cfg, inv);
  if (!payload) return null;
  const pngPath = pdfPath.replace(/\.pdf$/, "-paynow-qr.png");
  writeFileSync(pngPath, qrMatrixToPng(encodeQrMatrix(payload), { scale: 8, quietZone: 4 }));
  return pngPath;
}
