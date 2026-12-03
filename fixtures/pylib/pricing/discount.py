def apply_discount(cents: int, percent: int) -> int:
    """Price in whole cents after a percentage discount, rounded down."""
    # BUG-1: subtracts the percentage as if it were cents.
    return cents - percent
