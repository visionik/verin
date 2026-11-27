/// Port of kaelzhang/node-ignore (MIT License) — Zero-RegExp .gitignore Rule Matcher (v0.6 S2).
/// Upstream: https://github.com/kaelzhang/node-ignore/blob/master/index.js
///
/// Uses StateScript's native linear-time O(N*M) `glob.match` automaton + `path.base`:
/// - Supports `#` comments, `!` negation rules, trailing `/` directory-only rules, leading `/` root-anchored rules
/// - Supports `*`, `?`, and `**` multi-segment wildcards
/// - Evaluates rules in order (last matching rule wins, per gitignore(5)).

struct IgnoreRule {
  neg: bool,
  dir_only: bool,
  anchored: bool,
  pat: str,
  sub_pat: str,
  any_sub: str,
}

fn compile_rules(txt: str): list {
  rules = []
  for raw in txt.replace("\r\n", "\n").lines() {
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
        rules.push(IgnoreRule {
          neg: neg,
          dir_only: dir_only,
          anchored: has_slash,
          pat: line,
          sub_pat: line + "/**",
          any_sub: "**/" + line + "/**",
        })
      }
    }
  }
  return rules
}

fn eval_ignore(rules: list, raw_path: str): bool {
  is_dir = raw_path.ends("/")
  clean = raw_path.starts("/") ? raw_path.slice(1) : raw_path
  if is_dir { clean = clean.slice(0, clean.len - 1) }
  if clean == "" { return false }
  base = path.base(clean)
  ignored = false

  for r in rules {
    matched = false
    if r.anchored {
      if r.dir_only {
        matched = (is_dir && glob.match(r.pat, clean)) || glob.match(r.sub_pat, clean)
      } else {
        matched = glob.match(r.pat, clean) || glob.match(r.sub_pat, clean)
      }
    } else if r.dir_only {
      matched = glob.match(r.sub_pat, clean) || (is_dir && glob.match(r.pat, base)) || glob.match(r.any_sub, clean)
    } else {
      matched = glob.match(r.pat, base) || glob.match(r.sub_pat, clean)
    }
    if matched { ignored = !r.neg }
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
