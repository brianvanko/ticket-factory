package tax

import "testing"

func TestNoTaxKeepsThePrice(t *testing.T) {
	if got := Add(12999, 0); got != 12999 {
		t.Fatalf("Add(12999, 0) = %d, want 12999", got)
	}
}

func TestTenPercentTaxIsAddedInCents(t *testing.T) {
	if got := Add(10000, 10); got != 11000 {
		t.Fatalf("Add(10000, 10) = %d, want 11000", got)
	}
}
