// Reference implementation modeled on Go stdlib path.Clean (BSD-3-Clause)
// https://github.com/golang/go/blob/master/src/path/path.go
package main

import "strings"

func CleanPath(p string) string {
	if p == "" {
		return "."
	}
	rooted := p[0] == '/'
	parts := strings.Split(p, "/")
	stack := make([]string, 0, len(parts))
	for _, seg := range parts {
		if seg == "" || seg == "." {
			continue
		}
		if seg == ".." {
			if len(stack) > 0 && stack[len(stack)-1] != ".." {
				stack = stack[:len(stack)-1]
			} else if !rooted {
				stack = append(stack, "..")
			}
		} else {
			stack = append(stack, seg)
		}
	}
	res := strings.Join(stack, "/")
	if rooted {
		return "/" + res
	}
	if res == "" {
		return "."
	}
	return res
}
