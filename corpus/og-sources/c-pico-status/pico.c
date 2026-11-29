/* Reference implementation modeled on h2o/picohttpparser HTTP/1.x status-line parser (MIT License)
 * https://github.com/h2o/picohttpparser
 * Parses "HTTP/1.x NNN Reason\r\n" strictly, rejecting bare CR/LF and non-3-digit status codes.
 */
#include <stddef.h>

static int pico_parse_status(const char *buf, size_t len) {
  if (len < 14) return -1;
  if (buf[0] != 'H' || buf[1] != 'T' || buf[2] != 'T' || buf[3] != 'P' ||
      buf[4] != '/' || buf[5] != '1' || buf[6] != '.') return -1;
  if (buf[7] != '0' && buf[7] != '1') return -1;
  if (buf[8] != ' ') return -1;
  if (buf[9] < '1' || buf[9] > '5') return -1;
  if (buf[10] < '0' || buf[10] > '9') return -1;
  if (buf[11] < '0' || buf[11] > '9') return -1;
  int status = (buf[9] - '0') * 100 + (buf[10] - '0') * 10 + (buf[11] - '0');
  if (buf[12] != ' ') return -1;
  size_t i = 13;
  while (i < len) {
    char c = buf[i];
    if (c == '\r') {
      if (i + 1 < len && buf[i + 1] == '\n') return status;
      return -1; /* bare CR injection rejected */
    }
    if (c == '\n' || c == '\0') return -1; /* bare LF / NUL rejected */
    i++;
  }
  return -1; /* unterminated status line */
}
