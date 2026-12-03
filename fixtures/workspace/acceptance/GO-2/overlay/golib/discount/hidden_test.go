package discount

import "testing"

func TestHiddenRoundsDown(t *testing.T) {
	if got := Apply(999, 33); got != 669 {
		t.Fatalf("got %d", got)
	}
}
