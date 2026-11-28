// Real MTProxy handshake checker.
// Works in Node 20+ and Cloudflare Workers (WebCrypto only, no node: imports).
//
// What "alive" means here: we do the obfuscated2 (and fake-TLS for `ee` secrets) handshake with the
// proxy's secret, then send an unencrypted `req_pq_multi` through it to a Telegram DC and require a
// valid `resPQ` (with our nonce) back. That proves: secret is right, proxy speaks MTProto,
// and the proxy can actually reach Telegram.
const subtle = globalThis.crypto.subtle;
const rnd = n => globalThis.crypto.getRandomValues(new Uint8Array(n));
const cat = (...a) => { const o = new Uint8Array(a.reduce((s, x) => s + x.length, 0)); let p = 0; for (const x of a) { o.set(x, p); p += x.length; } return o; };
const hex = b => Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
const eq = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const enc = new TextEncoder();
const u16 = n => [n >> 8 & 255, n & 255];
const u24 = n => [n >> 16 & 255, n >> 8 & 255, n & 255];

async function sha256(...p) { return new Uint8Array(await subtle.digest('SHA-256', cat(...p))); }
async function hmac(key, data) {
  const k = await subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await subtle.sign('HMAC', k, data));
}

// ---------- secret parsing ----------
// Accepts hex or base64/base64url. Returns { kind: 'plain'|'dd'|'ee', key(16 bytes), domain }
export function parseSecret(str) {
  if (!str) return null;
  let s = String(str).trim().replace(/ /g, '+'), b;
  try {
    if (/^[0-9a-fA-F]+$/.test(s) && s.length % 2 === 0) b = Uint8Array.from(s.match(/../g), h => parseInt(h, 16));
    else {
      s = s.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, ''); s += '='.repeat((4 - s.length % 4) % 4);
      b = Uint8Array.from(atob(s), c => c.charCodeAt(0));
    }
  } catch { return null; }
  if (b.length === 16) return { kind: 'plain', key: b, domain: '' };
  if (b.length === 17 && b[0] === 0xdd) return { kind: 'dd', key: b.slice(1), domain: '' };
  if (b.length > 17 && b[0] === 0xee) {
    const domain = String.fromCharCode(...b.slice(17));
    if (!/^[\x21-\x7e]+$/.test(domain)) return null;
    return { kind: 'ee', key: b.slice(1, 17), domain };
  }
  return null;
}

// ---------- streaming AES-256-CTR on top of WebCrypto ----------
class Ctr {
  constructor(key, iv) { this.key = key; this.iv = iv; this.off = 0; }
  static async make(keyBytes, iv) { return new Ctr(await subtle.importKey('raw', keyBytes, 'AES-CTR', false, ['encrypt']), iv); }
  async xor(data) {
    const pad = this.off % 16, c = this.iv.slice();
    let carry = Math.floor(this.off / 16);
    for (let i = 15; i >= 0 && carry > 0; i--) { const v = c[i] + carry % 256; c[i] = v & 255; carry = Math.floor(carry / 256) + (v >> 8); }
    const buf = new Uint8Array(pad + data.length); buf.set(data, pad);
    const out = new Uint8Array(await subtle.encrypt({ name: 'AES-CTR', counter: c, length: 128 }, this.key, buf));
    this.off += data.length;
    return out.subarray(pad);
  }
}

// ---------- obfuscated2 init ----------
const BAD_START = new Set(['48454144', '504f5354', '47455420', '4f505449', 'dddddddd', 'eeeeeeee', '16030102']);
async function obfInit(secretKey, tag, dc) {
  const b = new Uint8Array(64);
  for (;;) {
    crypto.getRandomValues(b);
    if (b[0] === 0xef || BAD_START.has(hex(b.subarray(0, 4))) || !(b[4] | b[5] | b[6] | b[7])) continue;
    break;
  }
  b.set(tag, 56); b[60] = dc & 255; b[61] = dc >> 8 & 255;
  const kiv = b.slice(8, 56), rev = kiv.slice().reverse();
  const encK = await sha256(kiv.subarray(0, 32), secretKey), decK = await sha256(rev.subarray(0, 32), secretKey);
  const e = await Ctr.make(encK, kiv.slice(32)), d = await Ctr.make(decK, rev.slice(32));
  const encInit = await e.xor(b);
  return { init: cat(b.subarray(0, 56), encInit.subarray(56)), e, d };
}

// ---------- fake-TLS (ee secrets) ----------
async function tlsClientHello(key, domain) {
  const ext = (t, d) => [...u16(t), ...u16(d.length), ...d];
  const sni = enc.encode(domain);
  const exts = [
    ...ext(0x0a0a, []),
    ...ext(0x0000, [...u16(sni.length + 3), 0, ...u16(sni.length), ...sni]),
    ...ext(0x0017, []), ...ext(0xff01, [0]),
    ...ext(0x000a, [...u16(8), ...u16(0x0a0a), ...u16(0x001d), ...u16(0x0017), ...u16(0x0018)]),
    ...ext(0x000b, [1, 0]), ...ext(0x0023, []),
    ...ext(0x0010, [...u16(14), 2, 0x68, 0x32, 8, ...enc.encode('http/1.1')]),
    ...ext(0x0005, [1, 0, 0, 0, 0]),
    ...ext(0x000d, [...u16(16), 4, 3, 8, 4, 4, 1, 5, 3, 8, 5, 5, 1, 8, 6, 6, 1]),
    ...ext(0x0012, []),
    ...ext(0x0033, [...u16(36), ...u16(0x001d), ...u16(32), ...rnd(32)]),
    ...ext(0x002d, [1, 1]), ...ext(0x002b, [4, 3, 4, 3, 3]),
    ...ext(0x001b, [2, 0, 2]), ...ext(0x0a0a, [0]),
  ];
  const suites = [0x0a0a, 0x1301, 0x1302, 0x1303, 0xc02b, 0xc02f, 0xc02c, 0xc030, 0xcca9, 0xcca8, 0xc013, 0xc014, 0x009c, 0x009d, 0x002f, 0x0035].flatMap(u16);
  const mk = x => { const body = [3, 3, ...new Array(32).fill(0), 32, ...rnd(32), ...u16(suites.length), ...suites, 1, 0, ...u16(x.length), ...x]; return [1, ...u24(body.length), ...body]; };
  let hs = mk(exts);
  if (hs.length + 4 <= 512) hs = mk([...exts, ...ext(0x0015, new Array(512 - hs.length - 4).fill(0))]);  // server requires record body >= 512
  const rec = Uint8Array.from([0x16, 3, 1, ...u16(hs.length), ...hs]);
  const digest = await hmac(key, rec);
  const ts = Math.floor(Date.now() / 1000);
  for (let i = 0; i < 4; i++) digest[28 + i] ^= ts >>> (8 * i) & 255;
  rec.set(digest, 11);
  return { rec, random: digest };
}
const tlsWrap = (type, d) => cat(Uint8Array.of(type, 3, 3, ...u16(d.length)), d);

// ---------- connection with buffered reads + deadline ----------
class Conn {
  constructor(sock, deadline) { this.s = sock; this.buf = new Uint8Array(0); this.dl = deadline; }
  async need(n) {
    while (this.buf.length < n) {
      const left = this.dl - Date.now();
      if (left <= 0) throw new Error('timeout');
      let t; const chunk = await Promise.race([this.s.read(), new Promise((_, r) => { t = setTimeout(() => r(new Error('timeout')), left); })]).finally(() => clearTimeout(t));
      if (!chunk) throw new Error('closed');
      this.buf = cat(this.buf, chunk);
    }
  }
  async take(n) { await this.need(n); const o = this.buf.slice(0, n); this.buf = this.buf.subarray(n); return o; }
}

const TAGS = { padded: Uint8Array.of(0xdd, 0xdd, 0xdd, 0xdd), inter: Uint8Array.of(0xee, 0xee, 0xee, 0xee) };
const REQ_PQ = [0xf1, 0x8e, 0x7e, 0xbe];   // req_pq_multi#be7e8ef1
const RES_PQ = [0x63, 0x24, 0x16, 0x05];   // resPQ#05162463

// opts: { open(host,port)->{write,read,close}, host, port, secret(string|parsed), timeoutMs, attempt, dc }
// Returns { ok:true, ms, kind } or { ok:false, err }
export async function checkProxy(o) {
  const sec = typeof o.secret === 'string' ? parseSecret(o.secret) : o.secret;
  if (!sec) return { ok: false, err: 'secret' };
  const t0 = Date.now(), deadline = t0 + (o.timeoutMs || 7000);
  let sock, dead = false;
  try {
    const opening = Promise.resolve(o.open(o.host, o.port)).then(s => { if (dead) s.close(); return s; });
    opening.catch(() => {});
    let t; sock = await Promise.race([opening, new Promise((_, r) => { t = setTimeout(() => r(new Error('connect')), deadline - Date.now()); })]).finally(() => clearTimeout(t));
    const c = new Conn(sock, deadline), tls = sec.kind === 'ee';
    // plain secrets: alternate padded-intermediate / intermediate across attempts (servers differ in what they accept)
    const tag = sec.kind === 'plain' && (o.attempt | 0) % 2 === 1 ? TAGS.inter : TAGS.padded, padded = tag === TAGS.padded;
    const { init, e, d } = await obfInit(sec.key, tag, o.dc || 2);

    let readPlain;   // () => Promise<Uint8Array> returns next decrypted chunk requirement helper
    let send;
    if (tls) {
      const { rec, random } = await tlsClientHello(sec.key, sec.domain);
      await sock.write(rec);
      // ServerHello + CCS + AppData must arrive as 3 records
      const burst = [];
      for (let i = 0; i < 3; i++) { const h = await c.take(5); const body = await c.take(h[3] << 8 | h[4]); burst.push(h, body); }
      if (burst[0][0] !== 0x16 || burst[2][0] !== 0x14) throw new Error('tls');
      const all = cat(...burst), sv = all.slice(11, 43); all.fill(0, 11, 43);
      if (!eq(await hmac(sec.key, cat(random, all)), sv)) throw new Error('tls-digest');
      await sock.write(cat(Uint8Array.of(0x14, 3, 3, 0, 1, 1), tlsWrap(0x17, init)));
      send = b => sock.write(tlsWrap(0x17, b));
      // inbound: strip TLS records into a plain byte stream
      let plain = new Uint8Array(0);
      readPlain = async n => {
        while (plain.length < n) {
          const h = await c.take(5), body = await c.take(h[3] << 8 | h[4]);
          if (h[0] === 0x17) plain = cat(plain, body); else if (h[0] !== 0x14) throw new Error('tls-rec');
        }
        const out = plain.slice(0, n); plain = plain.subarray(n); return out;
      };
    } else {
      await sock.write(init);
      send = b => sock.write(b);
      readPlain = n => c.take(n);
    }

    // unencrypted req_pq_multi
    const nonce = rnd(16);
    const mid = new Uint8Array(8); new DataView(mid.buffer).setUint32(4, Math.floor(Date.now() / 1000), true);   // msg_id = unix time << 32 (divisible by 4)
    const data = cat(Uint8Array.from(REQ_PQ), nonce);
    const payload = cat(new Uint8Array(8), mid, Uint8Array.of(data.length, 0, 0, 0), data);
    const padn = padded ? rnd(1)[0] & 3 : 0, body = cat(payload, rnd(padn));
    const frame = cat(Uint8Array.of(body.length & 255, body.length >> 8 & 255, 0, 0), body);
    await send(await e.xor(frame));

    // read response: [len:4][payload]
    const lenB = await d.xor(await readPlain(4));
    let len = (lenB[0] | lenB[1] << 8 | lenB[2] << 16 | lenB[3] << 24) >>> 0;
    if (len & 0x80000000) throw new Error('quickack');
    if (len > 4096) throw new Error('badlen');
    const resp = await d.xor(await readPlain(len));
    if (len === 4) throw new Error('tg-error');        // negative int32 transport error
    if (resp.length < 56 || resp.subarray(0, 8).some(x => x) || !eq(resp.subarray(20, 24), Uint8Array.from(RES_PQ)) || !eq(resp.subarray(24, 40), nonce)) throw new Error('badres');
    return { ok: true, ms: Date.now() - t0, kind: sec.kind };
  } catch (err) {
    return { ok: false, err: String(err && err.message || err) };
  } finally {
    dead = true; try { sock && sock.close(); } catch {}
  }
}
