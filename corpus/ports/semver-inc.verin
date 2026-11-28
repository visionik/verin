/// Port of npm/node-semver inc() (ISC License) — Zero-RegExp SemVer 2.0 Version Bumper.
/// Upstream: https://github.com/npm/node-semver/blob/main/functions/inc.js
///
/// Bumps SemVer 2.0 versions cleanly without RegExp:
/// - Supports `major`, `minor`, `patch`, `premajor`, `preminor`, `prepatch`, `prerelease`
/// - Handles prerelease identifier increment (`1.2.3-alpha.0` -> `1.2.3-alpha.1`) & graduation (`1.2.3-alpha.1` patch -> `1.2.3`).

fn bump_semver(raw: str, release: str, preid: str): record {
  s = raw.trim()
  if s.starts("v") || s.starts("=") { s = s.slice(1) }
  plus = s.indexOf("+")
  if plus >= 0 { s = s.slice(0, plus) }
  dash = s.indexOf("-")
  pre = ""
  if dash >= 0 {
    pre = s.slice(dash + 1)
    s = s.slice(0, dash)
  }
  parts = s.split(".")
  if parts.len != 3 || !parts[0].matches("^[0-9]+$") || !parts[1].matches("^[0-9]+$") || !parts[2].matches("^[0-9]+$") {
    return { ok: false, version: "" }
  }
  maj = int(parts[0])
  min = int(parts[1])
  pat = int(parts[2])
  pid = preid == "" ? "0" : preid

  if release == "major" {
    if min != 0 || pat != 0 || pre == "" { maj += 1 }
    return { ok: true, version: str(maj) + ".0.0" }
  }
  if release == "minor" {
    if pat != 0 || pre == "" { min += 1 }
    return { ok: true, version: str(maj) + "." + str(min) + ".0" }
  }
  if release == "patch" {
    if pre == "" { pat += 1 }
    return { ok: true, version: str(maj) + "." + str(min) + "." + str(pat) }
  }
  if release == "premajor" {
    suf = preid == "" ? "0" : preid + ".0"
    return { ok: true, version: str(maj + 1) + ".0.0-" + suf }
  }
  if release == "preminor" {
    suf = preid == "" ? "0" : preid + ".0"
    return { ok: true, version: str(maj) + "." + str(min + 1) + ".0-" + suf }
  }
  if release == "prepatch" {
    suf = preid == "" ? "0" : preid + ".0"
    return { ok: true, version: str(maj) + "." + str(min) + "." + str(pat + 1) + "-" + suf }
  }
  if release == "prerelease" {
    if pre == "" {
      suf = preid == "" ? "0" : preid + ".0"
      return { ok: true, version: str(maj) + "." + str(min) + "." + str(pat + 1) + "-" + suf }
    }
    pparts = pre.split(".")
    last = str(pparts[pparts.len - 1])
    if preid != "" && str(pparts[0]) != preid {
      return { ok: true, version: str(maj) + "." + str(min) + "." + str(pat) + "-" + preid + ".0" }
    }
    if last.matches("^[0-9]+$") {
      nxt_p = [...pparts.slice(0, pparts.len - 1), str(int(last) + 1)]
      return { ok: true, version: str(maj) + "." + str(min) + "." + str(pat) + "-" + nxt_p.join(".") }
    }
    return { ok: true, version: str(maj) + "." + str(min) + "." + str(pat) + "-" + pre + ".0" }
  }
  return { ok: false, version: "" }
}

view inc(ver: str, release: str, preid: str = ""): record = bump_semver(ver, release, preid)

state ready {
  on bump(ver: str, release: str, preid: str) -> done(bump_semver(ver, release, preid))
}

final state done(result)
