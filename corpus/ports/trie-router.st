/// Port of Yomguithereal/mnemonist Trie (MIT License) — Prefix Trie & Autocomplete Statechart.
/// Upstream: https://github.com/Yomguithereal/mnemonist/blob/master/trie.js
///
/// Durable flat-table prefix trie statechart:
/// - Stores transitions in flat `edges["nodeId:ch"] = nextId` + `terms["nodeId"] = word`
/// - O(L) `add(word)` and `has(word)` with O(1) durable CoW record updates (zero deep-object clone!)
/// - `find(prefix)` collects all matching words via bounded DFS from the prefix node
/// - Formal invariants: `word_count >= 0`, `next_id >= 1`.

var edges = {}
var children = {}
var terms = {}
var word_count = 0
var next_id = 1

invariant word_count >= 0
invariant next_id >= 1

fn has_word(ed: record, tm: record, word: str): bool {
  cur = 0
  for i in 0..word.len {
    ek = str(cur) + ":" + word.slice(i, i + 1)
    if !ed.has(ek) { return false }
    cur = int(ed[ek])
  }
  return tm.has(str(cur))
}

fn find_prefix(ed: record, ch: record, tm: record, prefix: str, limit: int): list {
  cur = 0
  for i in 0..prefix.len {
    ek = str(cur) + ":" + prefix.slice(i, i + 1)
    if !ed.has(ek) { return [] }
    cur = int(ed[ek])
  }
  out = []
  stack = [cur]
  for _step in 0..512 {
    if stack.len == 0 || out.len >= limit { break }
    nid = int(stack[stack.len - 1])
    stack = stack.slice(0, stack.len - 1)
    nk = str(nid)
    if tm.has(nk) {
      out = [...out, tm[nk]]
    }
    if ch.has(nk) {
      clist = ch[nk]
      for c in clist {
        ek = nk + ":" + str(c)
        if ed.has(ek) {
          stack = [...stack, int(ed[ek])]
        }
      }
    }
  }
  return out
}

state ready {
  on add(word: str) {
    if word != "" {
      cur = 0
      for i in 0..word.len {
        c = word.slice(i, i + 1)
        nk = str(cur)
        ek = nk + ":" + c
        if edges.has(ek) {
          cur = int(edges[ek])
        } else {
          nid = next_id
          next_id += 1
          edges = edges.set(ek, nid)
          prev_c = children.has(nk) ? children[nk] : []
          children = children.set(nk, [...prev_c, c])
          cur = nid
        }
      }
      tk = str(cur)
      if !terms.has(tk) {
        terms = terms.set(tk, word)
        word_count += 1
      }
    }
  }

  on remove(word: str) {
    cur = 0
    found = true
    for i in 0..word.len {
      ek = str(cur) + ":" + word.slice(i, i + 1)
      if !edges.has(ek) {
        found = false
        break
      }
      cur = int(edges[ek])
    }
    if found {
      tk = str(cur)
      if terms.has(tk) {
        terms = terms.del(tk)
        word_count -= 1
      }
    }
  }
}

view has(word: str): bool = has_word(edges, terms, word)
view find(prefix: str, limit: int = 32): list = find_prefix(edges, children, terms, prefix, limit)
view stats: record = { words: word_count, nodes: next_id }
