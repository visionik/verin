/// ITU-R M.1677 International Morse Code Encoder & Decoder (MIT License).
///
/// Pure compiled lookup-table Morse codec:
/// - `encode(text)`: converts A-Z, 0-9 into `.`/`-` separated by spaces and `/` word boundaries
/// - `decode(morse)`: decodes Morse symbols back to uppercase ASCII cleanly.

fn char_to_morse(ch: str): str {
  return match ch {
    "A" => ".-"
    "B" => "-..."
    "C" => "-.-."
    "D" => "-.."
    "E" => "."
    "F" => "..-."
    "G" => "--."
    "H" => "...."
    "I" => ".."
    "J" => ".---"
    "K" => "-.-"
    "L" => ".-.."
    "M" => "--"
    "N" => "-."
    "O" => "---"
    "P" => ".--."
    "Q" => "--.-"
    "R" => ".-."
    "S" => "..."
    "T" => "-"
    "U" => "..-"
    "V" => "...-"
    "W" => ".--"
    "X" => "-..-"
    "Y" => "-.--"
    "Z" => "--.."
    "0" => "-----"
    "1" => ".----"
    "2" => "..---"
    "3" => "...--"
    "4" => "....-"
    "5" => "....."
    "6" => "-...."
    "7" => "--..."
    "8" => "---.."
    "9" => "----."
    _   => ""
  }
}

fn morse_to_char(sym: str): str {
  return match sym {
    ".-"    => "A"
    "-..."  => "B"
    "-.-."  => "C"
    "-.."   => "D"
    "."     => "E"
    "..-."  => "F"
    "--."   => "G"
    "...."  => "H"
    ".."    => "I"
    ".---"  => "J"
    "-.-"   => "K"
    ".-.."  => "L"
    "--"    => "M"
    "-."    => "N"
    "---"   => "O"
    ".--."  => "P"
    "--.-"  => "Q"
    ".-."   => "R"
    "..."   => "S"
    "-"     => "T"
    "..-"   => "U"
    "...-"  => "V"
    ".--"   => "W"
    "-..-"  => "X"
    "-.--"  => "Y"
    "--.."  => "Z"
    "-----" => "0"
    ".----" => "1"
    "..---" => "2"
    "...--" => "3"
    "....-" => "4"
    "....." => "5"
    "-...." => "6"
    "--..." => "7"
    "---.." => "8"
    "----." => "9"
    _       => ""
  }
}

fn encode_morse(text: str): str {
  s = text.trim().upper()
  parts = []
  for i in 0..s.len {
    ch = s.slice(i, i + 1)
    if ch == " " {
      if parts.len > 0 && parts[parts.len - 1] != "/" {
        parts = [...parts, "/"]
      }
    } else {
      m = char_to_morse(ch)
      if m != "" { parts = [...parts, m] }
    }
  }
  return parts.join(" ")
}

fn decode_morse(code: str): str {
  toks = code.trim().split(" ")
  out = ""
  for t in toks {
    ts = str(t)
    if ts == "/" {
      out = out + " "
    } else if ts != "" {
      out = out + morse_to_char(ts)
    }
  }
  return out
}

view encode(text: str): str = encode_morse(text)
view decode(code: str): str = decode_morse(code)

state ready {
  on transmit(text: str) -> done(encode_morse(text))
}

final state done(morse)
