// Reference implementation modeled on zowens/crc32c Castagnoli CRC-32C (MIT / Apache-2.0)
// https://github.com/zowens/crc32c

pub fn crc32c_sw(data: &[u8]) -> u32 {
    let mut crc: u32 = 0xffff_ffff;
    for &b in data {
        crc ^= b as u32;
        for _ in 0..8 {
            if (crc & 1) != 0 {
                crc = (crc >> 1) ^ 0x82f6_3b78;
            } else {
                crc >>= 1;
            }
        }
    }
    !crc
}
