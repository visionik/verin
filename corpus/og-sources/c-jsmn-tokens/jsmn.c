/* Reference implementation modeled on zserge/jsmn (MIT License)
 * https://github.com/zserge/jsmn
 * Zero-allocation single-pass JSON tokenizer returning token count or -1 on syntax error.
 */
#include <stddef.h>

static int jsmn_count_tokens(const char *js, size_t len) {
  int count = 0;
  int depth = 0;
  size_t i = 0;
  while (i < len) {
    char c = js[i];
    if (c == ' ' || c == '\t' || c == '\r' || c == '\n' || c == ':' || c == ',') {
      i++;
      continue;
    }
    if (c == '{' || c == '[') {
      count++;
      depth++;
      i++;
      continue;
    }
    if (c == '}' || c == ']') {
      depth--;
      if (depth < 0) return -1;
      i++;
      continue;
    }
    if (c == '"') {
      count++;
      i++;
      int closed = 0;
      while (i < len) {
        if (js[i] == '\\') {
          i += 2;
          continue;
        }
        if (js[i] == '"') {
          closed = 1;
          i++;
          break;
        }
        i++;
      }
      if (!closed) return -1;
      continue;
    }
    if ((c >= '0' && c <= '9') || c == '-' || c == 't' || c == 'f' || c == 'n') {
      count++;
      while (i < len) {
        char p = js[i];
        if (p == ' ' || p == '\t' || p == '\r' || p == '\n' || p == ',' || p == '}' || p == ']' || p == ':') break;
        i++;
      }
      continue;
    }
    return -1;
  }
  return depth == 0 ? count : -1;
}
