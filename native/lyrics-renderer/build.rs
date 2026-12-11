// Tuning requires both its Cargo feature and an explicit development identity.
// Optimization and debug assertions do not establish that identity.
fn main() {
    println!("cargo::rustc-check-cfg=cfg(kinesync_development_build)");
    for key in [
        "KINESYNC_RUST_BUILD_KIND",
        "RUSTFLAGS",
        "CARGO_ENCODED_RUSTFLAGS",
    ] {
        println!("cargo::rerun-if-env-changed={key}");
    }
    let kind = std::env::var("KINESYNC_RUST_BUILD_KIND").unwrap_or_else(|_| "release".into());
    assert!(
        matches!(kind.as_str(), "release" | "development"),
        "invalid KINESYNC_RUST_BUILD_KIND"
    );
    // Do not accept an injected cfg that circumvents the explicit identity.
    for key in ["RUSTFLAGS", "CARGO_ENCODED_RUSTFLAGS"] {
        assert!(
            !std::env::var(key)
                .unwrap_or_default()
                .contains("kinesync_development_build"),
            "development cfg must come from KINESYNC_RUST_BUILD_KIND, not {key}"
        );
    }
    if kind == "development" {
        println!("cargo::rustc-cfg=kinesync_development_build");
    }
}
