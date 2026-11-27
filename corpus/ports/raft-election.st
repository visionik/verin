/// Port of Raft Consensus Leader Election Statechart (MIT License — Ongaro & Ousterhout Raft Spec §5.2).
/// Reference: https://github.com/hashicorp/raft (MPL-2.0) / Raft paper §5.2 (clean-room MIT spec port)
///
/// Formally verifiable 3-state Raft node (`follower`, `candidate`, `leader`) with:
/// - Strict Election Safety invariants:
///   - `term >= 0`
///   - `votes_received >= 0 && votes_received <= cluster_size`
///   - In `leader` state, `votes_received * 2 > cluster_size` (quorum proven!)
/// - Monotonic term advancement on any higher-term RPC (`step_down` to `follower`)
/// - At-most-one-vote-per-term rule (`voted_for == "" || voted_for == cand_id`) + log up-to-date check!

input node_id: str = "n1"
input cluster_size: int = 3

var term: int = 0
var voted_for: str = ""
var leader_id: str = ""
var votes_received: int = 0
var last_log_index: int = 0
var last_log_term: int = 0
var elections_started: int = 0
var heartbeats_sent: int = 0

invariant cluster_size >= 1
invariant term >= 0
invariant votes_received >= 0
invariant votes_received <= cluster_size
invariant !inState(leader) || votes_received * 2 > cluster_size

fn log_ok(cand_last_term: int, cand_last_idx: int, my_term: int, my_idx: int): bool {
  if cand_last_term != my_term { return cand_last_term > my_term }
  return cand_last_idx >= my_idx
}

state follower {
  on election_timeout {
    term += 1
    voted_for = node_id
    leader_id = ""
    votes_received = 1
    elections_started += 1
    emit request_vote(term, node_id, last_log_index, last_log_term)
    if votes_received * 2 > cluster_size {
      leader_id = node_id
      emit became_leader(term, node_id)
      -> leader
    }
    -> candidate
  }

  on vote_request(req_term: int, cand_id: str, c_last_idx: int, c_last_term: int) {
    if req_term > term {
      term = req_term
      voted_for = ""
      leader_id = ""
    }
    granted = false
    if req_term == term && (voted_for == "" || voted_for == cand_id) && log_ok(c_last_term, c_last_idx, last_log_term, last_log_index) {
      voted_for = cand_id
      granted = true
    }
    emit vote_reply(term, granted)
  }

  on append_entries(req_term: int, ldr: str) {
    if req_term >= term {
      if req_term > term {
        term = req_term
        voted_for = ""
      }
      leader_id = ldr
      emit append_reply(term, true)
    } else {
      emit append_reply(term, false)
    }
  }
}

state candidate {
  on vote_response(resp_term: int, granted: bool) {
    if resp_term > term {
      term = resp_term
      voted_for = ""
      leader_id = ""
      votes_received = 0
      -> follower
    } else if resp_term == term && granted {
      if votes_received < cluster_size { votes_received += 1 }
      if votes_received * 2 > cluster_size {
        leader_id = node_id
        emit became_leader(term, node_id)
        -> leader
      }
    }
  }

  on append_entries(req_term: int, ldr: str) {
    if req_term >= term {
      term = req_term
      voted_for = ""
      leader_id = ldr
      votes_received = 0
      emit append_reply(term, true)
      -> follower
    } else {
      emit append_reply(term, false)
    }
  }

  on election_timeout {
    term += 1
    voted_for = node_id
    votes_received = 1
    elections_started += 1
    emit request_vote(term, node_id, last_log_index, last_log_term)
  }
}

state leader {
  on heartbeat_tick {
    heartbeats_sent += 1
    emit send_heartbeat(term, node_id)
  }

  on append_entries(req_term: int, ldr: str) {
    if req_term > term {
      term = req_term
      voted_for = ""
      leader_id = ldr
      votes_received = 0
      emit append_reply(term, true)
      -> follower
    } else {
      emit append_reply(term, false)
    }
  }

  on vote_request(req_term: int, cand_id: str, c_last_idx: int, c_last_term: int) {
    if req_term > term {
      term = req_term
      voted_for = ""
      leader_id = ""
      votes_received = 0
      granted = log_ok(c_last_term, c_last_idx, last_log_term, last_log_index)
      if granted { voted_for = cand_id }
      emit vote_reply(term, granted)
      -> follower
    } else {
      emit vote_reply(term, false)
    }
  }
}

view status: record = { term: term, voted_for: voted_for, leader: leader_id, votes: votes_received, elections: elections_started }
