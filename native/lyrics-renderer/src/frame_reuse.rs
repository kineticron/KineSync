//! Conservative retained-target reuse for unchanged settled frames.
//!
//! Only skips Vello rasterization, blur filtering, and composite computation
//! when every encoded scene byte, resource, overlay, tuning parameter,
//! dimension, scale, blur flag, and generation matches the immediately
//! previous successfully rendered frame. Any uncertainty, open clip, image
//! patch, oversized encoding, overflow, active animation, crossfade, error,
//! resize, or failed acquisition forces a full redraw.

use sha2::{Digest, Sha256};
use vello::Scene;
use vello::low_level::vello_encoding::Patch;
use vello::peniko::Style as PenikoStyle;

use crate::dev_tuning::{Colors, Effects};

/// Upper bound on encoded scene + overlay bytes eligible for reuse hashing.
/// Larger scenes skip hashing and render unconditionally to keep CPU bounded.
pub(crate) const MAX_REUSABLE_ENCODING_BYTES: usize = 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct RetainedFrameKey {
    resource_gen: u64,
    width: u32,
    height: u32,
    scale_bits: u32,
    protection_bits: (u32, u32),
    blur_bits: u32,
    appearance: bool,
    glow: bool,
    atlas_backend: bool,
    tuning_digest: [u8; 32],
    scene_digest: [u8; 32],
    overlay_digest: Option<[u8; 32]>,
}

fn mix_u32(h: &mut Sha256, v: u32) {
    h.update(v.to_le_bytes());
}
fn mix_u64(h: &mut Sha256, v: u64) {
    h.update(v.to_le_bytes());
}
fn mix_usize(h: &mut Sha256, v: usize) {
    h.update((v as u64).to_le_bytes());
}
fn mix_f32(h: &mut Sha256, v: f32) {
    h.update(v.to_bits().to_le_bytes());
}
fn mix_f64(h: &mut Sha256, v: f64) {
    h.update(v.to_bits().to_le_bytes());
}
fn mix_f32_slice(h: &mut Sha256, vals: &[f32]) {
    for &v in vals {
        mix_f32(h, v);
    }
}

/// Checked upper-bound byte estimate covering every encoded buffer, glyph run,
/// stroke dash pattern, and patch before any hashing occurs.
fn estimate_encoding_bytes(scene: &Scene) -> Option<usize> {
    let enc = scene.encoding();
    let res = &enc.resources;
    let mut total = 0usize;
    let mut add = |count: usize, elem_size: usize| -> Option<()> {
        total = total.checked_add(count.checked_mul(elem_size)?)?;
        Some(())
    };
    add(enc.path_tags.len(), 1)?;
    add(enc.path_data.len(), 4)?;
    add(enc.draw_tags.len(), 4)?;
    add(enc.draw_data.len(), 4)?;
    add(enc.transforms.len(), 24)?;
    add(enc.styles.len(), 8)?;
    add(res.color_stops.len(), 22)?;
    add(res.glyphs.len(), 12)?;
    add(res.normalized_coords.len(), 2)?;
    add(res.patches.len(), 32)?;
    for run in &res.glyph_runs {
        add(1, 184)?;
        if let PenikoStyle::Stroke(stroke) = &run.style {
            add(stroke.dash_pattern.len(), 8)?;
        }
    }
    Some(total)
}

fn hash_encoding(scene: &Scene, byte_budget: usize) -> Option<([u8; 32], usize)> {
    let enc = scene.encoding();
    if enc.n_open_clips != 0 {
        return None;
    }
    let approx_bytes = estimate_encoding_bytes(scene)?;
    if approx_bytes > byte_budget {
        return None;
    }

    let mut h = Sha256::new();
    mix_u32(&mut h, enc.n_paths);
    mix_u32(&mut h, enc.n_path_segments);
    mix_u32(&mut h, enc.n_clips);
    mix_u32(&mut h, enc.n_open_clips);
    mix_u32(&mut h, enc.flags);

    mix_usize(&mut h, enc.path_tags.len());
    for tag in &enc.path_tags {
        h.update([tag.0]);
    }
    mix_usize(&mut h, enc.path_data.len());
    for &w in &enc.path_data {
        mix_u32(&mut h, w);
    }
    mix_usize(&mut h, enc.draw_tags.len());
    for tag in &enc.draw_tags {
        mix_u32(&mut h, tag.0);
    }
    mix_usize(&mut h, enc.draw_data.len());
    for &w in &enc.draw_data {
        mix_u32(&mut h, w);
    }
    mix_usize(&mut h, enc.transforms.len());
    for t in &enc.transforms {
        mix_f32_slice(&mut h, &t.matrix);
        mix_f32_slice(&mut h, &t.translation);
    }
    mix_usize(&mut h, enc.styles.len());
    for s in &enc.styles {
        mix_u32(&mut h, s.flags_and_miter_limit);
        mix_f32(&mut h, s.line_width);
    }

    let res = &enc.resources;
    mix_usize(&mut h, res.color_stops.len());
    for stop in &res.color_stops {
        mix_f32(&mut h, stop.offset);
        let m = stop.color.flags.missing();
        h.update([
            stop.color.cs as u8,
            u8::from(m.contains(0))
                | (u8::from(m.contains(1)) << 1)
                | (u8::from(m.contains(2)) << 2)
                | (u8::from(m.contains(3)) << 3),
        ]);
        mix_f32_slice(&mut h, &stop.color.components);
    }
    mix_usize(&mut h, res.glyphs.len());
    for g in &res.glyphs {
        mix_u32(&mut h, g.id);
        mix_f32(&mut h, g.x);
        mix_f32(&mut h, g.y);
    }
    mix_usize(&mut h, res.normalized_coords.len());
    for &c in &res.normalized_coords {
        h.update(c.to_le_bytes());
    }
    mix_usize(&mut h, res.glyph_runs.len());
    for run in &res.glyph_runs {
        // Blob::id() is globally unique per backing allocation, preventing ABA pointer collisions.
        mix_u64(&mut h, run.font.data.id());
        mix_u32(&mut h, run.font.index);
        mix_usize(&mut h, run.font.data.as_ref().len());
        mix_f32_slice(&mut h, &run.transform.matrix);
        mix_f32_slice(&mut h, &run.transform.translation);
        if let Some(gt) = &run.glyph_transform {
            h.update([1u8]);
            mix_f32_slice(&mut h, &gt.matrix);
            mix_f32_slice(&mut h, &gt.translation);
        } else {
            h.update([0u8]);
        }
        if let Some(bt) = &run.brush_transform {
            h.update([1u8]);
            mix_f32_slice(&mut h, &bt.matrix);
            mix_f32_slice(&mut h, &bt.translation);
        } else {
            h.update([0u8]);
        }
        mix_f32(&mut h, run.font_size);
        mix_f64(&mut h, run.font_embolden.amount.xx);
        mix_f64(&mut h, run.font_embolden.amount.yy);
        h.update([run.font_embolden.join as u8]);
        mix_f64(&mut h, run.font_embolden.miter_limit);
        mix_f64(&mut h, run.font_embolden.tolerance);
        h.update([u8::from(run.hint)]);
        mix_usize(&mut h, run.normalized_coords.start);
        mix_usize(&mut h, run.normalized_coords.end);
        match &run.style {
            PenikoStyle::Fill(fill) => {
                h.update([0u8, *fill as u8]);
            }
            PenikoStyle::Stroke(stroke) => {
                h.update([
                    1u8,
                    stroke.join as u8,
                    stroke.start_cap as u8,
                    stroke.end_cap as u8,
                ]);
                mix_f64(&mut h, stroke.width);
                mix_f64(&mut h, stroke.miter_limit);
                mix_f64(&mut h, stroke.dash_offset);
                mix_usize(&mut h, stroke.dash_pattern.len());
                for &d in &stroke.dash_pattern {
                    mix_f64(&mut h, d);
                }
            }
        }
        mix_usize(&mut h, run.glyphs.start);
        mix_usize(&mut h, run.glyphs.end);
        mix_usize(&mut h, run.stream_offsets.path_tags);
        mix_usize(&mut h, run.stream_offsets.path_data);
        mix_usize(&mut h, run.stream_offsets.draw_tags);
        mix_usize(&mut h, run.stream_offsets.draw_data);
        mix_usize(&mut h, run.stream_offsets.transforms);
        mix_usize(&mut h, run.stream_offsets.styles);
    }
    mix_usize(&mut h, res.patches.len());
    for patch in &res.patches {
        match patch {
            Patch::Ramp {
                draw_data_offset,
                stops,
                extend,
                interpolation_alpha_space,
            } => {
                h.update([1u8]);
                mix_usize(&mut h, *draw_data_offset);
                mix_usize(&mut h, stops.start);
                mix_usize(&mut h, stops.end);
                h.update([*extend as u8, *interpolation_alpha_space as u8]);
            }
            Patch::GlyphRun { index } => {
                h.update([2u8]);
                mix_usize(&mut h, *index);
            }
            Patch::Image { .. } => {
                // External image bytes may mutate out-of-band; draw conservatively.
                return None;
            }
        }
    }

    let digest: [u8; 32] = h.finalize().into();
    Some((digest, approx_bytes))
}

fn hash_tuning(effects: Effects, colors: Colors) -> [u8; 32] {
    let mut h = Sha256::new();
    mix_f32(&mut h, effects.blur_strength);
    mix_f32(&mut h, effects.sigma_scale);
    mix_f32_slice(&mut h, &colors.foreground);
    mix_f32_slice(&mut h, &colors.glow);
    h.finalize().into()
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn compute_key(
    resource_gen: u64,
    width: u32,
    height: u32,
    scale: f32,
    protection: (f32, f32),
    blur: f32,
    appearance: bool,
    glow: bool,
    atlas_backend: bool,
    effects: Effects,
    colors: Colors,
    scene: &Scene,
    overlay: Option<&Scene>,
) -> Option<RetainedFrameKey> {
    let (scene_digest, scene_bytes) = hash_encoding(scene, MAX_REUSABLE_ENCODING_BYTES)?;
    let overlay_digest = if let Some(ov) = overlay.filter(|s| !s.encoding().is_empty()) {
        let remaining = MAX_REUSABLE_ENCODING_BYTES.checked_sub(scene_bytes)?;
        let (d, _) = hash_encoding(ov, remaining)?;
        Some(d)
    } else {
        None
    };
    Some(RetainedFrameKey {
        resource_gen,
        width,
        height,
        scale_bits: scale.to_bits(),
        protection_bits: (protection.0.to_bits(), protection.1.to_bits()),
        blur_bits: blur.to_bits(),
        appearance,
        glow,
        atlas_backend,
        tuning_digest: hash_tuning(effects, colors),
        scene_digest,
        overlay_digest,
    })
}

/// Tracks the immediately previous successfully rendered frame key and enforces
/// conservative invalidation and a guaranteed final settling draw after animation.
#[derive(Default)]
pub(crate) struct RetainedFrameState {
    resource_gen: u64,
    committed: Option<RetainedFrameKey>,
}

impl RetainedFrameState {
    pub(crate) fn invalidate_and_bump(&mut self) {
        self.resource_gen = self.resource_gen.wrapping_add(1);
        self.committed = None;
    }

    pub(crate) fn invalidate(&mut self) {
        self.committed = None;
    }

    pub(crate) fn resource_gen(&self) -> u64 {
        self.resource_gen
    }

    pub(crate) fn matches(&self, key: &RetainedFrameKey) -> bool {
        self.committed.as_ref() == Some(key)
    }

    pub(crate) fn commit(&mut self, key: Option<RetainedFrameKey>) {
        self.committed = key;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use vello::kurbo::{Affine, Rect, Stroke};
    use vello::peniko::{Color, Fill};

    fn rect_scene(x: f64, color: Color) -> Scene {
        let mut s = Scene::new();
        s.fill(
            Fill::NonZero,
            Affine::IDENTITY,
            color,
            None,
            &Rect::new(x, 0.0, x + 50.0, 50.0),
        );
        s
    }

    #[test]
    fn identical_inputs_match_and_any_change_invalidates() {
        let s1 = rect_scene(10.0, Color::WHITE);
        let s1_copy = rect_scene(10.0, Color::WHITE);
        let s2 = rect_scene(10.5, Color::WHITE);
        let ov = rect_scene(0.0, Color::from_rgba8(200, 200, 200, 255));
        let ef = Effects::default();
        let col = Colors::default();

        let k1 = compute_key(
            1,
            1080,
            1920,
            2.75,
            (100.0, 400.0),
            1.0,
            true,
            true,
            true,
            ef,
            col,
            &s1,
            None,
        )
        .unwrap();
        let k1b = compute_key(
            1,
            1080,
            1920,
            2.75,
            (100.0, 400.0),
            1.0,
            true,
            true,
            true,
            ef,
            col,
            &s1_copy,
            None,
        )
        .unwrap();
        assert_eq!(k1, k1b);
        assert_ne!(
            k1,
            compute_key(
                1,
                1080,
                1920,
                2.75,
                (100.0, 400.0),
                1.0,
                true,
                true,
                false,
                ef,
                col,
                &s1,
                None
            )
            .unwrap()
        );

        assert_ne!(
            k1,
            compute_key(
                1,
                1080,
                1920,
                2.75,
                (100.0, 400.0),
                1.0,
                true,
                true,
                true,
                ef,
                col,
                &s2,
                None
            )
            .unwrap()
        );
        assert_ne!(
            k1,
            compute_key(
                1,
                1080,
                1920,
                2.75,
                (100.0, 400.0),
                1.0,
                true,
                true,
                true,
                ef,
                col,
                &s1,
                Some(&ov)
            )
            .unwrap()
        );
        assert_ne!(
            k1,
            compute_key(
                2,
                1080,
                1920,
                2.75,
                (100.0, 400.0),
                1.0,
                true,
                true,
                true,
                ef,
                col,
                &s1,
                None
            )
            .unwrap()
        );
        let mut ef2 = ef;
        ef2.blur_strength = 0.5;
        assert_ne!(
            k1,
            compute_key(
                1,
                1080,
                1920,
                2.75,
                (100.0, 400.0),
                1.0,
                true,
                true,
                true,
                ef2,
                col,
                &s1,
                None
            )
            .unwrap()
        );
        assert_ne!(
            k1,
            compute_key(
                1,
                1081,
                1920,
                2.75,
                (100.0, 400.0),
                1.0,
                true,
                true,
                true,
                ef,
                col,
                &s1,
                None
            )
            .unwrap()
        );
        assert_ne!(
            k1,
            compute_key(
                1,
                1080,
                1920,
                2.0,
                (100.0, 400.0),
                1.0,
                true,
                true,
                true,
                ef,
                col,
                &s1,
                None
            )
            .unwrap()
        );
        assert_ne!(
            k1,
            compute_key(
                1,
                1080,
                1920,
                2.75,
                (101.0, 400.0),
                1.0,
                true,
                true,
                true,
                ef,
                col,
                &s1,
                None
            )
            .unwrap()
        );
        assert_ne!(
            k1,
            compute_key(
                1,
                1080,
                1920,
                2.75,
                (100.0, 400.0),
                0.9,
                true,
                true,
                true,
                ef,
                col,
                &s1,
                None
            )
            .unwrap()
        );
        assert_ne!(
            k1,
            compute_key(
                1,
                1080,
                1920,
                2.75,
                (100.0, 400.0),
                1.0,
                false,
                true,
                true,
                ef,
                col,
                &s1,
                None
            )
            .unwrap()
        );
        assert_ne!(
            k1,
            compute_key(
                1,
                1080,
                1920,
                2.75,
                (100.0, 400.0),
                1.0,
                true,
                false,
                true,
                ef,
                col,
                &s1,
                None
            )
            .unwrap()
        );
    }

    #[test]
    fn aba_and_settle_invalidation_force_redraw() {
        let mut st = RetainedFrameState::default();
        let a = compute_key(
            0,
            100,
            100,
            1.0,
            (0.0, 50.0),
            1.0,
            true,
            true,
            true,
            Effects::default(),
            Colors::default(),
            &rect_scene(0.0, Color::WHITE),
            None,
        )
        .unwrap();
        let b = compute_key(
            0,
            100,
            100,
            1.0,
            (0.0, 50.0),
            1.0,
            true,
            true,
            true,
            Effects::default(),
            Colors::default(),
            &rect_scene(20.0, Color::WHITE),
            None,
        )
        .unwrap();

        assert!(!st.matches(&a));
        st.commit(Some(a.clone()));
        assert!(st.matches(&a));
        assert!(!st.matches(&b));
        st.commit(Some(b.clone()));
        assert!(st.matches(&b));
        assert!(!st.matches(&a));
        st.commit(Some(a.clone()));
        st.invalidate();
        assert!(!st.matches(&a));
        let old_gen = st.resource_gen();
        st.invalidate_and_bump();
        assert_eq!(st.resource_gen(), old_gen + 1);
    }

    #[test]
    fn oversized_combined_encoding_declines_reuse() {
        let mut s = Scene::new();
        let stroke = Stroke::new(1.0);
        for i in 0..35_000 {
            s.stroke(
                &stroke,
                Affine::IDENTITY,
                Color::WHITE,
                None,
                &Rect::new(i as f64, 0.0, i as f64 + 1.0, 1.0),
            );
        }
        assert!(estimate_encoding_bytes(&s).unwrap() > MAX_REUSABLE_ENCODING_BYTES);
        assert!(
            compute_key(
                0,
                100,
                100,
                1.0,
                (0.0, 50.0),
                1.0,
                true,
                true,
                true,
                Effects::default(),
                Colors::default(),
                &s,
                None
            )
            .is_none()
        );
    }
}
