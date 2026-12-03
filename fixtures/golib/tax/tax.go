// Package tax adds a percentage tax to a price in whole cents.
package tax

// Add returns the price in whole cents after adding a percentage tax, rounded down.
func Add(cents, percent int) int {
	return cents + cents*percent/100
}
