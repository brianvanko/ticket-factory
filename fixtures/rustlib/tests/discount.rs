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
