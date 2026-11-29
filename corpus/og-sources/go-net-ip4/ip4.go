// Reference implementation modeled on Go stdlib net/netip.ParseAddr IPv4 (BSD-3-Clause)
// https://github.com/golang/go/blob/master/src/net/netip/netip.go
package main

// Returns packed uint32 IPv4 or -1 on invalid input (strictly rejects leading zeros, CVE-2021-29923).
func ParseIPv4Strict(s string) int64 {
	var out uint32 = 0
	octets := 0
	i := 0
	n := len(s)
	for octets < 4 {
		if i >= n {
			return -1
		}
		start := i
		val := 0
		for i < n && s[i] != '.' {
			c := s[i]
			if c < '0' || c > '9' {
				return -1
			}
			val = val*10 + int(c-'0')
			if val > 255 {
				return -1
			}
			i++
		}
		dlen := i - start
		if dlen == 0 || dlen > 3 || (dlen > 1 && s[start] == '0') {
			return -1
		}
		out = (out << 8) | uint32(val)
		octets++
		if octets < 4 {
			if i >= n || s[i] != '.' {
				return -1
			}
			i++
		}
	}
	if i != n {
		return -1
	}
	return int64(out)
}
