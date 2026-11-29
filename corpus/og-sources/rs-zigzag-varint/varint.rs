// Reference implementation modeled on tokio-rs/prost ZigZag + LEB128 varint (Apache-2.0)
// https://github.com/tokio-rs/prost

pub fn zigzag_encode32(n: i32) -> u32 {
    ((n << 1) ^ (n >> 31)) as u32
}

pub fn zigzag_decode32(u: u32) -> i32 {
    ((u >> 1) as i32) ^ (-((u & 1) as i32))
}

pub fn encode_varint_hex(n: i32) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut v = zigzag_encode32(n);
    let mut out = String::new();
    loop {
        let mut b = (v & 0x7f) as u8;
        v >>= 7;
        if v != 0 {
            b |= 0x80;
        }
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
        if v == 0 {
            break;
        }
    }
    out
}

pub fn decode_varint_hex(hex: &str) -> i32 {
    let bytes = hex.as_bytes();
    let mut acc: u32 = 0;
    let mut shift: u32 = 0;
    let mut i = 0;
    while i + 1 < bytes.len() {
        let hi = match bytes[i] { b'0'..=b'9' => bytes[i] - b'0', b'a'..=b'f' => bytes[i] - b'a' + 10, _ => 0 };
        let lo = match bytes[i + 1] { b'0'..=b'9' => bytes[i + 1] - b'0', b'a'..=b'f' => bytes[i + 1] - b'a' + 10, _ => 0 };
        let b = (hi << 4) | lo;
        acc |= ((b & 0x7f) as u32) << shift;
        if (b & 0x80) == 0 {
            break;
        }
        shift += 7;
        i += 2;
    }
    zigzag_decode32(acc)
}
