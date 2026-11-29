# Reference implementation modeled on python-humanize/humanize (MIT License)
# https://github.com/python-humanize/humanize

def ordinal(value: int) -> str:
    n = int(value)
    sign = "-" if n < 0 else ""
    a = abs(n)
    mod100 = a % 100
    if 11 <= mod100 <= 13:
        suffix = "th"
    else:
        mod10 = a % 10
        if mod10 == 1:
            suffix = "st"
        elif mod10 == 2:
            suffix = "nd"
        elif mod10 == 3:
            suffix = "rd"
        else:
            suffix = "th"
    return f"{sign}{a}{suffix}"


def intcomma(value: int) -> str:
    n = int(value)
    sign = "-" if n < 0 else ""
    s = str(abs(n))
    out = []
    rem = len(s) % 3
    if rem:
        out.append(s[:rem])
    for i in range(rem, len(s), 3):
        out.append(s[i : i + 3])
    return sign + ",".join(out)


def apnumber(value: int) -> str:
    words = ("zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine")
    n = int(value)
    if 0 <= n <= 9:
        return words[n]
    return str(n)
