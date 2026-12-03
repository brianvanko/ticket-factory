//! Prices things in whole cents.

/// Returns the price in whole cents after a percentage discount, rounded down.
pub fn apply(cents: i64, percent: i64) -> i64 {
    // BUG-1: subtracts the percentage as if it were cents.
    cents - percent
}
