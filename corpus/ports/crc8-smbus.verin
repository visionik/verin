/// CRC-8 SMBus / ATM / Dallas-Maxim Checksum Codec (MIT License — IEEE / SMBus 2.0).
/// Computes both SMBus CRC-8 (poly `0x07`, check("123456789") == `0xF4`) and
/// Dallas/Maxim 1-Wire CRC-8 (reflected poly `0x8C`, check("123456789") == `0xA1`).

fn crc8_smbus(s: str): int {
  crc = 0
  for i in 0..s.len {
    crc = math.bxor(crc, s.charCode(i))
    for _b in 0..8 {
      if math.band(crc, 128) != 0 {
        crc = math.band(math.bxor(math.bshl(crc, 1), 7), 255)
      } else {
        crc = math.band(math.bshl(crc, 1), 255)
      }
    }
  }
  return crc
}

fn crc8_maxim(s: str): int {
  crc = 0
  for i in 0..s.len {
    crc = math.bxor(crc, s.charCode(i))
    for _b in 0..8 {
      if math.band(crc, 1) != 0 {
        crc = math.bxor(math.bshr(crc, 1), 140)
      } else {
        crc = math.bshr(crc, 1)
      }
    }
  }
  return crc
}

view smbus(s: str): int = crc8_smbus(s)
view maxim(s: str): int = crc8_maxim(s)

state ready {
  on check(s: str) -> done(crc8_smbus(s))
}

final state done(crc)
