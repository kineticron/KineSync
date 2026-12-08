//! Production-settings and credits-aware deterministic Linux capture.
use std::{env, fs};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = env::args().collect();
    if args.len() != 7 {
        return Err("parity-capture TRACK_JSON WIDTH HEIGHT DPR TIME_MS PNG".into());
    }
    let evidence = lyrics_renderer::replay::capture(
        &fs::read(&args[1])?,
        args[2].parse()?,
        args[3].parse()?,
        args[4].parse()?,
        args[5].parse()?,
        &args[6],
    )?;
    println!("{}", evidence);
    if evidence["status"] != "PASS" {
        return Err("capture expectations failed".into());
    }
    Ok(())
}
