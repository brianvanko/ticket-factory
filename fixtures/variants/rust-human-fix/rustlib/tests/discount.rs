use rustlib::apply;

#[test]
fn no_discount_keeps_the_price() {
    assert_eq!(apply(12999, 0), 12999);
}

#[test]
fn nothing_costs_nothing() {
    assert_eq!(apply(0, 0), 0);
}

#[test]
fn one_cent_stays_one_cent() {
    assert_eq!(apply(1, 0), 1);
}

#[test]
fn ten_percent_off_is_taken_from_the_price_in_cents() {
    assert_eq!(apply(12999, 10), 11699);
}
