# Reference implementation modeled on CPython Lib/fnmatch.py (PSF-2.0 License)
# https://github.com/python/cpython/blob/main/Lib/fnmatch.py

def fnmatchcase(name: str, pat: str) -> bool:
    ni, pi = 0, 0
    nlen, plen = len(name), len(pat)
    star_pi = -1
    star_ni = 0
    while ni < nlen:
        if pi < plen and pat[pi] == "*":
            star_pi = pi
            star_ni = ni
            pi += 1
        elif pi < plen and pat[pi] == "?":
            ni += 1
            pi += 1
        elif pi < plen and pat[pi] == "[":
            j = pi + 1
            if j < plen and pat[j] in ("!", "^"):
                j += 1
            if j < plen and pat[j] == "]":
                j += 1
            while j < plen and pat[j] != "]":
                j += 1
            if j >= plen:
                if name[ni] == "[":
                    ni += 1
                    pi += 1
                elif star_pi != -1:
                    pi = star_pi + 1
                    star_ni += 1
                    ni = star_ni
                else:
                    return False
            else:
                ch = name[ni]
                neg = pat[pi + 1] in ("!", "^")
                k = pi + 2 if neg else pi + 1
                matched = False
                while k < j:
                    if k + 2 < j and pat[k + 1] == "-":
                        if ord(pat[k]) <= ord(ch) <= ord(pat[k + 2]):
                            matched = True
                        k += 3
                    else:
                        if pat[k] == ch:
                            matched = True
                        k += 1
                if neg:
                    matched = not matched
                if matched:
                    ni += 1
                    pi = j + 1
                elif star_pi != -1:
                    pi = star_pi + 1
                    star_ni += 1
                    ni = star_ni
                else:
                    return False
        elif pi < plen and pat[pi] == name[ni]:
            ni += 1
            pi += 1
        elif star_pi != -1:
            pi = star_pi + 1
            star_ni += 1
            ni = star_ni
        else:
            return False
    while pi < plen and pat[pi] == "*":
        pi += 1
    return pi == plen
