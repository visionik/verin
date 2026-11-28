/// Port of CRC-16/MODBUS & CRC-16/CCITT-FALSE Industrial Checksum Codec (MIT License).
/// Spec: Modbus Serial Line Protocol V1.02 & ITU-T X.25 / CCITT-FALSE.
///
/// Pure hardware-bitwise CRC-16 implementation:
/// - `modbus(s)`: polynomial 0xA001 (reflected 0x8005), init 0xFFFF -> check("123456789") == 0x4B37.
/// - `ccitt(s)`: polynomial 0x1021, init 0xFFFF -> check("123456789") == 0x29B1.
/// - Zero external lookup-table memory footprint; compiles to tight unboxed LLVM integer loops!

fn crc16_modbus(s: str): int {
  crc = 65535
  n = s.len
  for i in 0..n {
    crc = math.bxor(crc, s.charCode(i))
    for _b in 0..8 {
      if math.band(crc, 1) != 0 {
        crc = math.bxor(math.bshr(crc, 1), 40961)
      } else {
        crc = math.bshr(crc, 1)
      }
    }
  }
  return math.band(crc, 65535)
}

fn crc16_ccitt(s: str): int {
  crc = 65535
  n = s.len
  for i in 0..n {
    crc = math.bxor(crc, math.bshl(s.charCode(i), 8))
    for _b in 0..8 {
      if math.band(crc, 32768) != 0 {
        crc = math.band(math.bxor(math.bshl(crc, 1), 4129), 65535)
      } else {
        crc = math.band(math.bshl(crc, 1), 65535)
      }
    }
  }
  return crc
}

view modbus(s: str): int = crc16_modbus(s)
view ccitt(s: str): int = crc16_ccitt(s)

state ready {
  on checksum(s: str) -> done(crc16_modbus(s))
}

final state done(crc)
