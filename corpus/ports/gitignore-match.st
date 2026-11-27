/// Port of kaelzhang/node-ignore (MIT License) — Zero-RegExp .gitignore Rule Matcher.
/// Upstream: https://github.com/kaelzhang/node-ignore/blob/master/index.js
///
/// Compiles and evaluates `.gitignore` rules without dynamic RegExp compilation (immune to ReDoS):
/// - Supports `#` comments, `!` negation rules, trailing `/` directory-only rules, leading `/` root-anchored rules
/// - Supports `*`, `?`, and `**` multi-segment wildcards
/// - Evaluates rules in order (last matching rule wins, per gitignore(5)).

fn match_seg(pat: str, seg: str): bool {
  pi = 0
  si = 0
  pn = pat.len
  sn = seg.len
  star_p = -1
  star_s = -1
  for _k in 0..(pn + sn + 8) {
    if pi < pn && pat.slice(pi, pi + 1) == "*" {
      star_p = pi
      star_s = si
      pi += 1
    } else if pi < pn && si < sn && (pat.slice(pi, pi + 1) == "?" || pat.slice(pi, pi + 1) == seg.slice(si, si + 1)) {
      pi += 1
      si += 1
    } else if star_p >= 0 && si < sn {
      star_s += 1
      si = star_s
      pi = star_p + 1
    } else {
      break
    }
  }
  for _t in 0..pn {
    if pi >= pn || pat.slice(pi, pi + 1) != "*" { break }
    pi += 1
  }
  return pi == pn && si == sn
}

fn match_segs_at(psegs: list, ssegs: list, pi0: int, si0: int): bool {
  pn = psegs.len
  sn = ssegs.len
  pi = pi0
  si = si0
  star_p = -1
  star_s = -1
  for _k in 0..(pn + sn + 16) {
    if pi < pn && psegs[pi] == "**" {
      star_p = pi
      star_s = si
      pi += 1
    } else if pi < pn && si < sn && match_seg(str(psegs[pi]), str(ssegs[si])) {
      pi += 1
      si += 1
    } else if star_p >= 0 && si < sn {
      star_s += 1
      si = star_s
      pi = star_p + 1
    } else {
      break
    }
  }
  for _t in 0..pn {
    if pi >= pn || psegs[pi] != "**" { break }
    pi += 1
  }
  return pi == pn && si == sn
}

fn compile_rules(txt: str): list {
  lines = txt.replace("\r\n", "\n").split("\n")
  rules = []
  for raw in lines {
    line = raw.trim()
    if line != "" && !line.starts("#") {
      neg = false
      if line.starts("!") {
        neg = true
        line = line.slice(1)
      }
      dir_only = line.ends("/")
      if dir_only { line = line.slice(0, line.len - 1) }
      anchored = line.starts("/")
      if anchored { line = line.slice(1) }
      has_slash = anchored || line.has("/")
      if line != "" {
        rules = [...rules, { neg: neg, dir_only: dir_only, anchored: has_slash, segs: line.split("/") }]
      }
    }
  }
  return rules
}

fn eval_ignore(rules: list, raw_path: str): bool {
  is_dir = raw_path.ends("/")
  clean = raw_path
  if clean.starts("/") { clean = clean.slice(1) }
  if is_dir { clean = clean.slice(0, clean.len - 1) }
  if clean == "" { return false }
  ssegs = clean.split("/")
  ignored = false

  for r in rules {
    psegs = r.segs
    matched = false
    if r.anchored {
      if r.dir_only {
        // Match directory prefix or exact dir
        if is_dir && match_segs_at(psegs, ssegs, 0, 0) {
          matched = true
        } else if ssegs.len > psegs.len && match_segs_at(psegs, ssegs.slice(0, psegs.len), 0, 0) {
          matched = true
        }
      } else {
        matched = match_segs_at(psegs, ssegs, 0, 0)
        if !matched && ssegs.len > psegs.len && match_segs_at(psegs, ssegs.slice(0, psegs.len), 0, 0) { matched = true }
      }
    } else {
      // Unanchored basename rule (e.g. `*.log`, `node_modules/`)
      pat0 = str(psegs[0])
      if r.dir_only {
        end_i = is_dir ? ssegs.len : ssegs.len - 1
        for idx in 0..end_i {
          if match_seg(pat0, str(ssegs[idx])) {
            matched = true
            break
          }
        }
      } else {
        for idx in 0..ssegs.len {
          if match_seg(pat0, str(ssegs[idx])) {
            matched = true
            break
          }
        }
      }
    }
    if matched {
      ignored = !r.neg
    }
  }
  return ignored
}

view compile_gitignore(txt: str): list = compile_rules(txt)
view ignores(txt: str, path: str): bool = eval_ignore(compile_rules(txt), path)
view ignores_compiled(rules: list, path: str): bool = eval_ignore(rules, path)

state ready {
  on check(txt: str, path: str) -> done(eval_ignore(compile_rules(txt), path))
}

final state done(ignored)
