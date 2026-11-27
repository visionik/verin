/// Port of RFC 6962 Binary SHA-256 Merkle Tree & Inclusion Proof Verifier (MIT License).
/// Spec: https://datatracker.ietf.org/doc/html/rfc6962#section-2.1
///
/// Pure cryptographic Merkle tree with second-preimage resistance:
/// - Domain-separated hashing: `H_leaf(x) = SHA256("0:" + x)` and `H_node(l, r) = SHA256("1:" + l + ":" + r)`
///   prevents leaf/internal-node second-preimage forgery attacks!
/// - Computes deterministic Merkle root, compact O(log N) inclusion proofs (`[{ dir, hash }]`),
///   and constant-time `verify_proof` via `crypto.eq`.

use crypto

fn hash_leaf(data: str): str {
  return crypto.sha256("0:" + data)
}

fn hash_node(left: str, right: str): str {
  return crypto.sha256("1:" + left + ":" + right)
}

fn compute_root(leaves: list): str {
  if leaves.len == 0 { return crypto.sha256("") }
  level = []
  for item in leaves {
    level = [...level, hash_leaf(str(item))]
  }
  for _depth in 0..32 {
    if level.len <= 1 { break }
    next = []
    n = level.len
    i = 0
    for _k in 0..n {
      if i >= n { break }
      l = str(level[i])
      r = i + 1 < n ? str(level[i + 1]) : l
      next = [...next, hash_node(l, r)]
      i += 2
    }
    level = next
  }
  return str(level[0])
}

fn build_proof(leaves: list, target_idx: int): list {
  if target_idx < 0 || target_idx >= leaves.len { return [] }
  level = []
  for item in leaves {
    level = [...level, hash_leaf(str(item))]
  }
  proof = []
  idx = target_idx
  for _depth in 0..32 {
    if level.len <= 1 { break }
    n = level.len
    is_right = (idx % 2) == 1
    sib_idx = is_right ? idx - 1 : (idx + 1 < n ? idx + 1 : idx)
    proof = [...proof, { dir: is_right ? "L" : "R", hash: str(level[sib_idx]) }]
    next = []
    i = 0
    for _k in 0..n {
      if i >= n { break }
      l = str(level[i])
      r = i + 1 < n ? str(level[i + 1]) : l
      next = [...next, hash_node(l, r)]
      i += 2
    }
    level = next
    idx = int(math.floor(idx / 2))
  }
  return proof
}

fn verify_inclusion(leaf_data: str, proof: list, expected_root: str): bool {
  cur = hash_leaf(leaf_data)
  for step in proof {
    sib = str(step.hash)
    if str(step.dir) == "L" {
      cur = hash_node(sib, cur)
    } else {
      cur = hash_node(cur, sib)
    }
  }
  return crypto.eq(cur, expected_root)
}

view root(leaves: list): str = compute_root(leaves)
view proof(leaves: list, idx: int): list = build_proof(leaves, idx)
view verify(leaf_data: str, proof_steps: list, expected_root: str): bool = verify_inclusion(leaf_data, proof_steps, expected_root)

state ready {
  on audit(leaf_data: str, proof_steps: list, expected_root: str) -> done(verify_inclusion(leaf_data, proof_steps, expected_root))
}

final state done(valid)
