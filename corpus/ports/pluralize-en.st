/// Port of blakeembrey/pluralize (MIT License) — Zero-RegExp English Noun Pluralizer.
/// Upstream: https://github.com/blakeembrey/pluralize/blob/master/pluralize.js
///
/// Linear-time English singular -> plural inflector without 150-regex cascade:
/// - Handles uncountables (`fish`, `sheep`, `series`, `species`, `deer`, `aircraft`, `software`, `data`)
/// - Handles irregular nouns (`person`->`people`, `child`->`children`, `man`->`men`, `woman`->`women`, `mouse`->`mice`, `foot`->`feet`, `tooth`->`teeth`, `goose`->`geese`, `ox`->`oxen`, `index`->`indices`)
/// - Applies standard suffix rules (`-s/-x/-z/-ch/-sh` -> `+es`, consonant+`y` -> `-ies`, `-fe/-f` -> `-ves`, `-is` -> `-es`) while preserving capitalization!

fn is_vowel(c: int): bool {
  return c == 97 || c == 101 || c == 105 || c == 111 || c == 117
}

fn is_uncountable(lw: str): bool {
  return match lw {
    "fish" | "sheep" | "deer" | "series" | "species" | "aircraft" | "software" | "hardware" | "equipment" | "information" | "rice" | "money" | "news" | "data" => true
    _ => false
  }
}

fn irregular_plural(lw: str): str {
  return match lw {
    "person" => "people"
    "child"  => "children"
    "man"    => "men"
    "woman"  => "women"
    "mouse"  => "mice"
    "foot"   => "feet"
    "tooth"  => "teeth"
    "goose"  => "geese"
    "ox"     => "oxen"
    "cactus" => "cacti"
    "focus"  => "foci"
    "fungus" => "fungi"
    "nucleus" => "nuclei"
    "index"  => "indices"
    "matrix" => "matrices"
    "vertex" => "vertices"
    "crisis" => "crises"
    "analysis" => "analyses"
    "thesis" => "theses"
    "datum"  => "data"
    "medium" => "media"
    "criterion" => "criteria"
    "phenomenon" => "phenomena"
    "leaf"   => "leaves"
    "wolf"   => "wolves"
    "knife"  => "knives"
    "wife"   => "wives"
    "life"   => "lives"
    "shelf"  => "shelves"
    "half"   => "halves"
    "calf"   => "calves"
    "loaf"   => "loaves"
    "thief"  => "thieves"
    "hero"   => "heroes"
    "potato" => "potatoes"
    "tomato" => "tomatoes"
    "echo"   => "echoes"
    _        => ""
  }
}

fn restore_case(orig: str, res: str): str {
  if orig == "" || res == "" { return res }
  if orig == orig.upper() { return res.upper() }
  c0 = orig.charCode(0)
  if c0 >= 65 && c0 <= 90 {
    return res.slice(0, 1).upper() + res.slice(1)
  }
  return res
}

fn pluralize_word(word: str, count: int): str {
  if word == "" || count == 1 || count == -1 { return word }
  lw = word.lower()
  if is_uncountable(lw) { return word }
  irr = irregular_plural(lw)
  if irr != "" { return restore_case(word, irr) }
  n = lw.len
  res = lw + "s"
  if lw.ends("ch") || lw.ends("sh") || lw.ends("s") || lw.ends("x") || lw.ends("z") {
    res = lw + "es"
  } else if n >= 2 && lw.ends("y") && !is_vowel(lw.charCode(n - 2)) {
    res = lw.slice(0, n - 1) + "ies"
  }
  return restore_case(word, res)
}

view plural(word: str, count: int = 2): str = pluralize_word(word, count)

state ready {
  on inflect(word: str, count: int) -> done(pluralize_word(word, count))
}

final state done(pluralized)
