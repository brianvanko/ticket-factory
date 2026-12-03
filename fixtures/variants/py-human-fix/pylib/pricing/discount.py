def apply_discount(cents: int, percent: int) -> int:
    """Price in whole cents after a percentage discount, rounded down."""
    return cents * (100 - percent) // 100
