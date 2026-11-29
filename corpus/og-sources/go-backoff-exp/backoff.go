// Reference implementation modeled on cenkalti/backoff (MIT License)
// https://github.com/cenkalti/backoff
package main

import "math"

func NextBackOff(initialMs, maxMs, mult float64, attempt int) float64 {
	if attempt < 0 {
		return initialMs
	}
	cur := initialMs
	for i := 0; i < attempt; i++ {
		if cur >= maxMs/mult {
			cur = maxMs
			break
		}
		cur = cur * mult
	}
	if cur > maxMs {
		cur = maxMs
	}
	return math.Floor(cur)
}
