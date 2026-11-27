/// Port of jshttp/mime-types (MIT License) — HTTP MIME Type, Extension & Charset Resolver.
/// Upstream: https://github.com/jshttp/mime-types/blob/master/index.js
///
/// Zero-dependency HTTP MIME type lookup, default charset inference & Content-Type builder:
/// - `lookup(path_or_ext)`: extracts final extension (handling paths & dotfiles) and returns canonical MIME type
/// - `charset(mime)`: returns `"UTF-8"` for text/*, application/json, application/javascript, +xml/+json
/// - `content_type(path_or_mime)`: combines MIME type + `; charset=utf-8` automatically.

fn extract_ext(raw: str): str {
  s = raw.trim().lower()
  if s == "" { return "" }
  // Find last '/' or '\'
  slash = -1
  for i in 0..s.len {
    c = s.charCode(i)
    if c == 47 || c == 92 { slash = i }
  }
  base = slash >= 0 ? s.slice(slash + 1) : s
  dot = -1
  for i in 0..base.len {
    if base.charCode(i) == 46 { dot = i }
  }
  if dot < 0 { return base }
  return base.slice(dot + 1)
}

fn lookup_mime(path: str): str {
  ext = extract_ext(path)
  return match ext {
    "html" | "htm" => "text/html"
    "css"          => "text/css"
    "js" | "mjs" | "cjs" => "application/javascript"
    "ts" | "mts"   => "text/typescript"
    "json" | "map" => "application/json"
    "xml"          => "application/xml"
    "txt" | "log"  => "text/plain"
    "md"           => "text/markdown"
    "csv"          => "text/csv"
    "yaml" | "yml" => "text/yaml"
    "toml"         => "application/toml"
    "wasm"         => "application/wasm"
    "pdf"          => "application/pdf"
    "zip"          => "application/zip"
    "gz"           => "application/gzip"
    "tar"          => "application/x-tar"
    "png"          => "image/png"
    "jpg" | "jpeg" => "image/jpeg"
    "gif"          => "image/gif"
    "webp"         => "image/webp"
    "svg"          => "image/svg+xml"
    "ico"          => "image/x-icon"
    "avif"         => "image/avif"
    "mp3"          => "audio/mpeg"
    "wav"          => "audio/wav"
    "ogg"          => "audio/ogg"
    "mp4"          => "video/mp4"
    "webm"         => "video/webm"
    "woff"         => "font/woff"
    "woff2"        => "font/woff2"
    "ttf"          => "font/ttf"
    "otf"          => "font/otf"
    "bin" | "exe"  => "application/octet-stream"
    _              => ""
  }
}

fn default_charset(mime: str): str {
  m = mime.trim().lower()
  semi = m.indexOf(";")
  if semi >= 0 { m = m.slice(0, semi).trim() }
  if m.starts("text/") || m == "application/json" || m == "application/javascript" || m == "application/xml" || m.ends("+json") || m.ends("+xml") {
    return "UTF-8"
  }
  return ""
}

fn build_content_type(input_str: str): str {
  is_path = input_str.starts("/") || input_str.has(".") || !input_str.has("/")
  mime = is_path ? lookup_mime(input_str) : input_str
  if mime == "" { return "" }
  if mime.has("charset") { return mime }
  cs = default_charset(mime)
  return cs != "" ? mime + "; charset=" + cs.lower() : mime
}

view lookup(path: str): str = lookup_mime(path)
view charset(mime: str): str = default_charset(mime)
view content_type(input_str: str): str = build_content_type(input_str)

state ready {
  on resolve(path: str) -> done({ mime: lookup_mime(path), content_type: build_content_type(path) })
}

final state done(info)
