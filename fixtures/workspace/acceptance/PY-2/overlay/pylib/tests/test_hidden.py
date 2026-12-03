from pricing import apply_discount


def test_hidden_rounds_down():
    assert apply_discount(999, 33) == 669
