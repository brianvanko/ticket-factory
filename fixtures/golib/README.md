# discount (fixture)

A tiny Go module used by the factory's selftest to prove the engine works beyond Node. It has two packages: `discount`, which has one
planted bug (see `discount/discount.go`), and `tax`, which is correct. Two packages let the selftest show that a file-targeted test
run covers only the package of the file it names, and what happens when a different package is already failing on the base commit.
