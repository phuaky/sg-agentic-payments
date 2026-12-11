// Pure SHA-1 and RFC 9562 UUIDv5, so the same invoice always gets the same UUID
// in Bun, Node, and the browser. SHA-1 is used only as the UUIDv5 name hash.

function sha1(msg: Uint8Array): Uint8Array {
  const len = msg.length;
  const buf = new Uint8Array((((len + 8) >> 6) + 1) * 64);
  buf.set(msg);
  buf[len] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(buf.length - 4, len * 8);
  const h = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0];
  const w = new Uint32Array(80);
  const rol = (x: number, k: number) => ((x << k) | (x >>> (32 - k))) >>> 0;
  for (let off = 0; off < buf.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4);
    for (let i = 16; i < 80; i++) w[i] = rol(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    let [a, b, c, d, e] = h;
    for (let i = 0; i < 80; i++) {
      const [f, k] =
        i < 20 ? [(b & c) | (~b & d), 0x5a827999]
        : i < 40 ? [b ^ c ^ d, 0x6ed9eba1]
        : i < 60 ? [(b & c) | (b & d) | (c & d), 0x8f1bbcdc]
        : [b ^ c ^ d, 0xca62c1d6];
      const t = (rol(a, 5) + (f >>> 0) + e + k + w[i]) >>> 0;
      e = d; d = c; c = rol(b, 30); b = a; a = t;
    }
    h[0] = (h[0] + a) >>> 0; h[1] = (h[1] + b) >>> 0; h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0; h[4] = (h[4] + e) >>> 0;
  }
  const out = new Uint8Array(20);
  const odv = new DataView(out.buffer);
  h.forEach((x, i) => odv.setUint32(i * 4, x));
  return out;
}

const URL_NAMESPACE = "6ba7b811-9dad-11d1-80b4-00c04fd430c8";

export function uuidV5(name: string, namespace = URL_NAMESPACE): string {
  const ns = Uint8Array.from(namespace.replace(/-/g, "").match(/../g)!, x => parseInt(x, 16));
  const nm = new TextEncoder().encode(name);
  const msg = new Uint8Array(ns.length + nm.length);
  msg.set(ns);
  msg.set(nm, ns.length);
  const b = sha1(msg).slice(0, 16);
  b[6] = (b[6] & 0x0f) | 0x50;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = [...b].map(x => x.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** A stable invoice UUID (BT-SG-003): same seller and invoice number, same UUID. */
export const invoiceUuid = (sellerUen: string, invoiceNumber: string): string =>
  uuidV5(`urn:sgpay:invoice:${sellerUen.toUpperCase()}:${invoiceNumber}`);
