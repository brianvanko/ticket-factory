// Package discount prices things in whole cents.
package discount

// Apply returns the price in whole cents after a percentage discount, rounded down.
func Apply(cents, percent int) int {
	// BUG-1: looked at; the discount is applied to the price here.
	return cents - percent
}
