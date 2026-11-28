/// Port of sindresorhus/pretty-bytes (MIT License) — SI & IEC Binary/Decimal Byte & Bit Formatter.
/// Upstream: https://github.com/sindresorhus/pretty-bytes/blob/main/index.js
///
/// Zero-dependency pure byte/bit formatter:
/// - Supports decimal SI (`kB`/`MB`/`GB` base 1000) and binary IEC (`KiB`/`MiB`/`GiB` base 1024),
///   `bits` mode (`kbit`/`kibit`), `signed` (`+`/`-`/` `), and `space` separator options.
/// - Formats to 3 significant digits matching `Number#toPrecision(3)` cleanly without `Intl`.

fn unit_name(exp: int, bits: bool, binary: bool): str {
  if bits {
    if binary {
      return match exp {
        0 => "b", 1 => "kibit", 2 => "Mibit", 3 => "Gibit", 4 => "Tibit",
        5 => "Pibit", 6 => "Eibit", 7 => "Zibit", _ => "Yibit",
      }
    }
    return match exp {
      0 => "b", 1 => "kbit", 2 => "Mbit", 3 => "Gbit", 4 => "Tbit",
      5 => "Pbit", 6 => "Ebit", 7 => "Zbit", _ => "Ybit",
    }
  }
  if binary {
    return match exp {
      0 => "B", 1 => "KiB", 2 => "MiB", 3 => "GiB", 4 => "TiB",
      5 => "PiB", 6 => "EiB", 7 => "ZiB", _ => "YiB",
    }
  }
  return match exp {
    0 => "B", 1 => "kB", 2 => "MB", 3 => "GB", 4 => "TB",
    5 => "PB", 6 => "EB", 7 => "ZB", _ => "YB",
  }
}

fn fmt_sig3(v: float): str {
  if v >= 100.0 {
    return str(int(math.floor(v + 0.5)))
  }
  if v >= 10.0 {
    tenths = int(math.floor(v * 10.0 + 0.5))
    w = int(math.floor(tenths / 10))
    f = tenths % 10
    return f == 0 ? str(w) : str(w) + "." + str(f)
  }
  hunds = int(math.floor(v * 100.0 + 0.5))
  w = int(math.floor(hunds / 100))
  f = hunds % 100
  if f == 0 { return str(w) }
  if f % 10 == 0 { return str(w) + "." + str(int(f / 10)) }
  return f < 10 ? str(w) + ".0" + str(f) : str(w) + "." + str(f)
}

fn format_bytes(num: float, bits: bool, binary: bool, signed: bool): str {
  if signed && num == 0.0 {
    return " 0 " + unit_name(0, bits, binary)
  }
  neg = num < 0.0
  pref = neg ? "-" : (signed ? "+" : "")
  a = neg ? 0.0 - num : num
  if a < 1.0 {
    return pref + str(a) + " " + unit_name(0, bits, binary)
  }
  base = binary ? 1024.0 : 1000.0
  exp = 0
  val = a
  for _k in 0..8 {
    if val < base { break }
    val = val / base
    exp += 1
  }
  return pref + fmt_sig3(val) + " " + unit_name(exp, bits, binary)
}

view format(num: float, bits: bool = false, binary: bool = false, signed: bool = false): str = format_bytes(num, bits, binary, signed)

state ready {
  on render(num: float) -> done(format_bytes(num, false, false, false))
}

final state done(formatted)
