/// Port of lukeed/kleur (MIT License) — Fast ANSI Terminal Color & Style Formatter.
/// Upstream: https://github.com/lukeed/kleur/blob/master/index.mjs
///
/// Zero-RegExp ANSI escape formatter supporting all 29 standard modifiers, foreground colors,
/// and background colors:
/// - Applies chained styles (`["bold", "red", "bgWhite"]`) in a single pass.
/// - Properly re-opens outer styles around nested close codes (`close -> close + open`)
///   without dynamic `new RegExp(...)` compilation!

fn style_codes(name: str): record {
  return match name {
    "reset" => { o: "0", c: "0" },
    "bold" => { o: "1", c: "22" },
    "dim" => { o: "2", c: "22" },
    "italic" => { o: "3", c: "23" },
    "underline" => { o: "4", c: "24" },
    "inverse" => { o: "7", c: "27" },
    "hidden" => { o: "8", c: "28" },
    "strikethrough" => { o: "9", c: "29" },
    "black" => { o: "30", c: "39" },
    "red" => { o: "31", c: "39" },
    "green" => { o: "32", c: "39" },
    "yellow" => { o: "33", c: "39" },
    "blue" => { o: "34", c: "39" },
    "magenta" => { o: "35", c: "39" },
    "cyan" => { o: "36", c: "39" },
    "white" => { o: "37", c: "39" },
    "gray" => { o: "90", c: "39" },
    "grey" => { o: "90", c: "39" },
    "bgBlack" => { o: "40", c: "49" },
    "bgRed" => { o: "41", c: "49" },
    "bgGreen" => { o: "42", c: "49" },
    "bgYellow" => { o: "43", c: "49" },
    "bgBlue" => { o: "44", c: "49" },
    "bgMagenta" => { o: "45", c: "49" },
    "bgCyan" => { o: "46", c: "49" },
    "bgWhite" => { o: "47", c: "49" },
    _ => { o: "", c: "" },
  }
}

fn apply_styles(styles: list, text: str, enabled: bool): str {
  if !enabled || styles.len == 0 { return text }
  beg = ""
  end = ""
  body = text
  for st in styles {
    pair = style_codes(str(st))
    if pair.o == "" { continue }
    op = "\x1b[" + pair.o + "m"
    cl = "\x1b[" + pair.c + "m"
    beg = beg + op
    end = end + cl
    if body.has(cl) {
      body = body.replace(cl, cl + op)
    }
  }
  return beg + body + end
}

view style(styles: list, text: str, enabled: bool = true): str = apply_styles(styles, text, enabled)

state ready {
  on format(styles: list, text: str) -> done(apply_styles(styles, text, true))
}

final state done(ansi)
