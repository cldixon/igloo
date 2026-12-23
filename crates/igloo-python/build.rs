fn main() {
    // Lets a plain `cargo build` link the module on macOS too, where maturin is not there to.
    pyo3_build_config::add_extension_module_link_args();
}
