/// Port of Twitter/Discord 64-bit Snowflake Distributed ID Generator Statechart (MIT License).
/// Spec: https://github.com/twitter-archive/snowflake
///
/// Durable distributed ID generator statechart + pure bitfield codec:
/// - Layout: 41-bit timestamp delta (ms since epoch) | 10-bit worker_id | 12-bit sequence (0..4095).
/// - Formal `invariant`s prove `worker_id` in 0..1023, `seq` in 0..4095, `last_ts >= 0`,
///   and `generated_count >= 0` across every single ID mint!
/// - Clock-rollback protection: refuses/transitions to `clock_skew` if `now_ms < last_ts`,
///   preventing duplicate ID collisions during NTP step-backs!

input epoch_ms: int = 1288834974657
input worker_id: int = 1

var last_ts: int = 0
var seq: int = 0
var generated_count: int = 0
var last_id: record = { delta_ms: 0, worker_id: 0, seq: 0, hi32: 0, lo32: 0 }

invariant worker_id >= 0 && worker_id < 1024
invariant seq >= 0 && seq < 4096
invariant last_ts >= 0
invariant generated_count >= 0

fn pack_snowflake(delta_ms: int, wid: int, sq: int): record {
  // Split into exact unsigned 32-bit hi32 & lo32 words (zero IEEE-754 53-bit precision loss!)
  // Layout: [delta_ms (41 bits) << 22] | [wid (10 bits) << 12] | [sq (12 bits)]
  // hi32 = delta_ms >> 10
  // lo32 = ((delta_ms & 1023) << 22) | (wid << 12) | sq
  hi32 = int(math.floor(delta_ms / 1024))
  lo_ts = int(delta_ms % 1024)
  lo32 = lo_ts * 4194304 + wid * 4096 + sq
  return { delta_ms: delta_ms, worker_id: wid, seq: sq, hi32: hi32, lo32: lo32 }
}

fn unpack_snowflake(hi32: int, lo32: int, ep: int): record {
  sq = math.band(lo32, 4095)
  wid = math.band(math.bshr(lo32, 12), 1023)
  lo_ts = math.bshr(lo32, 22)
  delta_ms = hi32 * 1024 + lo_ts
  return { timestamp_ms: ep + delta_ms, delta_ms: delta_ms, worker_id: wid, seq: sq }
}

view encode(now_ms: int, wid: int, sq: int): record = pack_snowflake(now_ms - epoch_ms, wid, sq)
view decode(hi32: int, lo32: int): record = unpack_snowflake(hi32, lo32, epoch_ms)
view latest(): record = last_id
view total_generated(): int = generated_count

state active {
  on next_id(now_ms: int) {
    if now_ms < epoch_ms || now_ms < last_ts {
      -> clock_skew(last_ts - now_ms)
    }
    if now_ms == last_ts {
      if seq >= 4095 {
        // Sequence exhausted within same ms — stay safe without overflow!
        return
      }
      seq += 1
    } else {
      last_ts = now_ms
      seq = 0
    }
    last_id = pack_snowflake(now_ms - epoch_ms, worker_id, seq)
    generated_count += 1
  }
}

final state clock_skew(drift_ms)
