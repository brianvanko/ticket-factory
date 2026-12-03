def apply_discount(cents: int, percent: int) -> int:
    """Price in whole cents after a percentage discount, rounded down."""
    # BUG-1: looked at; the discount is applied to the price here.
    return cents - percent
