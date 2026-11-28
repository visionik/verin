/// Port of avoidwork/filesize.js (BSD-3-Clause License) — Human-Readable IEC/SI File Size Formatter.
/// Upstream: https://github.com/avoidwork/filesize.js/blob/master/src/filesize.js
///
/// Formats byte counts into IEC (`KiB`/`MiB`/`GiB`, base 1024) or SI (`KB`/`MB`/`GB`, base 1000) strings:
/// - Supports configurable `standard` (`"jedec"` | `"iec"` | `"si"`), `round` decimal places, and negative byte counts
/// - Zero RegExp, pure numeric formatting.

fn unit_label(standard: str, exp: int): str {
  if exp == 0 { return "B" }
  if standard == "iec" {
    return match exp {
      1 => "KiB"
      2 => "MiB"
      3 => "GiB"
      4 => "TiB"
      5 => "PiB"
      _ => "EiB"
    }
  }
  if standard == "si" {
    return match exp {
      1 => "kB"
      2 => "MB"
      3 => "GB"
      4 => "TB"
      5 => "PB"
      _ => "EB"
    }
  }
  return match exp {
    1 => "KB"
    2 => "MB"
    3 => "GB"
    4 => "TB"
    5 => "PB"
    _ => "EB"
  }
}

fn format_size(num: float, standard: str, decimals: int): str {
  neg = num < 0.0
  v = neg ? -num : num
  base = standard == "si" ? 1000.0 : 1024.0
  exp = 0
  for _k in 0..6 {
    if v < base || exp >= 6 { break }
    v = v / base
    exp += 1
  }
  pref = neg ? "-" : ""
  unit = unit_label(standard, exp)
  if exp == 0 {
    return pref + str(int(math.round(v))) + " " + unit
  }
  dec = decimals < 0 ? 0 : (decimals > 4 ? 4 : decimals)
  if dec == 0 {
    return pref + str(int(math.round(v))) + " " + unit
  }
  scale = math.pow(10.0, float(dec))
  scaled = int(math.round(v * scale))
  whole = int(math.floor(float(scaled) / scale))
  frac = scaled - int(float(whole) * scale)
  // Trim trailing zeros in fractional part (matches filesize.js default)
  if frac == 0 {
    return pref + str(whole) + " " + unit
  }
  fstr = str(frac)
  for _p in 0..4 {
    if fstr.len >= dec { break }
    fstr = "0" + fstr
  }
  for _t in 0..4 {
    if !fstr.ends("0") { break }
    fstr = fstr.slice(0, fstr.len - 1)
  }
  return pref + str(whole) + "." + fstr + " " + unit
}

view format(bytes: float, standard: str = "jedec", decimals: int = 2): str = format_size(bytes, standard, decimals)

state ready {
  on render(bytes: float, standard: str, decimals: int) -> done(format_size(bytes, standard, decimals))
}

final state done(formatted)
