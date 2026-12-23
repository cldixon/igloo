# Hashing test cases

`hashes.json` lists, for inputs of several sizes, the sha256, the BLAKE3 root hash, and the size and
sha256 of the outboard. The inputs are not stored. Byte `i` of every input, counting from 0, is

```
(i * 31 + floor(i / 256) * 17 + floor(i / 65536) * 101) mod 256
```

The outboard is the pre-order tree with 64 KiB groups and no length prefix
(`docs/spec/format.md`, section 3). For `n = max(1, ceil(size / 65536))` groups it has `n - 1` nodes
of 64 bytes. Inputs of one group have an empty outboard, whose sha256 is that of no bytes; a
manifest leaves `outboard` out for them.

To print the values again from the Rust implementation:

```
cargo test -p igloo-core --lib print_fixtures -- --ignored --nocapture
```
