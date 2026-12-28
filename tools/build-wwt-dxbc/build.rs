fn main() {
    // A hostile shader can amplify into considerably more WGSL than its input size.
    println!("cargo:rustc-link-arg=--max-memory=67108864");
}
