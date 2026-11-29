/* Reference implementation modeled on Bjoern Hoehrmann UTF-8 DFA validator (MIT License)
 * https://bjoern.hoehrmann.de/utf-8/decoder/dfa/
 * Strictly rejects overlong encodings, UTF-16 surrogates (U+D800..U+DFFF), and > U+10FFFF.
 */
#include <stddef.h>
#include <stdint.h>

static int utf8_validate_strict(const uint8_t *s, size_t n) {
  size_t i = 0;
  while (i < n) {
    uint8_t b0 = s[i];
    if (b0 <= 0x7F) {
      i += 1;
    } else if (b0 >= 0xC2 && b0 <= 0xDF) {
      if (i + 1 >= n) return 0;
      uint8_t b1 = s[i + 1];
      if ((b1 & 0xC0) != 0x80) return 0;
      i += 2;
    } else if (b0 >= 0xE0 && b0 <= 0xEF) {
      if (i + 2 >= n) return 0;
      uint8_t b1 = s[i + 1], b2 = s[i + 2];
      if ((b1 & 0xC0) != 0x80 || (b2 & 0xC0) != 0x80) return 0;
      if (b0 == 0xE0 && b1 < 0xA0) return 0; /* overlong */
      if (b0 == 0xED && b1 >= 0xA0) return 0; /* UTF-16 surrogate */
      i += 3;
    } else if (b0 >= 0xF0 && b0 <= 0xF4) {
      if (i + 3 >= n) return 0;
      uint8_t b1 = s[i + 1], b2 = s[i + 2], b3 = s[i + 3];
      if ((b1 & 0xC0) != 0x80 || (b2 & 0xC0) != 0x80 || (b3 & 0xC0) != 0x80) return 0;
      if (b0 == 0xF0 && b1 < 0x90) return 0; /* overlong */
      if (b0 == 0xF4 && b1 > 0x8F) return 0; /* > U+10FFFF */
      i += 4;
    } else {
      return 0;
    }
  }
  return 1;
}
