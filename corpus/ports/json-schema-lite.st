/// Port of tdegrunt/jsonschema (MIT License) — JSON Schema Draft-07 Core Validator.
/// Upstream: https://github.com/tdegrunt/jsonschema/blob/master/lib/validator.js
///
/// Structural JSON Schema validator compiled to WASM & LLVM Native:
/// - Validates `type` (string, number, integer, boolean, object, array, null)
/// - Validates `required`, `properties`, `additionalProperties`, `minimum`, `maximum`, `minLength`, `maxLength`, `minItems`, `maxItems`, `enum`, `items`
/// - Bounded recursion depth (`depth <= 16`) prevents deeply nested schema stack exhaustion.

fn type_of(val): str {
  if val == null { return "null" }
  if val == true || val == false { return "boolean" }
  enc = json.encode(val)
  if enc.starts("{") { return "object" }
  if enc.starts("[") { return "array" }
  if enc.starts("\"") { return "string" }
  return "number"
}

fn validate_node(val, schema: record, path: str, depth: int): list {
  if depth > 16 { return [path + ": max schema depth exceeded"] }
  errs = []
  vt = type_of(val)

  if schema.has("type") {
    want = str(schema.type)
    if want == "integer" {
      if vt != "number" || float(val) != float(int(val)) {
        return [...errs, path + ": expected integer, got " + vt]
      }
    } else if vt != want {
      return [...errs, path + ": expected " + want + ", got " + vt]
    }
  }

  if schema.has("enum") {
    found = false
    for ev in schema.enum {
      if val == ev {
        found = true
        break
      }
    }
    if !found { errs = [...errs, path + ": not in enum"] }
  }

  if vt == "number" {
    fv = float(val)
    if schema.has("minimum") && fv < float(schema.minimum) {
      errs = [...errs, path + ": below minimum"]
    }
    if schema.has("maximum") && fv > float(schema.maximum) {
      errs = [...errs, path + ": above maximum"]
    }
  }

  if vt == "string" {
    sv = str(val)
    if schema.has("minLength") && sv.len < int(schema.minLength) {
      errs = [...errs, path + ": shorter than minLength"]
    }
    if schema.has("maxLength") && sv.len > int(schema.maxLength) {
      errs = [...errs, path + ": longer than maxLength"]
    }
  }

  if vt == "array" {
    if schema.has("minItems") && val.len < int(schema.minItems) {
      errs = [...errs, path + ": fewer than minItems"]
    }
    if schema.has("maxItems") && val.len > int(schema.maxItems) {
      errs = [...errs, path + ": more than maxItems"]
    }
    if schema.has("items") {
      isch = schema.items
      for i in 0..val.len {
        sub = validate_node(val[i], isch, path + "[" + str(i) + "]", depth + 1)
        for e in sub { errs = [...errs, e] }
      }
    }
  }

  if vt == "object" {
    if schema.has("required") {
      for rk in schema.required {
        if !val.has(str(rk)) {
          errs = [...errs, path + "." + str(rk) + ": required"]
        }
      }
    }
    if schema.has("properties") {
      props = schema.properties
      pks = props.keys()
      for pk in pks {
        k = str(pk)
        if val.has(k) {
          sub = validate_node(val[k], props[k], path + "." + k, depth + 1)
          for e in sub { errs = [...errs, e] }
        }
      }
      if schema.has("additionalProperties") && schema.additionalProperties == false {
        vks = val.keys()
        for vk in vks {
          if !props.has(str(vk)) {
            errs = [...errs, path + "." + str(vk) + ": additional property not allowed"]
          }
        }
      }
    }
  }

  return errs
}

fn validate_doc(doc, schema: record): record {
  errs = validate_node(doc, schema, "$", 0)
  return { valid: errs.len == 0, errors: errs }
}

view validate(doc, schema: record): record = validate_doc(doc, schema)

state ready {
  on check(doc, schema: record) -> done(validate_doc(doc, schema))
}

final state done(result)
