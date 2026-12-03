package discount

import "testing"

func TestNoDiscountKeepsThePrice(t *testing.T) {
	if got := Apply(12999, 0); got != 12999 {
		t.Fatalf("Apply(12999, 0) = %d, want 12999", got)
	}
}

func TestTenPercentOffIsTakenFromThePriceInCents(t *testing.T) {
	if got := Apply(12999, 10); got != 11699 {
		t.Fatalf("Apply(12999, 10) = %d, want 11699", got)
	}
}
