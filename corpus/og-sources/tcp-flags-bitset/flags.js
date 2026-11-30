// Reference JavaScript RFC 9293 TCP Control Flags Codec & Classifier (MIT License)

export const TCP_FIN = 1 << 0;
export const TCP_SYN = 1 << 1;
export const TCP_RST = 1 << 2;
export const TCP_PSH = 1 << 3;
export const TCP_ACK = 1 << 4;
export const TCP_URG = 1 << 5;
export const TCP_ECE = 1 << 6;
export const TCP_CWR = 1 << 7;

export function classifyFlags(raw) {
  const b = raw & 0xff;
  const fin = (b & TCP_FIN) !== 0;
  const syn = (b & TCP_SYN) !== 0;
  const rst = (b & TCP_RST) !== 0;
  const psh = (b & TCP_PSH) !== 0;
  const ack = (b & TCP_ACK) !== 0;
  const urg = (b & TCP_URG) !== 0;
  const ece = (b & TCP_ECE) !== 0;
  const cwr = (b & TCP_CWR) !== 0;

  const isNull = b === 0;
  const isXmas = fin && psh && urg;
  const isSynFin = syn && fin;
  const isSynRst = syn && rst;
  const invalid = isNull || isXmas || isSynFin || isSynRst;

  let kind = "data";
  if (invalid) kind = "invalid";
  else if (rst) kind = "reset";
  else if (syn && ack) kind = "syn_ack";
  else if (syn) kind = "syn";
  else if (fin && ack) kind = "fin_ack";
  else if (fin) kind = "fin";
  else if (ack && psh) kind = "psh_ack";
  else if (ack) kind = "ack";

  return {
    raw: b,
    kind,
    invalid,
    ecn: ece || cwr,
    handshake: syn && !invalid,
  };
}

export function buildSynAck(ecn) {
  let b = TCP_SYN | TCP_ACK;
  if (ecn) b |= TCP_ECE | TCP_CWR;
  return b;
}

export function scoreBatch(raws) {
  let score = 0;
  for (let i = 0; i < raws.length; i++) {
    const b = raws[i] & 0xff;
    const fin = (b & TCP_FIN) !== 0;
    const syn = (b & TCP_SYN) !== 0;
    const rst = (b & TCP_RST) !== 0;
    const psh = (b & TCP_PSH) !== 0;
    const ack = (b & TCP_ACK) !== 0;
    const urg = (b & TCP_URG) !== 0;
    const ece = (b & TCP_ECE) !== 0;
    const cwr = (b & TCP_CWR) !== 0;
    const bad = b === 0 || (fin && psh && urg) || (syn && (fin || rst));
    if (bad) score -= 10;
    else if (syn && ack) score += 5;
    else if (syn) score += 3;
    else if (rst) score -= 2;
    else if (ack) score += 1;
    if (ece || cwr) score += 2;
  }
  return score;
}
