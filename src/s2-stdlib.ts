/**
 * StateScript v0.6 High-Performance Pure Core & Modern Crypto Runtime (`src/s2-stdlib.ts`)
 *
 * Zero npm dependencies (Node 22 built-in `node:crypto` only for hardware-backed crypto).
 * Provides exact parity with `runtime/verin_s2_rt.inc` for:
 *   - `bytes.*`: SIMD-style find/count/eq/cmp/copy/xor, hex/base64/base64url/utf8, crc32/crc32c/xxhash32/xxhash64
 *   - `crypto.*`: blake3, sha256.bytes, sha512, hmac.sha256/512, AES-256-GCM, ChaCha20-Poly1305, Ed25519, X25519, HKDF, scrypt, eq
 *   - `u8.is.*` byte predicates & `Cursor` ASCII/varint/bit scanners
 *   - `Map` / `LruMap` & `BitSet` (durable CoW + JSON snapshot serializable)
 *   - Typed-array `bsearch` & `heap.push`/`heap.pop`
 *   - Linear-time `glob.match`/`glob.compile`, pure `path.*`, and pure `ip.*` / `cidr`
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  scryptSync,
  sign as cryptoSign,
  timingSafeEqual,
  verify as cryptoVerify,
} from "node:crypto";

// ============================================================================
// Helpers: Byte Coercion
// ============================================================================

export function toBytes(v: unknown): Uint8Array {
  if (v instanceof Uint8Array) return v;
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  if (Array.isArray(v)) {
    const out = new Uint8Array(v.length);
    for (let i = 0; i < v.length; i++) out[i] = Number(v[i]) & 0xff;
    return out;
  }
  if (typeof v === "string") return Buffer.from(v, "utf8");
  if (v === null || v === undefined) return new Uint8Array(0);
  if (typeof v === "object" && typeof (v as { revealForAuthorizedSink?: unknown }).revealForAuthorizedSink === "function") {
    return Buffer.from((v as { revealForAuthorizedSink(): string }).revealForAuthorizedSink(), "utf8");
  }
  return Buffer.from(String(v), "utf8");
}

function bytesToHexStr(b: Uint8Array): string {
  return Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("hex");
}

// ============================================================================
// 1. `bytes.*` — Bulk Scanning, Memory Ops, Encodings, & Hardware Checksums
// ============================================================================

export function bytesFind(buf: Uint8Array, needle: number, from = 0): number {
  const b = needle & 0xff;
  const start = from < 0 ? 0 : from;
  for (let i = start; i < buf.length; i++) {
    if (buf[i] === b) return i;
  }
  return -1;
}

export function bytesFindLast(buf: Uint8Array, needle: number): number {
  const b = needle & 0xff;
  for (let i = buf.length - 1; i >= 0; i--) {
    if (buf[i] === b) return i;
  }
  return -1;
}

export function bytesFindBytes(buf: Uint8Array, sub: Uint8Array, from = 0): number {
  const start = from < 0 ? 0 : from;
  if (sub.length === 0) return start <= buf.length ? start : -1;
  if (sub.length > buf.length - start) return -1;
  const first = sub[0];
  const limit = buf.length - sub.length;
  for (let i = start; i <= limit; i++) {
    if (buf[i] !== first) continue;
    let ok = true;
    for (let j = 1; j < sub.length; j++) {
      if (buf[i + j] !== sub[j]) { ok = false; break; }
    }
    if (ok) return i;
  }
  return -1;
}

export function bytesFindAny(buf: Uint8Array, set: Uint8Array, from = 0): number {
  const start = from < 0 ? 0 : from;
  if (set.length === 0 || start >= buf.length) return -1;
  const table = new Uint8Array(256);
  for (let i = 0; i < set.length; i++) table[set[i]] = 1;
  for (let i = start; i < buf.length; i++) {
    if (table[buf[i]]) return i;
  }
  return -1;
}

export function bytesCount(buf: Uint8Array, needle: number): number {
  const b = needle & 0xff;
  let c = 0;
  for (let i = 0; i < buf.length; i++) if (buf[i] === b) c++;
  return c;
}

export function bytesEq(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export function bytesCmp(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
}

export function bytesStarts(buf: Uint8Array, pfx: Uint8Array): boolean {
  if (pfx.length > buf.length) return false;
  for (let i = 0; i < pfx.length; i++) if (buf[i] !== pfx[i]) return false;
  return true;
}

export function bytesEnds(buf: Uint8Array, sfx: Uint8Array): boolean {
  if (sfx.length > buf.length) return false;
  const off = buf.length - sfx.length;
  for (let i = 0; i < sfx.length; i++) if (buf[off + i] !== sfx[i]) return false;
  return true;
}

export function bytesCopy(dst: Uint8Array, dstOff: number, src: Uint8Array, srcOff = 0, len?: number): number {
  if (dstOff < 0 || srcOff < 0 || dstOff >= dst.length || srcOff >= src.length) return 0;
  const maxSrc = src.length - srcOff;
  const maxDst = dst.length - dstOff;
  const n = Math.max(0, Math.min(len ?? maxSrc, maxSrc, maxDst));
  dst.set(src.subarray(srcOff, srcOff + n), dstOff);
  return n;
}

export function bytesXor(buf: Uint8Array, mask: Uint8Array): Uint8Array {
  const out = new Uint8Array(buf.length);
  if (mask.length === 0) {
    out.set(buf);
    return out;
  }
  const mlen = mask.length;
  for (let i = 0; i < buf.length; i++) out[i] = buf[i] ^ mask[i % mlen];
  return out;
}

export function bytesHexEncode(buf: Uint8Array): string {
  return bytesToHexStr(buf);
}

export function bytesHexDecode(str: string): Uint8Array | null {
  if (str.length % 2 !== 0) return null;
  const out = new Uint8Array(str.length / 2);
  for (let i = 0; i < out.length; i++) {
    const hi = hexNib(str.charCodeAt(i * 2));
    const lo = hexNib(str.charCodeAt(i * 2 + 1));
    if (hi < 0 || lo < 0) return null;
    out[i] = (hi << 4) | lo;
  }
  return out;
}

function hexNib(c: number): number {
  if (c >= 48 && c <= 57) return c - 48;
  if (c >= 97 && c <= 102) return c - 87;
  if (c >= 65 && c <= 70) return c - 55;
  return -1;
}

export function bytesBase64Encode(buf: Uint8Array, urlSafe = false): string {
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  return urlSafe ? b.toString("base64url") : b.toString("base64");
}

export function bytesBase64Decode(str: string, urlSafe = false): Uint8Array | null {
  const clean = str.trim();
  if (urlSafe) {
    if (!/^[A-Za-z0-9\-_]*={0,2}$/.test(clean)) return null;
    return new Uint8Array(Buffer.from(clean, "base64url"));
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) return null;
  return new Uint8Array(Buffer.from(clean, "base64"));
}

export function bytesUtf8Valid(buf: Uint8Array): boolean {
  let i = 0;
  const n = buf.length;
  while (i < n) {
    const b0 = buf[i];
    if (b0 < 0x80) { i++; continue; }
    if (b0 >= 0xc2 && b0 <= 0xdf) {
      if (i + 1 >= n || (buf[i + 1] & 0xc0) !== 0x80) return false;
      i += 2;
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      if (i + 2 >= n) return false;
      const b1 = buf[i + 1], b2 = buf[i + 2];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) return false;
      if (b0 === 0xe0 && b1 < 0xa0) return false;
      if (b0 === 0xed && b1 >= 0xa0) return false;
      i += 3;
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      if (i + 3 >= n) return false;
      const b1 = buf[i + 1], b2 = buf[i + 2], b3 = buf[i + 3];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) return false;
      if (b0 === 0xf0 && b1 < 0x90) return false;
      if (b0 === 0xf4 && b1 >= 0x90) return false;
      i += 4;
    } else {
      return false;
    }
  }
  return true;
}

// CRC32 (IEEE 0xEDB88320) & CRC32C (Castagnoli 0x82F63B78)
function makeCrcTable(poly: number): Uint32Array {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? (poly ^ (c >>> 1)) >>> 0 : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
}
const CRC32_IEEE_TABLE = makeCrcTable(0xedb88320);
const CRC32C_TABLE = makeCrcTable(0x82f63b78);

export function bytesCrc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC32_IEEE_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function bytesCrc32c(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC32C_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function rotl32(x: number, r: number): number {
  return ((x << r) | (x >>> (32 - r))) >>> 0;
}

export function bytesXxhash32(buf: Uint8Array, seed = 0): number {
  const P1 = 2654435761, P2 = 2246822519, P3 = 3266489917, P4 = 668265263, P5 = 374761393;
  const n = buf.length;
  let p = 0;
  let h32: number;
  const s = seed >>> 0;
  if (n >= 16) {
    let v1 = (s + P1 + P2) >>> 0;
    let v2 = (s + P2) >>> 0;
    let v3 = s;
    let v4 = (s - P1) >>> 0;
    const limit = n - 16;
    while (p <= limit) {
      const k1 = (buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16) | (buf[p + 3] << 24)) >>> 0; p += 4;
      v1 = Math.imul(rotl32((v1 + Math.imul(k1, P2)) >>> 0, 13), P1) >>> 0;
      const k2 = (buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16) | (buf[p + 3] << 24)) >>> 0; p += 4;
      v2 = Math.imul(rotl32((v2 + Math.imul(k2, P2)) >>> 0, 13), P1) >>> 0;
      const k3 = (buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16) | (buf[p + 3] << 24)) >>> 0; p += 4;
      v3 = Math.imul(rotl32((v3 + Math.imul(k3, P2)) >>> 0, 13), P1) >>> 0;
      const k4 = (buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16) | (buf[p + 3] << 24)) >>> 0; p += 4;
      v4 = Math.imul(rotl32((v4 + Math.imul(k4, P2)) >>> 0, 13), P1) >>> 0;
    }
    h32 = (rotl32(v1, 1) + rotl32(v2, 7) + rotl32(v3, 12) + rotl32(v4, 18)) >>> 0;
  } else {
    h32 = (s + P5) >>> 0;
  }
  h32 = (h32 + n) >>> 0;
  while (p + 4 <= n) {
    const k = (buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16) | (buf[p + 3] << 24)) >>> 0;
    h32 = Math.imul(rotl32((h32 + Math.imul(k, P3)) >>> 0, 17), P4) >>> 0;
    p += 4;
  }
  while (p < n) {
    h32 = Math.imul(rotl32((h32 + Math.imul(buf[p], P5)) >>> 0, 11), P1) >>> 0;
    p++;
  }
  h32 = Math.imul(h32 ^ (h32 >>> 15), P2) >>> 0;
  h32 = Math.imul(h32 ^ (h32 >>> 13), P3) >>> 0;
  return (h32 ^ (h32 >>> 16)) >>> 0;
}

const M64 = 0xffffffffffffffffn;
function rotl64(x: bigint, r: bigint): bigint {
  return (((x << r) | (x >> (64n - r))) & M64);
}
function readU64LE(buf: Uint8Array, p: number): bigint {
  return (
    BigInt(buf[p]) |
    (BigInt(buf[p + 1]) << 8n) |
    (BigInt(buf[p + 2]) << 16n) |
    (BigInt(buf[p + 3]) << 24n) |
    (BigInt(buf[p + 4]) << 32n) |
    (BigInt(buf[p + 5]) << 40n) |
    (BigInt(buf[p + 6]) << 48n) |
    (BigInt(buf[p + 7]) << 56n)
  );
}

export function bytesXxhash64Hex(buf: Uint8Array, seed = 0): string {
  const P1 = 11400714785074694791n;
  const P2 = 14029467366897019727n;
  const P3 = 1609587929392839161n;
  const P4 = 9650029242287828579n;
  const P5 = 2870177450012600261n;
  const n = buf.length;
  const s = BigInt(seed >>> 0);
  let p = 0;
  let h: bigint;
  const round64 = (acc: bigint, inp: bigint) =>
    (rotl64((acc + ((inp * P2) & M64)) & M64, 31n) * P1) & M64;
  const merge64 = (acc: bigint, val: bigint) =>
    (((acc ^ round64(0n, val)) * P1 + P4) & M64);

  if (n >= 32) {
    let v1 = (s + P1 + P2) & M64;
    let v2 = (s + P2) & M64;
    let v3 = s;
    let v4 = (s - P1) & M64;
    while (p <= n - 32) {
      v1 = round64(v1, readU64LE(buf, p)); p += 8;
      v2 = round64(v2, readU64LE(buf, p)); p += 8;
      v3 = round64(v3, readU64LE(buf, p)); p += 8;
      v4 = round64(v4, readU64LE(buf, p)); p += 8;
    }
    h = (rotl64(v1, 1n) + rotl64(v2, 7n) + rotl64(v3, 12n) + rotl64(v4, 18n)) & M64;
    h = merge64(h, v1);
    h = merge64(h, v2);
    h = merge64(h, v3);
    h = merge64(h, v4);
  } else {
    h = (s + P5) & M64;
  }
  h = (h + BigInt(n)) & M64;
  while (p + 8 <= n) {
    const k1 = round64(0n, readU64LE(buf, p));
    h = ((rotl64(h ^ k1, 27n) * P1 + P4) & M64);
    p += 8;
  }
  if (p + 4 <= n) {
    const u32 = BigInt((buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16) | (buf[p + 3] << 24)) >>> 0);
    h = ((rotl64(h ^ ((u32 * P1) & M64), 23n) * P2 + P3) & M64);
    p += 4;
  }
  while (p < n) {
    h = ((rotl64(h ^ ((BigInt(buf[p]) * P5) & M64), 11n) * P1) & M64);
    p++;
  }
  h = ((h ^ (h >> 33n)) * P2) & M64;
  h = ((h ^ (h >> 29n)) * P3) & M64;
  h = (h ^ (h >> 32n)) & M64;
  return h.toString(16).padStart(16, "0");
}

// ============================================================================
// 2. `crypto.*` — Modern Constant-Time & Hardware-Backed Crypto (Zero npm Deps)
// ============================================================================

// Zero-dependency spec-exact BLAKE3 (32-byte digest)
const B3_IV = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);
const B3_MSG_PERM = [2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8];
const B3_CHUNK_START = 1;
const B3_CHUNK_END = 2;
const B3_PARENT = 4;
const B3_ROOT = 8;

function b3G(s: Uint32Array, a: number, b: number, c: number, d: number, mx: number, my: number): void {
  s[a] = (s[a] + s[b] + mx) >>> 0;
  s[d] = rotl32(s[d] ^ s[a], 16);
  s[c] = (s[c] + s[d]) >>> 0;
  s[b] = rotl32(s[b] ^ s[c], 20);
  s[a] = (s[a] + s[b] + my) >>> 0;
  s[d] = rotl32(s[d] ^ s[a], 24);
  s[c] = (s[c] + s[d]) >>> 0;
  s[b] = rotl32(s[b] ^ s[c], 25);
}

function b3Compress(cv: Uint32Array, blockWords: Uint32Array, counter: number, blockLen: number, flags: number): Uint32Array {
  const s = new Uint32Array(16);
  s.set(cv, 0);
  s[8] = B3_IV[0]; s[9] = B3_IV[1]; s[10] = B3_IV[2]; s[11] = B3_IV[3];
  s[12] = counter >>> 0;
  s[13] = Math.floor(counter / 0x100000000) >>> 0;
  s[14] = blockLen >>> 0;
  s[15] = flags >>> 0;

  const m = new Uint32Array(blockWords);
  const tmp = new Uint32Array(16);
  for (let r = 0; r < 7; r++) {
    b3G(s, 0, 4, 8, 12, m[0], m[1]);
    b3G(s, 1, 5, 9, 13, m[2], m[3]);
    b3G(s, 2, 6, 10, 14, m[4], m[5]);
    b3G(s, 3, 7, 11, 15, m[6], m[7]);
    b3G(s, 0, 5, 10, 15, m[8], m[9]);
    b3G(s, 1, 6, 11, 12, m[10], m[11]);
    b3G(s, 2, 7, 8, 13, m[12], m[13]);
    b3G(s, 3, 4, 9, 14, m[14], m[15]);
    if (r < 6) {
      for (let i = 0; i < 16; i++) tmp[i] = m[B3_MSG_PERM[i]];
      m.set(tmp);
    }
  }
  for (let i = 0; i < 8; i++) {
    s[i] = (s[i] ^ s[i + 8]) >>> 0;
    s[i + 8] = (s[i + 8] ^ cv[i]) >>> 0;
  }
  return s;
}

function bytesToWords16(src: Uint8Array, off: number, len: number): Uint32Array {
  const w = new Uint32Array(16);
  const tmp = new Uint8Array(64);
  if (len > 0) tmp.set(src.subarray(off, off + len), 0);
  for (let i = 0; i < 16; i++) {
    w[i] = (tmp[i * 4] | (tmp[i * 4 + 1] << 8) | (tmp[i * 4 + 2] << 16) | (tmp[i * 4 + 3] << 24)) >>> 0;
  }
  return w;
}

export function cryptoBlake3Bytes(input: Uint8Array): Uint8Array {
  const cvStack: Uint32Array[] = [];
  let chunkCounter = 0;
  let pos = 0;

  const parentCv = (left: Uint32Array, right: Uint32Array, isRoot: boolean): Uint32Array => {
    const bw = new Uint32Array(16);
    bw.set(left, 0);
    bw.set(right, 8);
    return b3Compress(B3_IV, bw, 0, 64, B3_PARENT | (isRoot ? B3_ROOT : 0)).subarray(0, 8);
  };

  if (input.length === 0) {
    const outWords = b3Compress(B3_IV, new Uint32Array(16), 0, 0, B3_CHUNK_START | B3_CHUNK_END | B3_ROOT);
    const out = new Uint8Array(32);
    for (let i = 0; i < 8; i++) {
      out[i * 4] = outWords[i] & 0xff;
      out[i * 4 + 1] = (outWords[i] >>> 8) & 0xff;
      out[i * 4 + 2] = (outWords[i] >>> 16) & 0xff;
      out[i * 4 + 3] = (outWords[i] >>> 24) & 0xff;
    }
    return out;
  }

  let finalWords: Uint32Array | null = null;
  while (pos < input.length) {
    const chunkLen = Math.min(1024, input.length - pos);
    const isLastChunk = pos + chunkLen === input.length;
    let cv = new Uint32Array(B3_IV);
    let blockOff = 0;
    let blocksCompressed = 0;
    while (blockOff < chunkLen) {
      const bLen = Math.min(64, chunkLen - blockOff);
      const isLastBlock = blockOff + bLen === chunkLen;
      let flags = 0;
      if (blocksCompressed === 0) flags |= B3_CHUNK_START;
      if (isLastBlock) flags |= B3_CHUNK_END;
      const bw = bytesToWords16(input, pos + blockOff, bLen);
      if (isLastChunk && isLastBlock && cvStack.length === 0) {
        finalWords = b3Compress(cv, bw, chunkCounter, bLen, flags | B3_ROOT);
      } else {
        cv = b3Compress(cv, bw, chunkCounter, bLen, flags).subarray(0, 8);
      }
      blockOff += bLen;
      blocksCompressed++;
    }
    pos += chunkLen;
    if (!finalWords) {
      if (!isLastChunk) {
        let totalChunks = chunkCounter + 1;
        while ((totalChunks & 1) === 0) {
          cv = parentCv(cvStack.pop()!, cv, false);
          totalChunks >>>= 1;
        }
        cvStack.push(cv);
      } else {
        while (cvStack.length > 1) {
          cv = parentCv(cvStack.pop()!, cv, false);
        }
        finalWords = parentCv(cvStack.pop()!, cv, true);
      }
    }
    chunkCounter++;
  }

  const out = new Uint8Array(32);
  for (let i = 0; i < 8; i++) {
    out[i * 4] = finalWords![i] & 0xff;
    out[i * 4 + 1] = (finalWords![i] >>> 8) & 0xff;
    out[i * 4 + 2] = (finalWords![i] >>> 16) & 0xff;
    out[i * 4 + 3] = (finalWords![i] >>> 24) & 0xff;
  }
  return out;
}

export function cryptoBlake3Hex(input: Uint8Array): string {
  return bytesToHexStr(cryptoBlake3Bytes(input));
}

export function cryptoSha256Bytes(input: Uint8Array): Uint8Array {
  return new Uint8Array(createHash("sha256").update(input).digest());
}

export function cryptoSha512Bytes(input: Uint8Array): Uint8Array {
  return new Uint8Array(createHash("sha512").update(input).digest());
}

export function cryptoSha512Hex(input: Uint8Array): string {
  return createHash("sha512").update(input).digest("hex");
}

export function cryptoHmacSha256Hex(key: Uint8Array, data: Uint8Array): string {
  return createHmac("sha256", key).update(data).digest("hex");
}

export function cryptoHmacSha512Hex(key: Uint8Array, data: Uint8Array): string {
  return createHmac("sha512", key).update(data).digest("hex");
}

export function cryptoEqBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  if (a.length === 0) return true;
  return timingSafeEqual(a, b);
}

// AEAD: AES-256-GCM & ChaCha20-Poly1305 (output = ciphertext || 16-byte tag)
export function cryptoAeadSeal(
  algo: "aes-256-gcm" | "chacha20-poly1305",
  key: Uint8Array,
  nonce: Uint8Array,
  plaintext: Uint8Array,
  aad?: Uint8Array,
): Uint8Array {
  if (key.length !== 32) throw new Error(`crypto.aead: key must be 32 bytes (got ${key.length})`);
  if (nonce.length !== 12) throw new Error(`crypto.aead: nonce must be 12 bytes (got ${nonce.length})`);
  const cipher = createCipheriv(algo, key, nonce, { authTagLength: 16 });
  if (aad && aad.length > 0) cipher.setAAD(aad);
  const c1 = cipher.update(plaintext);
  const c2 = cipher.final();
  const tag = cipher.getAuthTag();
  const out = new Uint8Array(c1.length + c2.length + tag.length);
  out.set(c1, 0);
  out.set(c2, c1.length);
  out.set(tag, c1.length + c2.length);
  return out;
}

export function cryptoAeadOpen(
  algo: "aes-256-gcm" | "chacha20-poly1305",
  key: Uint8Array,
  nonce: Uint8Array,
  ciphertextWithTag: Uint8Array,
  aad?: Uint8Array,
): Uint8Array | null {
  if (key.length !== 32 || nonce.length !== 12 || ciphertextWithTag.length < 16) return null;
  try {
    const ct = ciphertextWithTag.subarray(0, ciphertextWithTag.length - 16);
    const tag = ciphertextWithTag.subarray(ciphertextWithTag.length - 16);
    const decipher = createDecipheriv(algo, key, nonce, { authTagLength: 16 });
    if (aad && aad.length > 0) decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const p1 = decipher.update(ct);
    const p2 = decipher.final();
    const out = new Uint8Array(p1.length + p2.length);
    out.set(p1, 0);
    out.set(p2, p1.length);
    return out;
  } catch {
    return null;
  }
}

// Raw 32-byte Ed25519 & X25519 keys wrapped/unwrapped cleanly via DER prefixes (RFC 8410)
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");

export function cryptoEd25519Keygen(): { publicKey: Uint8Array; secretKey: Uint8Array } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" });
  return {
    publicKey: new Uint8Array(spki.subarray(spki.length - 32)),
    secretKey: new Uint8Array(pkcs8.subarray(pkcs8.length - 32)),
  };
}

export function cryptoEd25519Sign(secretKey: Uint8Array, msg: Uint8Array): Uint8Array {
  if (secretKey.length !== 32) throw new Error(`crypto.ed25519.sign: secretKey must be 32 bytes`);
  const keyObj = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(secretKey)]),
    format: "der",
    type: "pkcs8",
  });
  return new Uint8Array(cryptoSign(null, msg, keyObj));
}

export function cryptoEd25519Verify(publicKey: Uint8Array, msg: Uint8Array, sig: Uint8Array): boolean {
  if (publicKey.length !== 32 || sig.length !== 64) return false;
  try {
    const keyObj = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKey)]),
      format: "der",
      type: "spki",
    });
    return cryptoVerify(null, msg, keyObj, sig);
  } catch {
    return false;
  }
}

export function cryptoX25519Keygen(): { publicKey: Uint8Array; secretKey: Uint8Array } {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" });
  return {
    publicKey: new Uint8Array(spki.subarray(spki.length - 32)),
    secretKey: new Uint8Array(pkcs8.subarray(pkcs8.length - 32)),
  };
}

export function cryptoX25519Shared(secretKey: Uint8Array, peerPublicKey: Uint8Array): Uint8Array {
  if (secretKey.length !== 32 || peerPublicKey.length !== 32) {
    throw new Error(`crypto.x25519.shared: keys must be 32 bytes`);
  }
  const priv = createPrivateKey({
    key: Buffer.concat([X25519_PKCS8_PREFIX, Buffer.from(secretKey)]),
    format: "der",
    type: "pkcs8",
  });
  const pub = createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, Buffer.from(peerPublicKey)]),
    format: "der",
    type: "spki",
  });
  return new Uint8Array(diffieHellman({ privateKey: priv, publicKey: pub }));
}

export function cryptoHkdfSha256(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, len: number): Uint8Array {
  return new Uint8Array(hkdfSync("sha256", ikm, salt, info, len));
}

export function cryptoScrypt(pw: Uint8Array, salt: Uint8Array, len = 32, N = 16384, r = 8, p = 1): Uint8Array {
  return new Uint8Array(scryptSync(pw, salt, len, { N, r, p, maxmem: 128 * N * r * 2 }));
}

// ============================================================================
// 3. Byte Predicates (`u8.is.*`) & Varint / Cursor Helpers
// ============================================================================

export function u8IsDigit(b: number): boolean { return b >= 48 && b <= 57; }
export function u8IsHex(b: number): boolean {
  return (b >= 48 && b <= 57) || (b >= 65 && b <= 70) || (b >= 97 && b <= 102);
}
export function u8IsAlpha(b: number): boolean {
  return (b >= 65 && b <= 90) || (b >= 97 && b <= 122);
}
export function u8IsAlnum(b: number): boolean { return u8IsAlpha(b) || u8IsDigit(b); }
export function u8IsWs(b: number): boolean { return b === 32 || b === 9 || b === 10 || b === 13; }
export function u8IsAscii(b: number): boolean { return b >= 0 && b <= 127; }

export function encodeUleb128(val: number): number[] {
  let v = BigInt(Math.max(0, Math.trunc(val)));
  const out: number[] = [];
  do {
    let byte = Number(v & 0x7fn);
    v >>= 7n;
    if (v !== 0n) byte |= 0x80;
    out.push(byte);
  } while (v !== 0n);
  return out;
}

export function encodeZigzag(val: number): number[] {
  const n = BigInt(Math.trunc(val));
  const zz = n >= 0n ? n * 2n : (-n) * 2n - 1n;
  let v = zz;
  const out: number[] = [];
  do {
    let byte = Number(v & 0x7fn);
    v >>= 7n;
    if (v !== 0n) byte |= 0x80;
    out.push(byte);
  } while (v !== 0n);
  return out;
}

// ============================================================================
// 4. First-Class `Map` / `LruMap`, `BitSet`, & Typed-Array `bsearch` / `heap`
// ============================================================================

export class VerinMapObj {
  readonly __ssKind = "map" as const;
  readonly lruCap: number; // 0 = regular Map, >0 = LRU Map with max capacity
  readonly map: Map<string, unknown>;

  constructor(lruCap = 0, entries?: Iterable<[string, unknown]>) {
    this.lruCap = lruCap > 0 ? Math.trunc(lruCap) : 0;
    this.map = new Map<string, unknown>(entries);
  }

  get len(): number { return this.map.size; }

  get(key: string): unknown {
    if (!this.map.has(key)) return null;
    const val = this.map.get(key);
    if (this.lruCap > 0) {
      this.map.delete(key);
      this.map.set(key, val);
    }
    return val ?? null;
  }

  peek(key: string): unknown {
    return this.map.has(key) ? (this.map.get(key) ?? null) : null;
  }

  has(key: string): boolean {
    return this.map.has(key);
  }

  set(key: string, val: unknown): this {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, val);
    if (this.lruCap > 0 && this.map.size > this.lruCap) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
    return this;
  }

  del(key: string): boolean {
    return this.map.delete(key);
  }

  evict(): unknown {
    const first = this.map.entries().next();
    if (first.done) return null;
    this.map.delete(first.value[0]);
    return { key: first.value[0], value: first.value[1] };
  }

  keys(): string[] {
    return Array.from(this.map.keys());
  }

  clone(): VerinMapObj {
    return new VerinMapObj(this.lruCap, this.map.entries());
  }

  toJSON(): Record<string, unknown> {
    const obj: Record<string, unknown> = {};
    for (const [k, v] of this.map) obj[k] = v;
    return { __ssMap: true, lruCap: this.lruCap, entries: Array.from(this.map.entries()) };
  }

  static fromJSON(raw: unknown): VerinMapObj | null {
    if (!raw || typeof raw !== "object" || !(raw as Record<string, unknown>).__ssMap) return null;
    const r = raw as { lruCap?: number; entries?: [string, unknown][] };
    return new VerinMapObj(r.lruCap ?? 0, r.entries ?? []);
  }
}

export class VerinBitSetObj {
  readonly __ssKind = "bitset" as const;
  readonly nbits: number;
  readonly words: Uint32Array;

  constructor(nbits: number, words?: Uint32Array) {
    this.nbits = Math.max(0, Math.trunc(nbits));
    const nwords = Math.ceil(this.nbits / 32);
    this.words = words ? new Uint32Array(words) : new Uint32Array(nwords);
  }

  get len(): number { return this.nbits; }

  set(i: number): this {
    const idx = Math.trunc(i);
    if (idx >= 0 && idx < this.nbits) this.words[idx >>> 5] |= 1 << (idx & 31);
    return this;
  }

  clear(i: number): this {
    const idx = Math.trunc(i);
    if (idx >= 0 && idx < this.nbits) this.words[idx >>> 5] &= ~(1 << (idx & 31));
    return this;
  }

  test(i: number): boolean {
    const idx = Math.trunc(i);
    if (idx < 0 || idx >= this.nbits) return false;
    return ((this.words[idx >>> 5] >>> (idx & 31)) & 1) !== 0;
  }

  count(): number {
    let total = 0;
    for (let i = 0; i < this.words.length; i++) {
      let x = this.words[i];
      x = x - ((x >>> 1) & 0x55555555);
      x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
      total += (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
    }
    return total;
  }

  firstOne(): number {
    for (let w = 0; w < this.words.length; w++) {
      const v = this.words[w];
      if (v !== 0) {
        const bit = 31 - Math.clz32(v & -v);
        const idx = (w << 5) + bit;
        return idx < this.nbits ? idx : -1;
      }
    }
    return -1;
  }

  firstZero(): number {
    for (let w = 0; w < this.words.length; w++) {
      const inv = (~this.words[w]) >>> 0;
      if (inv !== 0) {
        const bit = 31 - Math.clz32(inv & -inv);
        const idx = (w << 5) + bit;
        return idx < this.nbits ? idx : -1;
      }
    }
    return -1;
  }

  and(other: VerinBitSetObj): VerinBitSetObj {
    const out = new VerinBitSetObj(Math.min(this.nbits, other.nbits));
    for (let i = 0; i < out.words.length; i++) out.words[i] = (this.words[i] & other.words[i]) >>> 0;
    return out;
  }

  or(other: VerinBitSetObj): VerinBitSetObj {
    const out = new VerinBitSetObj(Math.max(this.nbits, other.nbits));
    for (let i = 0; i < out.words.length; i++) {
      out.words[i] = ((this.words[i] ?? 0) | (other.words[i] ?? 0)) >>> 0;
    }
    return out;
  }

  clone(): VerinBitSetObj {
    return new VerinBitSetObj(this.nbits, this.words);
  }

  toJSON(): Record<string, unknown> {
    return { __ssBitSet: true, nbits: this.nbits, words: Array.from(this.words) };
  }

  static fromJSON(raw: unknown): VerinBitSetObj | null {
    if (!raw || typeof raw !== "object" || !(raw as Record<string, unknown>).__ssBitSet) return null;
    const r = raw as { nbits?: number; words?: number[] };
    return new VerinBitSetObj(r.nbits ?? 0, new Uint32Array(r.words ?? []));
  }
}

export function arrBsearch(arr: number[], target: number): number {
  let lo = 0;
  let hi = arr.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const v = arr[mid];
    if (v === target) return mid;
    if (v < target) lo = mid + 1;
    else hi = mid - 1;
  }
  return -(lo + 1); // negative insertion point (~idx gives lower_bound)
}

export function arrHeapPush(arr: number[], val: number): number[] {
  arr.push(val);
  let i = arr.length - 1;
  while (i > 0) {
    const p = (i - 1) >>> 1;
    if (arr[p] <= arr[i]) break;
    const tmp = arr[p]; arr[p] = arr[i]; arr[i] = tmp;
    i = p;
  }
  return arr;
}

export function arrHeapPop(arr: number[]): number | null {
  if (arr.length === 0) return null;
  const top = arr[0];
  const last = arr.pop()!;
  if (arr.length > 0) {
    arr[0] = last;
    let i = 0;
    const n = arr.length;
    while (true) {
      let best = i;
      const l = i * 2 + 1;
      const r = l + 1;
      if (l < n && arr[l] < arr[best]) best = l;
      if (r < n && arr[r] < arr[best]) best = r;
      if (best === i) break;
      const tmp = arr[i]; arr[i] = arr[best]; arr[best] = tmp;
      i = best;
    }
  }
  return top;
}

// ============================================================================
// 5. Linear-Time `glob`, Pure `path.*`, & Pure `ip.*` / `cidr`
// ============================================================================

// Guaranteed O(N*M) linear-time NFA DP glob matcher (zero catastrophic backtracking / ReDoS).
// Supports: `*` (non-`/` chars), `**` (any chars including `/`, plus zero-dir globstar), `?` (single non-`/`), `[a-z]` / `[!a-z]`.
export function globMatch(pattern: string, text: string): boolean {
  type Tok =
    | { kind: "lit"; ch: number }
    | { kind: "any1" }
    | { kind: "star" }
    | { kind: "globstar" }
    | { kind: "gs_slash_enter" }
    | { kind: "gs_slash_body" }
    | { kind: "class"; neg: boolean; ranges: Array<[number, number]> };

  const toks: Tok[] = [];
  for (let i = 0; i < pattern.length; ) {
    const ch = pattern[i];
    if (ch === "*") {
      let dbl = false;
      while (i < pattern.length && pattern[i] === "*") {
        if (i + 1 < pattern.length && pattern[i + 1] === "*") dbl = true;
        i++;
      }
      if (dbl) {
        const slashOpt = i < pattern.length && pattern[i] === "/";
        if (slashOpt) {
          i++;
          toks.push({ kind: "gs_slash_enter" });
          toks.push({ kind: "gs_slash_body" });
        } else {
          toks.push({ kind: "globstar" });
        }
      } else {
        toks.push({ kind: "star" });
      }
    } else if (ch === "?") {
      toks.push({ kind: "any1" });
      i++;
    } else if (ch === "[") {
      const close = pattern.indexOf("]", i + 1);
      if (close > i + 1) {
        let k = i + 1;
        let neg = false;
        if (pattern[k] === "!" || pattern[k] === "^") { neg = true; k++; }
        const ranges: Array<[number, number]> = [];
        while (k < close) {
          if (k + 2 < close && pattern[k + 1] === "-") {
            ranges.push([pattern.charCodeAt(k), pattern.charCodeAt(k + 2)]);
            k += 3;
          } else {
            const c = pattern.charCodeAt(k);
            ranges.push([c, c]);
            k++;
          }
        }
        toks.push({ kind: "class", neg, ranges });
        i = close + 1;
      } else {
        toks.push({ kind: "lit", ch: 91 });
        i++;
      }
    } else {
      toks.push({ kind: "lit", ch: pattern.charCodeAt(i) });
      i++;
    }
  }

  const m = toks.length;
  let cur = new Uint8Array(m + 1);
  let nxt = new Uint8Array(m + 1);
  cur[0] = 1;

  const epsClosure = (arr: Uint8Array) => {
    for (let j = 0; j < m; j++) {
      if (!arr[j]) continue;
      const t = toks[j];
      if (t.kind === "star" || t.kind === "globstar") arr[j + 1] = 1;
      else if (t.kind === "gs_slash_enter" && j + 2 <= m) arr[j + 2] = 1;
    }
  };
  epsClosure(cur);

  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    nxt.fill(0);
    for (let j = 0; j < m; j++) {
      if (!cur[j]) continue;
      const t = toks[j];
      if (t.kind === "lit") {
        if (c === t.ch) nxt[j + 1] = 1;
      } else if (t.kind === "any1") {
        if (c !== 47) nxt[j + 1] = 1;
      } else if (t.kind === "star") {
        if (c !== 47) nxt[j] = 1;
      } else if (t.kind === "globstar") {
        nxt[j] = 1;
      } else if (t.kind === "gs_slash_enter") {
        nxt[j + 1] = 1;
        if (c === 47 && j + 2 <= m) nxt[j + 2] = 1;
      } else if (t.kind === "gs_slash_body") {
        nxt[j] = 1;
        if (c === 47) nxt[j + 1] = 1;
      } else if (t.kind === "class") {
        if (c !== 47) {
          let hit = false;
          for (const [lo, hi] of t.ranges) { if (c >= lo && c <= hi) { hit = true; break; } }
          if (t.neg ? !hit : hit) nxt[j + 1] = 1;
        }
      }
    }
    epsClosure(nxt);
    const tmp = cur; cur = nxt; nxt = tmp;
  }
  return cur[m] === 1;
}

export function pathNorm(p: string): string {
  if (p.length === 0) return ".";
  const abs = p[0] === "/";
  const parts = p.split("/");
  const stack: string[] = [];
  for (const seg of parts) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") stack.pop();
      else if (!abs) stack.push("..");
    } else {
      stack.push(seg);
    }
  }
  const joined = stack.join("/");
  if (abs) return "/" + joined;
  return joined.length > 0 ? joined : ".";
}

export function pathJoin(a: string, b: string): string {
  if (!a) return pathNorm(b);
  if (!b) return pathNorm(a);
  return pathNorm(`${a}/${b}`);
}

export function pathDir(p: string): string {
  const n = p.replace(/\/+$/, "");
  if (n.length === 0) return p.startsWith("/") ? "/" : ".";
  const idx = n.lastIndexOf("/");
  if (idx < 0) return ".";
  let end = idx;
  while (end > 1 && n[end - 1] === "/") end--;
  if (end === 0) return "/";
  return n.slice(0, end);
}

export function pathBase(p: string): string {
  const n = p.replace(/\/+$/, "");
  if (n.length === 0) return p.startsWith("/") ? "/" : "";
  const idx = n.lastIndexOf("/");
  return idx < 0 ? n : n.slice(idx + 1);
}

export function pathExt(p: string): string {
  const base = pathBase(p);
  const idx = base.lastIndexOf(".");
  if (idx <= 0) return "";
  return base.slice(idx);
}

// Pure IPv4 & IPv6 parsing + CIDR matching
export interface ParsedIp {
  version: 4 | 6;
  bytes: Uint8Array; // 4 bytes for IPv4, 16 bytes for IPv6
  v4: number;        // u32 for IPv4, 0 for IPv6
}

export function ipParse(raw: string): ParsedIp | null {
  const s = raw.trim();
  if (s.includes(":")) {
    const halves = s.split("::");
    if (halves.length > 2) return null;
    const parseGroups = (part: string): number[] | null => {
      if (!part) return [];
      const gs = part.split(":");
      const out: number[] = [];
      for (const g of gs) {
        if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
        out.push(parseInt(g, 16));
      }
      return out;
    };
    const left = parseGroups(halves[0]);
    if (!left) return null;
    let groups: number[];
    if (halves.length === 2) {
      const right = parseGroups(halves[1]);
      if (!right || left.length + right.length > 8) return null;
      groups = [...left, ...new Array(8 - left.length - right.length).fill(0), ...right];
    } else {
      if (left.length !== 8) return null;
      groups = left;
    }
    const bytes = new Uint8Array(16);
    for (let i = 0; i < 8; i++) {
      bytes[i * 2] = (groups[i] >>> 8) & 0xff;
      bytes[i * 2 + 1] = groups[i] & 0xff;
    }
    return { version: 6, bytes, v4: 0 };
  }
  const parts = s.split(".");
  if (parts.length !== 4) return null;
  const bytes = new Uint8Array(4);
  for (let i = 0; i < 4; i++) {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(parts[i])) return null;
    const n = Number(parts[i]);
    if (n > 255) return null;
    bytes[i] = n;
  }
  const v4 = ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
  return { version: 4, bytes, v4 };
}

export function ipCidrHas(cidr: string, addrStr: string): boolean {
  const slash = cidr.indexOf("/");
  if (slash < 0) {
    const a = ipParse(cidr);
    const b = ipParse(addrStr);
    return !!(a && b && a.version === b.version && bytesEq(a.bytes, b.bytes));
  }
  const net = ipParse(cidr.slice(0, slash));
  const addr = ipParse(addrStr);
  if (!net || !addr || net.version !== addr.version) return false;
  const prefix = Number(cidr.slice(slash + 1));
  const maxBits = net.version === 4 ? 32 : 128;
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > maxBits) return false;
  if (net.version === 4) {
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    return ((net.v4 & mask) >>> 0) === ((addr.v4 & mask) >>> 0);
  }
  const fullBytes = prefix >>> 3;
  const remBits = prefix & 7;
  for (let i = 0; i < fullBytes; i++) {
    if (net.bytes[i] !== addr.bytes[i]) return false;
  }
  if (remBits > 0) {
    const mask = (0xff << (8 - remBits)) & 0xff;
    if ((net.bytes[fullBytes] & mask) !== (addr.bytes[fullBytes] & mask)) return false;
  }
  return true;
}

export function ipIsLoopback(addrStr: string): boolean {
  const ip = ipParse(addrStr);
  if (!ip) return false;
  if (ip.version === 4) return ip.bytes[0] === 127;
  for (let i = 0; i < 15; i++) if (ip.bytes[i] !== 0) return false;
  return ip.bytes[15] === 1;
}

export function ipIsPrivate(addrStr: string): boolean {
  const ip = ipParse(addrStr);
  if (!ip) return false;
  if (ip.version === 4) {
    const [a, b] = ip.bytes;
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || a === 127;
  }
  // fc00::/7 (ULA), fe80::/10 (link-local), ::1 (loopback)
  return (ip.bytes[0] & 0xfe) === 0xfc || (ip.bytes[0] === 0xfe && (ip.bytes[1] & 0xc0) === 0x80) || ipIsLoopback(addrStr);
}
