use rustlib::apply;

#[test]
fn ten_percent_off_is_taken_from_the_price_in_cents() {
    assert_eq!(apply(12999, 10), 11699);
}
