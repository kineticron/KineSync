//! Deterministic host seek replay. Shares layout, follow, appearance and overlay
//! composition with the native engine. Does not emulate native lifecycle.
use crate::{
    appearance::AppearanceState, ffi::compose_live_pose, gpu::Gpu, live::TrackPacket,
    motion::FollowScroll, scene::TrackScene, typography::Fonts,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

pub fn capture(
    bytes: &[u8],
    width: u32,
    height: u32,
    scale: f32,
    time: f64,
    png: &str,
) -> Result<Value, Box<dyn std::error::Error>> {
    if !(128..=4096).contains(&width)
        || !(128..=4096).contains(&height)
        || !scale.is_finite()
        || !(0.5..=4.0).contains(&scale)
        || !time.is_finite()
        || !(0.0..=3_600_000.0).contains(&time)
    {
        return Err("invalid capture dimensions, DPR or time".into());
    }
    let packet = TrackPacket::parse(bytes)?;
    let settings = packet
        .settings
        .clone()
        .ok_or("explicit production settings required")?;
    if settings.landscape != (width > height) {
        return Err("packet landscape setting disagrees with viewport".into());
    }
    if packet.empty.is_some() {
        return Err("empty-state replay not supported".into());
    }
    if packet
        .lines
        .iter()
        .flat_map(|line| line.paint.iter().chain(&line.backgrounds))
        .any(|voice| voice.words.iter().any(|word| word.appearance.is_none()))
    {
        return Err("production prepared appearance metadata required".into());
    }
    let credits = packet.credits.clone();
    let mut fonts = Fonts::default();
    fonts.register(
        include_bytes!("../../../ExpoLyrics/assets/fonts/SF-Pro-Display-Regular.otf"),
        include_bytes!("../../../ExpoLyrics/assets/fonts/SF-Pro-Display-Bold.otf"),
    )?;
    let mut track = TrackScene::with_fonts_credits(
        packet.into_lines(),
        width,
        height,
        scale,
        Some(&settings),
        credits.as_ref(),
        &mut fonts,
    )?;
    let mut appearance = AppearanceState::default();
    let mut scroll = FollowScroll::default();
    scroll.configure(settings.style, f64::from(scale), track.lines().len());
    let mut scene = vello::Scene::new();
    let mut overlay = vello::Scene::new();
    let start = (time - 1000.0).max(0.0);
    let ticks = ((time - start) / (1000.0 / 60.0)).ceil() as u32;
    let mut band = (0.0, 0.0);
    for tick in 0..=ticks {
        let native = f64::from(tick) * (1000.0 / 60.0);
        let position = (start + native).min(time);
        track.prepare(position)?;
        let command = track.scroll_command(position, scroll.position());
        scroll.sample(&command, native, true);
        (band, _) = compose_live_pose(
            &track,
            (
                scroll.position(),
                scroll.row_adjustments(),
                scroll.animating(),
            ),
            &mut appearance,
            (&mut scene, &mut overlay),
            position,
            native,
            (true, 1.0),
        );
    }
    let mut gpu = pollster::block_on(Gpu::new_scaled(width, height, scale))?;
    gpu.render_frame_with_overlay(
        &scene,
        Some(&overlay),
        band,
        1.0,
        false,
        true,
        crate::appearance::LIVE_EFFECT.glow(),
    )?;
    let pixels = gpu.read_pixels()?;
    let nontransparent = pixels.chunks_exact(4).filter(|p| p[3] != 0).count();
    gpu.save(png)?;
    // Isolate the exact production footer overlay, so evidence cannot mistake
    // a changed scroll target for visible attribution pixels.
    gpu.render_frame_with_overlay(
        &vello::Scene::new(),
        Some(&overlay),
        (0.0, 0.0),
        0.0,
        false,
        false,
        false,
    )?;
    let overlay_pixels = gpu.read_pixels()?;
    let overlay_nontransparent = overlay_pixels.chunks_exact(4).filter(|p| p[3] != 0).count();
    let overlay_png = format!("{png}.overlay.png");
    gpu.save(&overlay_png)?;
    track.layout_json()?;
    Ok(json!({
        "scope": "production scene/settings/fonts/credits/appearance/overlay, deterministic 60Hz seek with 1s preroll",
        "width": width, "height": height, "dpr": scale, "time_ms": time,
        "settings": settings, "credits": credits,
        "packet_sha256": format!("{:x}", Sha256::digest(bytes)),
        "rgba_sha256": format!("{:x}", Sha256::digest(&pixels)),
        "nontransparent_pixels": nontransparent,
        "overlay": {"png": overlay_png, "nontransparent_pixels": overlay_nontransparent,
                    "rgba_sha256": format!("{:x}", Sha256::digest(&overlay_pixels))},
        "glyph_count": track.glyph_count, "missing_glyphs": track.missing_glyphs,
        "font_diagnostics": track.diagnostics,
        "bundled_font_sha256": crate::typography::BUNDLED_FONT_HASHES,
        "expected": "nonempty rendered pixels and no missing glyphs",
        "observed": {"nontransparent_pixels": nontransparent, "missing_glyphs": track.missing_glyphs},
        "status": if nontransparent > 0 && track.missing_glyphs == 0 { "PASS" } else { "FAIL" },
        "native_glue_gpu_performance_rotation": "NOT_RUN",
    }))
}
