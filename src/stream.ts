import { createHash, type Hash } from "node:crypto";
import { closeSync, openSync, readSync, writeSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { decodeFrame, encodeFrame, parseWithGrammar, type CompiledGrammar, type FrameSpec } from "./codec.ts";
import { cryptoBlake3Hex } from "./s2-stdlib.ts";

export interface StreamStats {
  chunksRead: number;
  bytesRead: number;
  closed: boolean;
}

export class StreamHandle<T = unknown> {
  readonly kind = "stream" as const;
  private genFactory: () => Generator<T, void, void>;
  readonly stats: StreamStats;

  constructor(genFactory: () => Generator<T, void, void>, stats?: StreamStats) {
    this.genFactory = genFactory;
    this.stats = stats ?? { chunksRead: 0, bytesRead: 0, closed: false };
  }

  [Symbol.iterator](): Generator<T, void, void> {
    return this.genFactory();
  }

  map<U>(fn: (item: T) => U): StreamHandle<U> {
    const parent = this;
    return new StreamHandle<U>(function* () {
      for (const item of parent) yield fn(item);
    }, parent.stats);
  }

  filter(pred: (item: T) => boolean): StreamHandle<T> {
    const parent = this;
    return new StreamHandle<T>(function* () {
      for (const item of parent) {
        if (pred(item)) yield item;
      }
    }, parent.stats);
  }

  take(n: number): T[] {
    const out: T[] = [];
    if (n <= 0) return out;
    const it = this[Symbol.iterator]();
    try {
      while (out.length < n) {
        const next = it.next();
        if (next.done) break;
        out.push(next.value);
      }
    } finally {
      // Triggers `finally` inside upstream generator (closes OS fd immediately!)
      it.return?.();
    }
    return out;
  }

  drop(n: number): StreamHandle<T> {
    const parent = this;
    return new StreamHandle<T>(function* () {
      let skipped = 0;
      for (const item of parent) {
        if (skipped < n) {
          skipped++;
          continue;
        }
        yield item;
      }
    }, parent.stats);
  }

  collect(): T[] {
    const out: T[] = [];
    for (const item of this) out.push(item);
    return out;
  }

  count(): number {
    let n = 0;
    for (const _ of this) n++;
    return n;
  }

  last(n: number): T[] {
    const ring: T[] = [];
    for (const item of this) {
      ring.push(item);
      if (ring.length > n) ring.shift();
    }
    return ring;
  }
}

export class StreamTap {
  readonly kind = "stream_tap" as const;
  private algo: string;
  private hasher: Hash | null;
  private chunks: Uint8Array[] = [];
  private finalDigest: string | null = null;

  constructor(algo = "sha256") {
    this.algo = algo;
    this.hasher = algo === "blake3" ? null : createHash(algo);
  }

  private finalize(): string {
    if (this.finalDigest !== null) return this.finalDigest;
    if (this.algo === "blake3") {
      let total = 0;
      for (const c of this.chunks) total += c.length;
      const merged = new Uint8Array(total);
      let off = 0;
      for (const c of this.chunks) { merged.set(c, off); off += c.length; }
      this.finalDigest = cryptoBlake3Hex(merged);
      return this.finalDigest;
    }
    this.finalDigest = this.hasher!.digest("hex");
    return this.finalDigest;
  }

  attach(source: StreamHandle<unknown>): StreamHandle<Uint8Array> {
    const self = this;
    return new StreamHandle<Uint8Array>(function* () {
      for (const item of source) {
        const buf = toUint8(item);
        if (self.hasher) self.hasher.update(buf);
        else self.chunks.push(buf);
        yield buf;
      }
      self.finalize();
    }, source.stats);
  }

  digest(): string {
    return this.finalize();
  }
}

export function createFileReadStream(fullPath: string, chunkSize = 65536): StreamHandle<Uint8Array> {
  const stats: StreamStats = { chunksRead: 0, bytesRead: 0, closed: false };
  return new StreamHandle<Uint8Array>(function* () {
    const fd = openSync(fullPath, "r");
    const buf = Buffer.allocUnsafe(chunkSize);
    try {
      while (true) {
        const bytesRead = readSync(fd, buf, 0, chunkSize, null);
        if (bytesRead <= 0) break;
        stats.chunksRead++;
        stats.bytesRead += bytesRead;
        yield new Uint8Array(buf.subarray(0, bytesRead));
      }
    } finally {
      closeSync(fd);
      stats.closed = true;
    }
  }, stats);
}

export function writeStreamToFile(source: StreamHandle<unknown> | unknown, fullPath: string): { ok: true; bytes: number; path: string } {
  const fd = openSync(fullPath, "w");
  let total = 0;
  try {
    if (source instanceof StreamHandle) {
      for (const item of source) {
        const bytes = toUint8(item);
        writeSync(fd, bytes);
        total += bytes.byteLength;
      }
    } else if (Array.isArray(source)) {
      for (const item of source) {
        const bytes = toUint8(item);
        writeSync(fd, bytes);
        total += bytes.byteLength;
      }
    } else {
      const bytes = toUint8(source);
      writeSync(fd, bytes);
      total += bytes.byteLength;
    }
  } finally {
    closeSync(fd);
  }
  return { ok: true, bytes: total, path: fullPath };
}

export function streamLines(source: StreamHandle<unknown>): StreamHandle<string> {
  return new StreamHandle<string>(function* () {
    const decoder = new TextDecoder();
    let carry = "";
    for (const chunk of source) {
      const text = chunk instanceof Uint8Array ? decoder.decode(chunk, { stream: true }) : String(chunk ?? "");
      carry += text;
      let idx: number;
      while ((idx = carry.indexOf("\n")) !== -1) {
        let line = carry.slice(0, idx);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        carry = carry.slice(idx + 1);
        yield line;
      }
    }
    carry += decoder.decode();
    if (carry.length > 0) {
      yield carry.endsWith("\r") ? carry.slice(0, -1) : carry;
    }
  }, source.stats);
}

export function streamChunks(source: StreamHandle<unknown>, size: number): StreamHandle<Uint8Array> {
  const chunkSize = Math.max(1, Math.trunc(size));
  return new StreamHandle<Uint8Array>(function* () {
    let pending: number[] = [];
    for (const item of source) {
      const bytes = toUint8(item);
      for (const b of bytes) pending.push(b);
      while (pending.length >= chunkSize) {
        yield new Uint8Array(pending.splice(0, chunkSize));
      }
    }
    if (pending.length > 0) yield new Uint8Array(pending);
  }, source.stats);
}

export function streamGzip(source: StreamHandle<unknown>): StreamHandle<Uint8Array> {
  return new StreamHandle<Uint8Array>(function* () {
    const chunks: Uint8Array[] = [];
    for (const item of source) chunks.push(toUint8(item));
    const joined = Buffer.concat(chunks);
    yield new Uint8Array(gzipSync(joined));
  }, source.stats);
}

export function streamGunzip(source: StreamHandle<unknown>): StreamHandle<Uint8Array> {
  return new StreamHandle<Uint8Array>(function* () {
    const chunks: Uint8Array[] = [];
    for (const item of source) chunks.push(toUint8(item));
    const joined = Buffer.concat(chunks);
    yield new Uint8Array(gunzipSync(joined));
  }, source.stats);
}

export function streamDecodeFrames(
  source: StreamHandle<unknown>,
  spec: FrameSpec,
): StreamHandle<Record<string, unknown>> {
  return new StreamHandle<Record<string, unknown>>(function* () {
    let buf: Uint8Array = new Uint8Array(0);
    for (const chunk of source) {
      const incoming = toUint8(chunk);
      const merged = new Uint8Array(buf.length + incoming.length);
      merged.set(buf, 0);
      merged.set(incoming, buf.length);
      buf = merged;

      while (buf.length > 0) {
        const res = decodeFrame(spec, buf);
        if (res.status === "need_more") break;
        if (res.status === "err") throw new Error(res.error);
        buf = res.rest;
        yield res.value;
      }
    }
    if (buf.length > 0) {
      throw new Error(`Truncated trailing bytes (${buf.length}B) in stream.decode(${spec.name})`);
    }
  }, source.stats);
}

export function streamEncodeFrames(
  source: StreamHandle<unknown>,
  spec: FrameSpec,
): StreamHandle<Uint8Array> {
  return new StreamHandle<Uint8Array>(function* () {
    for (const item of source) {
      yield encodeFrame(spec, (item as Record<string, unknown>) ?? {});
    }
  }, source.stats);
}

export function streamParseGrammar(
  source: StreamHandle<unknown>,
  grammar: CompiledGrammar,
): StreamHandle<Record<string, string>> {
  return new StreamHandle<Record<string, string>>(function* () {
    for (const item of source) {
      const text = item instanceof Uint8Array ? new TextDecoder().decode(item) : String(item ?? "");
      const res = parseWithGrammar(grammar, text, true);
      if (res.ok) yield { ...res.fields, _matched: res.matched };
    }
  }, source.stats);
}

export function streamBatch<T>(source: StreamHandle<T>, size: number): StreamHandle<T[]> {
  const n = Math.max(1, Math.trunc(size));
  return new StreamHandle<T[]>(function* () {
    let cur: T[] = [];
    for (const item of source) {
      cur.push(item);
      if (cur.length >= n) {
        yield cur;
        cur = [];
      }
    }
    if (cur.length > 0) yield cur;
  }, source.stats);
}

export function streamNdjson(source: StreamHandle<unknown>): StreamHandle<unknown> {
  return new StreamHandle<unknown>(function* () {
    for (const item of source) {
      if (typeof item === "string") {
        const trimmed = item.trim();
        if (trimmed.length > 0) yield JSON.parse(trimmed);
      } else if (item instanceof Uint8Array) {
        const trimmed = new TextDecoder().decode(item).trim();
        if (trimmed.length > 0) yield JSON.parse(trimmed);
      } else {
        yield JSON.stringify(item) + "\n";
      }
    }
  }, source.stats);
}

export function toStream(val: unknown): StreamHandle<unknown> {
  if (val instanceof StreamHandle) return val;
  if (Array.isArray(val)) {
    return new StreamHandle(function* () {
      for (const item of val) yield item;
    });
  }
  if (typeof val === "string" || val instanceof Uint8Array) {
    return new StreamHandle(function* () {
      yield val;
    });
  }
  return new StreamHandle(function* () {
    if (val !== null && val !== undefined) yield val;
  });
}

function toUint8(v: unknown): Uint8Array {
  if (v instanceof Uint8Array) return v;
  if (typeof v === "string") return new TextEncoder().encode(v);
  if (v !== null && typeof v === "object" && "text" in v && typeof (v as { text: unknown }).text === "string") {
    return new TextEncoder().encode((v as { text: string }).text);
  }
  return new TextEncoder().encode(String(v ?? ""));
}
