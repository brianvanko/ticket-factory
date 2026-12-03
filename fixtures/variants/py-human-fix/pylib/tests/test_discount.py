from pricing import apply_discount


def test_no_discount_keeps_the_price():
    assert apply_discount(12999, 0) == 12999


def test_ten_percent_off_is_taken_from_the_price_in_cents():
    assert apply_discount(12999, 10) == 11699
