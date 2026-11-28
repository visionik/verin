// Minimal browser Buffer polyfill (Uint8Array-backed) for zero-dep StateScript compiler in browser.
if (typeof globalThis.Buffer === "undefined") {
  const te = new TextEncoder();
  const td = new TextDecoder();

  class BrowserBuffer extends Uint8Array {
    static isBuffer(v) {
      return v instanceof BrowserBuffer || v instanceof Uint8Array;
    }
    static alloc(size, fill = 0) {
      const b = new BrowserBuffer(size);
      if (fill !== 0) b.fill(typeof fill === "string" ? fill.charCodeAt(0) : fill);
      return b;
    }
    static allocUnsafe(size) {
      return new BrowserBuffer(size);
    }
    static byteLength(str, enc = "utf8") {
      if (typeof str !== "string") return str.byteLength ?? str.length ?? 0;
      if (enc === "hex") return str.length >> 1;
      if (enc === "base64" || enc === "base64url") return BrowserBuffer.from(str, enc).length;
      return te.encode(str).length;
    }
    static concat(list, totalLength) {
      const len = totalLength ?? list.reduce((a, b) => a + b.length, 0);
      const out = new BrowserBuffer(len);
      let off = 0;
      for (const item of list) {
        out.set(item, off);
        off += item.length;
      }
      return out;
    }
    static from(input, encodingOrOffset, length) {
      if (typeof input === "string") {
        const enc = (encodingOrOffset || "utf8").toLowerCase();
        if (enc === "hex") {
          const n = input.length >> 1;
          const out = new BrowserBuffer(n);
          for (let i = 0; i < n; i++) out[i] = parseInt(input.slice(i * 2, i * 2 + 2), 16);
          return out;
        }
        if (enc === "base64" || enc === "base64url") {
          let s = input.replace(/-/g, "+").replace(/_/g, "/");
          while (s.length % 4) s += "=";
          const bin = atob(s);
          const out = new BrowserBuffer(bin.length);
          for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
          return out;
        }
        if (enc === "latin1" || enc === "binary") {
          const out = new BrowserBuffer(input.length);
          for (let i = 0; i < input.length; i++) out[i] = input.charCodeAt(i) & 0xff;
          return out;
        }
        const bytes = te.encode(input);
        const out = new BrowserBuffer(bytes.length);
        out.set(bytes);
        return out;
      }
      if (input instanceof ArrayBuffer) {
        return new BrowserBuffer(input, encodingOrOffset ?? 0, length);
      }
      if (ArrayBuffer.isView(input)) {
        const out = new BrowserBuffer(input.byteLength);
        out.set(new Uint8Array(input.buffer, input.byteOffset, input.byteLength));
        return out;
      }
      if (Array.isArray(input)) {
        const out = new BrowserBuffer(input.length);
        for (let i = 0; i < input.length; i++) out[i] = input[i] & 0xff;
        return out;
      }
      return new BrowserBuffer(0);
    }
    toString(encoding = "utf8", start = 0, end = this.length) {
      const enc = encoding.toLowerCase();
      const slice = this.subarray(start, end);
      if (enc === "hex") {
        let out = "";
        for (let i = 0; i < slice.length; i++) out += slice[i].toString(16).padStart(2, "0");
        return out;
      }
      if (enc === "base64" || enc === "base64url") {
        let bin = "";
        for (let i = 0; i < slice.length; i++) bin += String.fromCharCode(slice[i]);
        let b64 = btoa(bin);
        if (enc === "base64url") b64 = b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
        return b64;
      }
      if (enc === "latin1" || enc === "binary") {
        let out = "";
        for (let i = 0; i < slice.length; i++) out += String.fromCharCode(slice[i]);
        return out;
      }
      return td.decode(slice);
    }
    write(str, offset = 0, length = this.length - offset) {
      const enc = te.encode(str);
      const n = Math.min(enc.length, length);
      this.set(enc.subarray(0, n), offset);
      return n;
    }
    equals(other) {
      if (!other || this.length !== other.length) return false;
      for (let i = 0; i < this.length; i++) if (this[i] !== other[i]) return false;
      return true;
    }
    compare(other) {
      const n = Math.min(this.length, other.length);
      for (let i = 0; i < n; i++) {
        if (this[i] !== other[i]) return this[i] < other[i] ? -1 : 1;
      }
      return this.length === other.length ? 0 : this.length < other.length ? -1 : 1;
    }
    copy(target, targetStart = 0, sourceStart = 0, sourceEnd = this.length) {
      const slice = this.subarray(sourceStart, sourceEnd);
      target.set(slice, targetStart);
      return slice.length;
    }
  }

  globalThis.Buffer = BrowserBuffer;
}
