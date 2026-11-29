# Reference implementation modeled on CPython Lib/shlex.py (PSF-2.0 License)
# https://github.com/python/cpython/blob/main/Lib/shlex.py

def shlex_split(s: str) -> list[str]:
    tokens: list[str] = []
    cur: list[str] = []
    in_tok = False
    state = "plain"  # plain | single | double
    i = 0
    n = len(s)
    while i < n:
        ch = s[i]
        if state == "plain":
            if ch in (" ", "\t", "\n", "\r"):
                if in_tok:
                    tokens.append("".join(cur))
                    cur = []
                    in_tok = False
            elif ch == "'":
                state = "single"
                in_tok = True
            elif ch == '"':
                state = "double"
                in_tok = True
            elif ch == "\\" and i + 1 < n:
                i += 1
                cur.append(s[i])
                in_tok = True
            else:
                cur.append(ch)
                in_tok = True
        elif state == "single":
            if ch == "'":
                state = "plain"
            else:
                cur.append(ch)
        elif state == "double":
            if ch == '"':
                state = "plain"
            elif ch == "\\" and i + 1 < n and s[i + 1] in ('"', "\\", "$", "`", "\n"):
                i += 1
                cur.append(s[i])
            else:
                cur.append(ch)
        i += 1
    if in_tok:
        tokens.append("".join(cur))
    return tokens
