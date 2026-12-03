# rustlib (fixture)

A tiny Rust crate used by the factory's selftest to prove the engine works beyond Node, Python and Go. It has no dependencies,
so `cargo test` works offline. It has one planted bug: see `src/lib.rs`. Its tests are integration tests in `tests/`, because
that is where the plane can name a test file and read its result.
