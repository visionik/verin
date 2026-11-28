/// Port of `type-is` (MIT License — jshttp/type-is, Express Content-Type matcher).
/// Matches HTTP `Content-Type` headers against MIME types, wildcards (`text/*`, `*/*`),
/// structured syntax suffixes (`+json`, `+xml`), and shorthand extensions (`json`, `html`, `urlencoded`, `multipart`).

fn normalize_shorthand(t: str): str {
  if t == "urlencoded" { return "application/x-www-form-urlencoded" }
  if t == "multipart" { return "multipart/*" }
  if t.starts("+") { return "*/*" + t }
  if t.indexOf("/") >= 0 { return t.lower() }
  return match t.lower() {
    "json" => "application/json",
    "html" => "text/html",
    "htm" => "text/html",
    "txt" => "text/plain",
    "text" => "text/plain",
    "xml" => "application/xml",
    "js" => "application/javascript",
    "css" => "text/css",
    "png" => "image/png",
    "jpg" => "image/jpeg",
    "jpeg" => "image/jpeg",
    "gif" => "image/gif",
    "webp" => "image/webp",
    "svg" => "image/svg+xml",
    "pdf" => "application/pdf",
    "bin" => "application/octet-stream",
    _ => "",
  }
}

fn strip_params(ct: str): str {
  semi = ct.indexOf(";")
  base = semi >= 0 ? ct.slice(0, semi) : ct
  clean = base.trim().lower()
  sl = clean.indexOf("/")
  if sl <= 0 || sl >= clean.len - 1 { return "" }
  if clean.indexOf("/", sl + 1) >= 0 { return "" }
  return clean
}

fn mime_match(expected: str, actual: str): bool {
  if expected == "" || actual == "" { return false }
  es = expected.indexOf("/")
  as_ = actual.indexOf("/")
  if es <= 0 || as_ <= 0 { return false }
  et = expected.slice(0, es)
  est = expected.slice(es + 1)
  at = actual.slice(0, as_)
  ast = actual.slice(as_ + 1)
  if et != "*" && et != at { return false }
  if est.starts("*+") {
    suf = est.slice(1)
    return ast.ends(suf)
  }
  if est != "*" && est != ast { return false }
  return true
}

fn type_is(content_type: str, candidates: list): any {
  val = strip_params(content_type)
  if val == "" { return false }
  if candidates.len == 0 { return val }
  for cand in candidates {
    norm = normalize_shorthand(cand)
    if mime_match(norm, val) {
      if cand.starts("+") || cand.indexOf("*") >= 0 {
        return val
      }
      return cand
    }
  }
  return false
}

view is_type(content_type: str, candidates: list): any = type_is(content_type, candidates)
view match_mime(expected: str, actual: str): bool = mime_match(expected, actual)

state ready {
  on check(content_type: str, candidates: list) -> done(type_is(content_type, candidates))
}

final state done(matched)
