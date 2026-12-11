// Open playground/index.html from file:// in headless Chrome and use it like a person, at desktop and phone width.
//   bun scripts/verify-playground.ts [screenshot folder]
// Needs Google Chrome. No npm packages: it talks to the Chrome DevTools Protocol directly.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PAGE = pathToFileURL(join(import.meta.dirname, "..", "playground", "index.html")).href;
const SHOTS = process.argv[2] ?? null;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

const profile = mkdtempSync(join(tmpdir(), "sgpay-chrome-"));
const chrome = Bun.spawn([CHROME, "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--hide-scrollbars", "about:blank"], { stdout: "ignore", stderr: "ignore" });
const portFile = join(profile, "DevToolsActivePort");
for (let i = 0; i < 100 && !existsSync(portFile); i++) await Bun.sleep(100);
const port = readFileSync(portFile, "utf8").split("\n")[0];

type Msg = { id?: number; method?: string; params?: any; result?: any; error?: { message: string } };
async function openPage() {
  const t = (await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json()) as { webSocketDebuggerUrl: string };
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise(r => ws.addEventListener("open", r, { once: true }));
  let id = 0;
  const waiting = new Map<number, (m: Msg) => void>();
  const events: Msg[] = [];
  ws.addEventListener("message", e => {
    const m = JSON.parse(String(e.data)) as Msg;
    if (m.id) { waiting.get(m.id)?.(m); waiting.delete(m.id); } else events.push(m);
  });
  const send = async (method: string, params: unknown = {}): Promise<any> => {
    const n = ++id;
    const p = new Promise<Msg>(r => waiting.set(n, r));
    ws.send(JSON.stringify({ id: n, method, params }));
    const m = await p;
    if (m.error) throw new Error(`${method}: ${m.error.message}`);
    return m.result;
  };
  const js = async <T = any>(expression: string): Promise<T> => {
    const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(`${expression}: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    return r.result.value as T;
  };
  return { send, js, events, close: () => ws.close() };
}

function decodeQr(png: string): string | null {
  if (process.platform !== "darwin") return null;
  const script = [
    'ObjC.import("CoreImage");', `const img = $.CIImage.imageWithContentsOfURL($.NSURL.fileURLWithPath(${JSON.stringify(png)}));`,
    "const det = $.CIDetector.detectorOfTypeContextOptions($.CIDetectorTypeQRCode, $.CIContext.context, $.NSDictionary.dictionaryWithObjectForKey($.CIDetectorAccuracyHigh, $.CIDetectorAccuracy));",
    "const f = det.featuresInImage(img); f.count > 0 ? f.objectAtIndex(0).messageString.js : ''",
  ].join("\n");
  return Bun.spawnSync(["osascript", "-l", "JavaScript", "-e", script]).stdout.toString().trim() || null;
}

let failures = 0;
const check = (ok: boolean, name: string, detail = "") => {
  if (!ok) failures++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${detail ? `  [${detail}]` : ""}`);
};

try {
  for (const [w, hgt, mobile] of [[1440, 900, false], [390, 844, true]] as const) {
    console.log(`\n${w}x${hgt}${mobile ? " (phone)" : ""}`);
    const p = await openPage();
    for (const d of ["Page", "Runtime", "Log", "Network"]) await p.send(`${d}.enable`);
    await p.send("Emulation.setDeviceMetricsOverride", { width: w, height: hgt, deviceScaleFactor: mobile ? 2 : 1, mobile });
    if (mobile) await p.send("Emulation.setTouchEmulationEnabled", { enabled: true });
    await p.send("Page.navigate", { url: PAGE });
    for (let i = 0; i < 50 && !(await p.js<boolean>("document.readyState === 'complete'")); i++) await Bun.sleep(50);
    await p.js("document.documentElement.style.scrollBehavior = 'auto'");

    const box = (sel: string) => p.js<{ x: number; y: number; w: number; h: number }>(
      `(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.scrollIntoView({block:"center"}); const r = e.getBoundingClientRect(); return {x: r.x + r.width / 2, y: r.y + Math.min(r.height / 2, 30), w: r.width, h: r.height}; })()`);
    const click = async (sel: string) => {
      const b = await box(sel);
      if (mobile) {
        await p.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: b.x, y: b.y }] });
        await p.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      } else for (const type of ["mousePressed", "mouseReleased"]) await p.send("Input.dispatchMouseEvent", { type, x: b.x, y: b.y, button: "left", clickCount: 1 });
      await Bun.sleep(120);
    };
    const type = async (sel: string, text: string) => {
      await click(sel);
      await p.js(`document.activeElement.select && document.activeElement.select()`);
      if (text) await p.send("Input.insertText", { text });
      else for (const t of ["keyDown", "keyUp"]) await p.send("Input.dispatchKeyEvent", { type: t, key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
      await Bun.sleep(200);
    };
    const text = (sel: string) => p.js<string>(`document.querySelector(${JSON.stringify(sel)})?.textContent ?? ""`);
    const shot = async (name: string, full = false, clip?: object) => {
      const m = await p.send("Page.getLayoutMetrics");
      const { data } = await p.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: full || !!clip, ...(clip ? { clip } : full ? { clip: { x: 0, y: 0, width: w, height: m.cssContentSize.height, scale: 1 } } : {}) });
      const path = join(SHOTS ?? profile, `${w}-${name}.png`);
      writeFileSync(path, Buffer.from(data, "base64"));
      return path;
    };
    const overflow = async (when: string) => {
      const [sw, iw] = await p.js<[number, number]>("[document.documentElement.scrollWidth, window.innerWidth]");
      const wide = await p.js<string>(`[...document.querySelectorAll("body *")].filter(e => { const r = e.getBoundingClientRect(); return r.width && r.right > innerWidth + 1 && !e.closest(".code, ol, textarea"); }).slice(0, 3).map(e => e.tagName + "#" + e.id + "." + e.className).join(" ")`);
      check(sw <= iw && iw === w && !wide, `no horizontal overflow (${when})`, wide || `scrollWidth ${sw}, viewport ${iw}`);
    };

    await shot("first-view");
    await overflow("first load");

    // PayNow
    await type("#pn-amount", "1234.50");
    await type("#pn-ref", "INV-TEST-77");
    const payload = await text("#pn-payload");
    check(payload.includes("54071234.50") && payload.includes("0111INV-TEST-77"), "PayNow: typed amount and reference are in the payload");
    const rows = await p.js<string[]>(`[...document.querySelectorAll("#pn-fields tr")].map(r => r.innerText)`);
    check(rows.length === 14 && rows.some(r => r.includes("Correct")), "PayNow: field inspector lists every EMVCo field", `${rows.length} rows, checksum Correct`);
    const r = await p.js<{ x: number; y: number; width: number; height: number }>(`(() => { document.querySelector("#pn-qr").scrollIntoView({block:"center"}); const r = document.querySelector("#pn-qr").getBoundingClientRect(); return {x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height}; })()`);
    const decoded = decodeQr(await shot("qr", false, { ...r, scale: 2 }));
    if (process.platform === "darwin") check(decoded === payload, "PayNow: Apple CoreImage reads the QR from a screenshot", decoded ?? "nothing read");
    await type("#pn-uen", "12");
    check((await text("#pn-error")).includes("UEN") && (await p.js<boolean>(`document.querySelector("#pn-png").disabled`)), "PayNow: a bad UEN shows an error and disables the download");
    await type("#pn-uen", "202000000A");
    await type("#pn-amount", "");
    check((await text("#pn-caption")) === "Open amount", "PayNow: an empty amount gives an open code");
    await type("#pn-amount", "2400.18");
    await click("#pn-edit");
    check((await text("#pn-payload")).includes("202000000A03011"), "PayNow: the checkbox lets the payer edit the amount");
    await click("#pn-edit");

    // InvoiceNow
    const state = () => text("#iv-state");
    check((await state()) === "Pass", "InvoiceNow: the sample passes", await text("#iv-summary"));
    const labels = await p.js<string[]>(`[...document.querySelectorAll("#iv-break button")].map(b => b.textContent)`);
    for (const [i, label] of labels.entries()) {
      await click(`#iv-break button:nth-child(${i + 1})`);
      const rules = await p.js<string[]>(`[...document.querySelectorAll("#iv-list .id span:first-child")].map(x => x.textContent)`);
      check((await state()).includes("error") && rules.length > 0, `InvoiceNow: "${label}" is caught`, rules.join(", "));
    }
    const target = Number((await text("#iv-list .id span:last-child")).replace(/\D/g, ""));
    await click("#iv-list li button");
    const at = await p.js<number>(`(() => { const t = document.querySelector("#iv-xml"); return document.activeElement === t ? t.value.slice(0, t.selectionStart).split("\\n").length : -1; })()`);
    check(at === target, "InvoiceNow: a click on an error selects its line", `line ${target}`);
    await overflow("with errors");
    if (SHOTS) { await p.js(`document.querySelector("#invoicenow").scrollIntoView()`); await shot("invoicenow-fail"); }
    await click(`#iv-break button:nth-child(${labels.length})`);
    check((await state()) === "Pass", "InvoiceNow: a second click repairs it");
    await type("#iv-xml", "<Invoice><broken></Invoice>");
    check((await text("#iv-list")).includes("XML-WF"), "InvoiceNow: pasted broken XML gives a clear error");
    await type("#iv-no", "INV-9001");
    check((await state()) === "Pass" && (await p.js<string>(`document.querySelector("#iv-xml").value`)).includes("INV-9001"), "InvoiceNow: a field change rebuilds valid XML");
    await type("#iv-sgst", "");
    check((await state()) === "Pass" && (await p.js<string>(`document.querySelector("#iv-xml").value`)).includes("<cbc:ID>NG</cbc:ID>"), "InvoiceNow: no GST number gives a valid NG invoice");
    await type("#iv-sgst", "202000000A");
    check(await p.js<boolean>(`document.querySelector("#iv-a4").href.startsWith("blob:") && fetch(document.querySelector("#iv-a4").href).then(r => r.text()).then(t => t.includes("TAX INVOICE") && t.includes("INV-9001"))`), "InvoiceNow: the A4 invoice link works");

    // Bank
    check((await text("#bk-tally")).startsWith("2 of 6 credits matched, worth SGD 3,708.18. 3 need a person."), "Bank: sample result", await text("#bk-tally"));
    await type("#bk-open tr:nth-child(3) td:nth-child(3) input", "500.00");
    check((await text("#bk-tally")).startsWith("3 of 6 credits matched"), "Bank: a corrected invoice amount now matches", await text("#bk-tally"));
    await click("#bk-reset");
    check((await text("#bk-tally")).startsWith("2 of 6"), "Bank: reset works");
    await type("#bk-csv", "hello");
    check((await text("#bk-error")).includes("no header row"), "Bank: an unreadable file gives a clear error");
    await click("#bk-reset");

    // Page
    const footer = (await text("footer p")).trim();
    check(footer === "Built by WorkflowLab (Singapore). Need automated 3-way PO / DO / supplier invoice verification? See Matchdesk.", "Footer credit", footer);
    check(!(await p.js<string>("document.documentElement.outerHTML")).includes(String.fromCharCode(0x2014)), "No em dash in the rendered page");
    if (mobile) {
      const small = await p.js<string[]>(`[...document.querySelectorAll("button, .button, select, input:not([type=checkbox]):not([type=file])")].filter(e => e.getClientRects().length && e.getBoundingClientRect().height < 38).map(e => e.tagName + " " + (e.id || e.textContent))`);
      check(!small.length, "Touch targets are at least 38 px high", small.slice(0, 4).join(", "));
    }
    await overflow("after all interactions");
    await p.js("document.activeElement.blur(); window.scrollTo(0, 0)");
    await Bun.sleep(2000);
    await shot("full", true);

    const errors = p.events.filter(e => e.method === "Runtime.exceptionThrown" || (e.method === "Runtime.consoleAPICalled" && ["error", "warning", "assert"].includes(e.params.type)) || (e.method === "Log.entryAdded" && ["error", "warning"].includes(e.params.entry.level)));
    check(errors.length === 0, "0 console errors and warnings", errors.map(e => JSON.stringify(e.params).slice(0, 200)).join(" "));
    const net = p.events.filter(e => e.method === "Network.requestWillBeSent").map(e => String(e.params.request.url)).filter(u => !/^(file|data|blob):/.test(u));
    check(net.length === 0, "0 network requests", net.join(" "));
    p.close();
  }
} finally {
  chrome.kill();
  await chrome.exited;
  rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
}
console.log(failures ? `\n${failures} FAILED` : "\nAll playground checks passed.");
process.exit(failures ? 1 : 0);
