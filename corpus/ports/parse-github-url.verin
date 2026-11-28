/// Port of jonschlinkert/parse-github-url (MIT License) — GitHub Repository URL Parser.
/// Upstream: https://github.com/jonschlinkert/parse-github-url/blob/master/index.js
///
/// OG Bugs/Issues Fixed in StateScript:
/// 1. Eliminates OG's unbounded global `cache` memory leak & deprecated `url.parse` dep.
/// 2. Zero-RegExp parser handling HTTPS (`https://github.com/org/repo/blob/main/a.ts`),
///    SSH (`git@github.com:org/repo.git#dev`), shorthand (`org/repo#v1`), and rejecting gists.

fn parse_gh(raw: str): record {
  s = raw.trim()
  if s == "" || s.has("git@gist") || s.has("//gist") {
    return { ok: false, host: "", owner: "", name: "", repo: "", branch: "", filepath: "" }
  }
  hash_branch = ""
  hidx = s.indexOf("#")
  if hidx >= 0 {
    hash_branch = s.slice(hidx + 1, s.len)
    s = s.slice(0, hidx)
  }
  qidx = s.indexOf("?")
  if qidx >= 0 { s = s.slice(0, qidx) }

  host = "github.com"
  path = s
  if s.starts("git@") {
    rest = s.slice(4, s.len)
    colon = rest.indexOf(":")
    if colon > 0 {
      host = rest.slice(0, colon)
      path = rest.slice(colon + 1, rest.len)
    }
  } else {
    proto = s.indexOf("://")
    if proto >= 0 {
      rest = s.slice(proto + 3, s.len)
      slash = rest.indexOf("/")
      if slash > 0 {
        host = rest.slice(0, slash)
        path = rest.slice(slash + 1, rest.len)
      } else {
        host = rest
        path = ""
      }
    }
  }
  if path.starts("/") { path = path.slice(1, path.len) }
  if path.starts("repos/") { path = path.slice(6, path.len) }
  segs = []
  for p in path.split("/") {
    if p != "" { segs = [...segs, p] }
  }
  if segs.len < 2 {
    return { ok: false, host: host, owner: "", name: "", repo: "", branch: "", filepath: "" }
  }
  own = str(segs[0])
  rname = str(segs[1])
  if rname.ends(".git") { rname = rname.slice(0, rname.len - 4) }
  repo = own + "/" + rname
  branch = hash_branch != "" ? hash_branch : "master"
  filepath = ""
  if segs.len >= 4 && (segs[2] == "blob" || segs[2] == "tree") {
    branch = str(segs[3])
    if segs.len > 4 {
      fp = []
      for i in 4..segs.len { fp = [...fp, segs[i]] }
      filepath = fp.join("/")
    }
  } else if segs.len >= 3 {
    branch = str(segs[2])
    if segs.len > 3 {
      fp = []
      for i in 3..segs.len { fp = [...fp, segs[i]] }
      filepath = fp.join("/")
    }
  }
  return { ok: true, host: host, owner: own, name: rname, repo: repo, branch: branch, filepath: filepath }
}

view parse(url: str): record = parse_gh(url)

state ready {
  on decode(url: str) -> done(parse_gh(url))
}

final state done(info)
