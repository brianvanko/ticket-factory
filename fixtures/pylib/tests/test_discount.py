from pricing import apply_discount


def test_no_discount_keeps_the_price():
    assert apply_discount(12999, 0) == 12999
