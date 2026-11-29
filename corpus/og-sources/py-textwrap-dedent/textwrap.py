# Reference implementation modeled on CPython Lib/textwrap.py (PSF-2.0 License)
# https://github.com/python/cpython/blob/main/Lib/textwrap.py

def dedent(text: str) -> str:
    lines = text.split("\n")
    margin = None
    for line in lines:
        stripped = line.lstrip(" \t")
        if not stripped:
            continue
        indent = line[: len(line) - len(stripped)]
        if margin is None:
            margin = indent
        elif indent.startswith(margin):
            pass
        elif margin.startswith(indent):
            margin = indent
        else:
            i = 0
            limit = min(len(margin), len(indent))
            while i < limit and margin[i] == indent[i]:
                i += 1
            margin = margin[:i]
    if not margin:
        return "\n".join("" if not l.lstrip(" \t") else l for l in lines)
    mlen = len(margin)
    out = []
    for line in lines:
        if not line.lstrip(" \t"):
            out.append("")
        elif line.startswith(margin):
            out.append(line[mlen:])
        else:
            out.append(line)
    return "\n".join(out)
