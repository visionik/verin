// Reference implementation modeled on Go stdlib strconv.ParseInt (BSD-3-Clause)
// https://github.com/golang/go/blob/master/src/strconv/atoi.go
package main

func ParseIntBase(s string, base int) (int64, bool) {
	if len(s) == 0 {
		return 0, false
	}
	neg := false
	i := 0
	if s[0] == '+' {
		i = 1
	} else if s[0] == '-' {
		neg = true
		i = 1
	}
	if i >= len(s) {
		return 0, false
	}
	if base == 0 {
		base = 10
		if s[i] == '0' && i+1 < len(s) {
			c := s[i+1]
			if c == 'x' || c == 'X' {
				base = 16
				i += 2
			} else if c == 'b' || c == 'B' {
				base = 2
				i += 2
			} else if c == 'o' || c == 'O' {
				base = 8
				i += 2
			}
		}
	}
	if base < 2 || base > 36 || i >= len(s) {
		return 0, false
	}
	var acc int64 = 0
	digits := 0
	prevUnder := false
	for ; i < len(s); i++ {
		c := s[i]
		if c == '_' {
			if digits == 0 || prevUnder || i+1 >= len(s) {
				return 0, false
			}
			prevUnder = true
			continue
		}
		prevUnder = false
		var d int = -1
		if c >= '0' && c <= '9' {
			d = int(c - '0')
		} else if c >= 'a' && c <= 'z' {
			d = int(c-'a') + 10
		} else if c >= 'A' && c <= 'Z' {
			d = int(c-'A') + 10
		}
		if d < 0 || d >= base {
			return 0, false
		}
		acc = acc*int64(base) + int64(d)
		digits++
	}
	if digits == 0 {
		return 0, false
	}
	if neg {
		return -acc, true
	}
	return acc, true
}
