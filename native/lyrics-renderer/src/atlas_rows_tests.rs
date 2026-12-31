//! The glyph atlas has to show the same picture as whole-scene Vello.
use crate::{
    appearance::{AppearanceState, LIVE_EFFECT},
    glyph_atlas::AtlasFrame,
    gpu::Gpu,
    live::TrackPacket,
    scene::TrackScene,
    typography::{Fonts, Style},
};

const SIZE: (u32, u32) = (390, 640);

/// Ten lines, five seconds apart.
fn track(style: Style, translated: bool) -> TrackScene {
    let packets: serde_json::Value =
        serde_json::from_str(include_str!("../test/credits-switch-track.json")).unwrap();
    let mut packet = packets[usize::from(style == Style::Amll)].clone();
    if !translated {
        for line in packet["lines"].as_array_mut().unwrap() {
            line["paint"]["translation"] = serde_json::Value::Null;
            let backgrounds = line.get_mut("backgrounds").and_then(|b| b.as_array_mut());
            for voice in backgrounds.into_iter().flatten() {
                voice["translation"] = serde_json::Value::Null;
            }
        }
    }
    let packet = TrackPacket::parse(&serde_json::to_vec(&packet).unwrap()).unwrap();
    let settings = packet.settings.clone().unwrap();
    let mut fonts = Fonts::default();
    fonts
        .register(
            include_bytes!("../../../ExpoLyrics/assets/fonts/InterDisplay-Regular.otf"),
            include_bytes!("../../../ExpoLyrics/assets/fonts/InterDisplay-Bold.otf"),
        )
        .unwrap();
    let lines = packet.into_lines();
    TrackScene::with_fonts(lines, SIZE.0, SIZE.1, 1.0, Some(&settings), &mut fonts).unwrap()
}

fn compose(track: &mut TrackScene, time: f64) -> (vello::Scene, (f32, f32), AtlasFrame) {
    let mut state = AppearanceState::default();
    track.prepare(time).unwrap();
    state.prepare(track, time, 0.0);
    state.advance(track, time, 0.0, true, LIVE_EFFECT);
    let mut scene = vello::Scene::new();
    let scroll = track.scroll_target(time);
    let (band, atlas) =
        track.frame_appearance_atlas(time, scroll, &[], &state, &mut scene, LIVE_EFFECT);
    assert_eq!(atlas.fallback_reason, None);
    (scene, band, atlas)
}

#[test]
fn rows_reach_the_atlas_without_layers() {
    for style in [Style::Spicy, Style::Amll] {
        let (_, _, atlas) = compose(&mut track(style, false), 7000.0);
        assert!(atlas.groups.is_empty());
        let waiting = |g: &&crate::glyph_atlas::AtlasGlyph| g.bright_alpha < 1.0;
        assert!(atlas.glyphs.iter().filter(waiting).count() > 40);
    }
}

#[test]
fn translations_reach_the_atlas() {
    for style in [Style::Spicy, Style::Amll] {
        let mut shown = track(style, true);
        let (_, _, with) = compose(&mut shown, 7000.0);
        let (_, _, without) = compose(&mut track(style, false), 7000.0);
        let translated = with.glyphs.len() - without.glyphs.len();
        // "Test un deux trois" alone has 15 letters.
        assert!(translated > 40, "{style:?}: {translated}");
    }
}

#[test]
#[ignore = "requires a working Vulkan adapter; run explicitly for atlas pixel proof"]
fn atlas_rows_match_vello() {
    let mut gpu = pollster::block_on(Gpu::new_scaled(SIZE.0, SIZE.1, 1.0)).unwrap();
    for (style, translated) in [
        (Style::Spicy, false),
        (Style::Amll, false),
        (Style::Spicy, true),
        (Style::Amll, true),
    ] {
        let mut track = track(style, translated);
        for time in [4900.0, 7000.0, 9700.0, 12000.0] {
            let (scene, band, atlas) = compose(&mut track, time);
            let [expected, actual] = [false, true].map(|on| {
                gpu.set_atlas_enabled(on);
                gpu.render_frame_with_overlay_reusable_atlas(
                    &scene,
                    Some(&atlas),
                    None,
                    band,
                    1.0,
                    true,
                    true,
                    true,
                    false,
                )
                .unwrap();
                assert_eq!(gpu.last_fallback_reason().is_none(), on);
                gpu.read_pixels().unwrap()
            });
            // Glyph edges are smoothed differently, so compare 8 by 8 averages. Rows that were on
            // the atlas all along reach 9 here, and a fifth less light on the waiting ones gives 19.
            let average = |pixels: &[u8], x: u32, y: u32| -> u32 {
                let at = |i: u32| ((y * 8 + i / 8) * SIZE.0 + x * 8 + i % 8) as usize * 4 + 3;
                (0..64).map(|i| u32::from(pixels[at(i)])).sum::<u32>() / 64
            };
            let worst = (0..SIZE.0 / 8 * (SIZE.1 / 8))
                .map(|i| (i % (SIZE.0 / 8), i / (SIZE.0 / 8)))
                .map(|(x, y)| average(&expected, x, y).abs_diff(average(&actual, x, y)))
                .max()
                .unwrap();
            let case = format!("{style:?}, translated {translated}, at {time}");
            println!("{case}: worst average {worst}");
            assert!(worst <= 12, "{case}: {worst}");
        }
    }
}
