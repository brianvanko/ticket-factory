// Package discount prices things in whole cents.
package discount

// Apply returns the price in whole cents after a percentage discount, rounded down.
func Apply(cents, percent int) int {
	return cents * (100 - percent) / 100
}
