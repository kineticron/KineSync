//! Fixed prepared lyric scene, timed through queue completion. No presentation.
use lyrics_renderer::{gpu::Gpu, live::TrackPacket, scene::TrackScene, typography::Fonts};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{env, fs, time::Instant};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = env::args().collect();
    if args.len() != 6 {
        return Err("agentic-bench PACKET WIDTH HEIGHT DPR TIME_MS".into());
    }
    let width: u32 = args[2].parse()?;
    let height: u32 = args[3].parse()?;
    let scale: f32 = args[4].parse()?;
    let time: f64 = args[5].parse()?;
    if !(128..=4096).contains(&width)
        || !(128..=4096).contains(&height)
        || !(0.5..=4.0).contains(&scale)
        || !(0.0..=3_600_000.0).contains(&time)
    {
        return Err("invalid replay parameters".into());
    }
    let bytes = fs::read(&args[1])?;
    let packet = TrackPacket::parse(&bytes)?;
    let settings = packet.settings.clone().ok_or("settings required")?;
    if settings.landscape != (width > height) || packet.empty.is_some() {
        return Err("incompatible track or viewport".into());
    }
    let mut gpu = pollster::block_on(Gpu::new_scaled(width, height, scale))?;
    let info = gpu.adapter_info();
    let adapter = json!({
        "name": info.name, "vendor": info.vendor, "device": info.device,
        "device_type": format!("{:?}", info.device_type), "backend": format!("{:?}", info.backend),
        "driver": info.driver, "driver_info": info.driver_info, "bus": info.device_pci_bus_id,
        "capabilities": gpu.capabilities, "debug": gpu.adapter,
    });
    if info.vendor != 0x10de
        || info.device == 0
        || info.device_type != wgpu::DeviceType::DiscreteGpu
        || info.backend != wgpu::Backend::Vulkan
        || info.name != "NVIDIA GeForce RTX 3060"
        || !info.driver.to_ascii_lowercase().contains("nvidia")
        || !info.driver_info.chars().any(|c| c.is_ascii_digit())
        || cfg!(debug_assertions)
    {
        println!("{}", json!({"status":"BLOCKED","adapter":adapter}));
        return Ok(());
    }

    let mut fonts = Fonts::default();
    fonts.register(
        include_bytes!("../../../ExpoLyrics/assets/fonts/SF-Pro-Display-Regular.otf"),
        include_bytes!("../../../ExpoLyrics/assets/fonts/SF-Pro-Display-Bold.otf"),
    )?;
    let mut track = TrackScene::with_fonts(
        packet.into_lines(),
        width,
        height,
        scale,
        Some(&settings),
        &mut fonts,
    )?;
    let mut scene = vello::Scene::new();
    track.prepare(time)?;
    let band = track.frame(time, &mut scene);
    for _ in 0..10 {
        gpu.render(&scene, band, true)?;
    }
    if !gpu.read_pixels()?.chunks_exact(4).any(|p| p[3] != 0) {
        return Err("empty benchmark frame".into());
    }
    let mut samples = Vec::with_capacity(100);
    for _ in 0..100 {
        let start = Instant::now();
        // The profiled render path polls with wait_indefinitely after submission.
        let stats = gpu.render(&scene, band, true)?;
        let completed_ms = start.elapsed().as_secs_f64() * 1000.0;
        samples.push(
            json!({"completed_ms":completed_ms, "encode_ms":stats.cpu_encode_ms,
            "wait_readback_ms":stats.wait_readback_ms, "gpu_interval_ms":stats.gpu_interval_ms}),
        );
    }
    println!(
        "{}",
        json!({
            "status":"PASS", "adapter":adapter, "warmups":10, "samples":samples,
            "packet_sha256":format!("{:x}", Sha256::digest(&bytes)),
            "scope":"prepared TrackScene frame with blur, wall time through queue completion and profiling readback"
        })
    );
    Ok(())
}
