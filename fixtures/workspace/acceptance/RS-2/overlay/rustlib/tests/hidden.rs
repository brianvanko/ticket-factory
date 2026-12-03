use rustlib::apply;

#[test]
fn hidden_rounds_down() {
    assert_eq!(apply(999, 33), 669);
}
