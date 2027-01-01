//! A partial repaint has to leave the same picture as painting everything.
use crate::glyph_atlas::{AtlasDot, AtlasFrame, AtlasGlyph, AtlasGroup, GlyphEncodeMode};
use crate::gpu::Gpu;

const SIZE: (u32, u32) = (640, 1200);

fn font() -> parley::FontData {
    let bytes: &'static [u8] =
        include_bytes!("../../../ExpoLyrics/assets/fonts/InterDisplay-Bold.otf");
    parley::FontData::new(vello::peniko::Blob::new(std::sync::Arc::new(bytes)), 0)
}

/// Three dots below eight rows. Every second row is an isolated group with its own opacity.
fn frame(font: &parley::FontData, first_glyph: u32) -> AtlasFrame {
    let transform = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];
    let mut frame = AtlasFrame::default();
    for i in 0..3u8 {
        frame.dots.push(AtlasDot {
            center: [60.0 + f32::from(i) * 50.0, 1100.0],
            scale: 0.9,
            radius: 18.0,
            sigma: 6.0,
            fill: 0.85,
            shadow: 0.5,
            opacity: 0.6,
        });
    }
    for row in 0..8u32 {
        let y = 120.0 + row as f32 * 130.0;
        if row % 2 == 1 {
            frame.groups.push(AtlasGroup {
                alpha: 0.4,
                bounds: [0.0, y - 90.0, SIZE.0 as f32, y + 40.0],
                transform,
            });
        }
        for i in 0..8u32 {
            frame.glyphs.push(AtlasGlyph {
                font: font.clone(),
                font_size: 72.0,
                coords: Vec::new(),
                glyph_id: first_glyph + row * 8 + i,
                x: 20.0 + i as f32 * 74.0,
                y,
                transform,
                grad_x0: 0.0,
                grad_x1: 60.0,
                bright_alpha: 1.0,
                dark_alpha: 0.4,
                glow_bright_near: 0.3,
                glow_bright_far: 0.2,
                glow_dark_near: 0.0,
                glow_dark_far: 0.0,
                clip_rect: None,
                mode: GlyphEncodeMode::EncodedAppearance,
                group_id: if row % 2 == 1 { row / 2 + 1 } else { 0 },
            });
        }
    }
    frame
}

fn paint(gpu: &mut Gpu, frame: &AtlasFrame) -> Vec<u8> {
    let scene = vello::Scene::new();
    gpu.render_frame_with_overlay_reusable_atlas(
        &scene,
        Some(frame),
        None,
        (300.0, 520.0),
        1.0,
        false,
        true,
        true,
        false,
    )
    .unwrap();
    assert_eq!(gpu.last_fallback_reason(), None);
    gpu.read_pixels().unwrap()
}

fn gpu() -> Gpu {
    let mut gpu = pollster::block_on(Gpu::new_scaled(SIZE.0, SIZE.1, 2.0)).unwrap();
    gpu.set_atlas_enabled(true);
    gpu
}

#[test]
#[ignore = "requires a working Vulkan adapter; run explicitly for partial repaint pixel proof"]
fn partial_repaint_matches_a_full_one() {
    let font = font();
    let mut live = gpu();
    let mut now = frame(&font, 100);
    let mut previous = paint(&mut live, &now);
    type Step = (&'static str, fn(&mut AtlasFrame));
    let steps: [Step; 9] = [
        ("a dot grows", |f| f.dots[1].scale = 1.05),
        ("a dot lights up", |f| f.dots[2].opacity = 1.0),
        ("one glyph brightens", |f| f.glyphs[18].dark_alpha = 0.9),
        ("one glyph lifts", |f| f.glyphs[18].transform[5] = -3.5),
        ("a blurred row brightens", |f| f.glyphs[50].dark_alpha = 0.8),
        ("a group fades", |f| f.groups[1].alpha = 0.7),
        ("the top edge changes", |f| f.glyphs[0].bright_alpha = 0.5),
        ("everything scrolls", |f| {
            f.glyphs.iter_mut().for_each(|g| g.transform[5] -= 17.25);
            f.groups.iter_mut().for_each(|g| g.transform[5] -= 17.25);
            f.dots.iter_mut().for_each(|d| d.center[1] -= 17.25);
        }),
        ("a glyph leaves", |f| drop(f.glyphs.pop())),
    ];
    for (name, step) in steps {
        step(&mut now);
        let partial = paint(&mut live, &now);
        let full = paint(&mut gpu(), &now);
        assert!(partial != previous, "{name} must be visible");
        let worst = partial.iter().zip(&full).map(|(a, b)| a.abs_diff(*b)).max();
        // Drawing at a shifted row rounds a few texture samples differently.
        assert!(worst <= Some(3), "{name}: {worst:?} of 255");
        assert!(
            paint(&mut live, &now) == partial,
            "{name}: repeat is stable"
        );
        previous = partial;
    }
}

#[test]
#[ignore = "requires a working Vulkan adapter; run explicitly for glyph atlas refill proof"]
fn a_full_glyph_atlas_refills_instead_of_giving_up() {
    let font = font();
    let mut live = gpu();
    for song in 0..40 {
        let now = frame(&font, 100 + song * 64);
        // paint() fails on any fallback, which is what a full atlas used to cause for good.
        let pixels = paint(&mut live, &now);
        if song == 39 {
            assert!(
                pixels == paint(&mut gpu(), &now),
                "refilled glyphs draw the same"
            );
        }
    }
}
