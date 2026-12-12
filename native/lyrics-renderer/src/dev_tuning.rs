use crate::{style_timing::VisualTiming, typography::GeometryTuning};
use serde::Deserialize;

pub(crate) const MAX_BYTES: usize = 8192;
pub(crate) const CONTRACT: &str = "kinesync-rust-lyrics-12-parameters";

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq)]
#[serde(default, deny_unknown_fields)]
pub(crate) struct DevRenderTuning {
    pub amll: GeometryTuning,
    pub spicy: GeometryTuning,
    pub timing: VisualTiming,
    pub effects: Effects,
    pub colors: Colors,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
#[serde(default, deny_unknown_fields)]
pub(crate) struct Effects {
    pub blur_strength: f32,
    /// Multiplier of the style's quarter-resolution Gaussian base sigma.
    pub sigma_scale: f32,
}

impl Default for Effects {
    fn default() -> Self {
        Self {
            blur_strength: 1.0,
            sigma_scale: crate::gpu::LYRIC_BLUR_SIGMA_SCALE,
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
#[serde(default, deny_unknown_fields)]
pub(crate) struct Colors {
    /// Unassociated sRGB channels in the range 0 through 1.
    pub foreground: [f32; 3],
    pub glow: [f32; 3],
}

impl Default for Colors {
    fn default() -> Self {
        Self {
            foreground: [1.0; 3],
            glow: [1.0; 3],
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Revision {
    schema: u32,
    contract: String,
    pub sequence: u64,
    revision: String,
    pub parameters: DevRenderTuning,
}

impl Revision {
    pub(crate) fn parse(bytes: &[u8]) -> Result<Self, String> {
        if bytes.is_empty() || bytes.len() > MAX_BYTES {
            return Err("Invalid tuning message length".into());
        }
        let revision: Self = serde_json::from_slice(bytes).map_err(|error| error.to_string())?;
        if revision.schema != 1 || revision.contract != CONTRACT {
            return Err("Incompatible tuning schema or renderer contract".into());
        }
        if !(1..=(1u64 << 53) - 1).contains(&revision.sequence)
            || revision.revision.len() != 64
            || !revision
                .revision
                .bytes()
                .all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f'))
        {
            return Err("Invalid tuning revision identity".into());
        }
        revision.parameters.validate()?;
        Ok(revision)
    }
}

impl DevRenderTuning {
    fn validate(self) -> Result<(), String> {
        for (style, geometry) in [("amll", self.amll), ("spicy", self.spicy)] {
            for (field, value, min, max) in [
                ("text_scale", geometry.text_scale, 0.65, 1.6),
                ("weight_scale", geometry.weight_scale, 0.5, 1.1),
                ("leading_scale", geometry.leading_scale, 0.7, 1.8),
                (
                    "horizontal_margin_scale",
                    geometry.horizontal_margin_scale,
                    0.5,
                    1.5,
                ),
                ("row_padding_scale", geometry.row_padding_scale, 0.0, 2.0),
                ("row_min_scale", geometry.row_min_scale, 0.65, 1.7),
                (
                    "background_spacing_scale",
                    geometry.background_spacing_scale,
                    0.0,
                    2.0,
                ),
            ] {
                if !(min..=max).contains(&value) {
                    return Err(format!("{style}.{field} must be in {min}..={max}"));
                }
            }
        }
        for (field, value, min, max) in [
            (
                "spicy_emphasis_end_lead_ms",
                self.timing.spicy_emphasis_end_lead_ms,
                0.0,
                500.0,
            ),
            (
                "spicy_row_opacity_ms",
                self.timing.spicy_row_opacity_ms,
                16.0,
                1200.0,
            ),
            (
                "amll_row_opacity_ms",
                self.timing.amll_row_opacity_ms,
                16.0,
                1200.0,
            ),
            (
                "amll_float_min_ms",
                self.timing.amll_float_min_ms,
                125.0,
                2000.0,
            ),
        ] {
            if !(min..=max).contains(&value) {
                return Err(format!("timing.{field} must be in {min}..={max}"));
            }
        }
        if !(0.0..=1.0).contains(&self.effects.blur_strength)
            || !(0.05..=2.0).contains(&self.effects.sigma_scale)
            || crate::gpu::gaussian_radius(1.5 * 4.0 * self.effects.sigma_scale).is_none()
        {
            return Err("Invalid blur strength or Gaussian sigma".into());
        }
        if self
            .colors
            .foreground
            .into_iter()
            .chain(self.colors.glow)
            .any(|channel| !(0.0..=1.0).contains(&channel))
        {
            return Err("Tint channels must be sRGB values in 0..=1".into());
        }
        Ok(())
    }

    pub(crate) fn geometry(self, style: crate::typography::Style) -> GeometryTuning {
        match style {
            crate::typography::Style::Amll => self.amll,
            crate::typography::Style::Spicy => self.spicy,
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) fn message(sequence: u64, parameters: serde_json::Value) -> Vec<u8> {
        serde_json::to_vec(&serde_json::json!({
            "schema": 1, "contract": CONTRACT, "sequence": sequence,
            "revision": "a".repeat(64), "parameters": parameters,
        }))
        .unwrap()
    }

    #[test]
    fn empty_revision_preserves_untuned_renderer_values() {
        let revision = Revision::parse(&message(1, serde_json::json!({}))).unwrap();
        let parameters = revision.parameters;
        for geometry in [parameters.amll, parameters.spicy] {
            assert_eq!(
                [
                    geometry.text_scale,
                    geometry.weight_scale,
                    geometry.leading_scale,
                    geometry.horizontal_margin_scale,
                    geometry.row_padding_scale,
                    geometry.row_min_scale,
                    geometry.background_spacing_scale,
                ],
                [1.0; 7]
            );
        }
        let timing = parameters.timing;
        assert_eq!(timing.spicy_emphasis_end_lead_ms, 250.0);
        assert_eq!(timing.spicy_row_opacity_ms, 200.0);
        assert_eq!(timing.amll_row_opacity_ms, 400.0);
        assert_eq!(timing.amll_float_min_ms, 1000.0);
        assert_eq!(parameters.effects.blur_strength, 1.0);
        assert_eq!(parameters.effects.sigma_scale, 0.4);
        assert_eq!(parameters.colors.foreground, [1.0; 3]);
        assert_eq!(parameters.colors.glow, [1.0; 3]);
    }

    #[test]
    fn complete_snapshot_defaults_and_strict_bounds() {
        use serde_json::json;
        let tuned = Revision::parse(&message(1, json!({"amll": {"text_scale": 1.4}}))).unwrap();
        assert_eq!(tuned.parameters.amll.text_scale, 1.4);
        assert_eq!(tuned.parameters.spicy, GeometryTuning::default());
        assert_eq!(
            Revision::parse(&message(2, json!({}))).unwrap().parameters,
            DevRenderTuning::default()
        );
        for invalid in [
            json!({"amll": {"text_scale": 5}}),
            json!({"amll": {"typo": 1}}),
            json!({"effects": {"sigma_scale": 3}}),
            json!({"colors": {"glow": [0, -1, 1]}}),
            json!({"timing": {"amll_row_opacity_ms": 0}}),
            json!({"shaders": {}}),
        ] {
            assert!(Revision::parse(&message(3, invalid)).is_err());
        }
        assert!(Revision::parse(&message(0, json!({}))).is_err());
        assert!(Revision::parse(&vec![b' '; MAX_BYTES + 1]).is_err());
        let nonfinite = String::from_utf8(message(3, json!({"amll": {"text_scale": 12345}})))
            .unwrap()
            .replace("12345", "1e999");
        assert!(Revision::parse(nonfinite.as_bytes()).is_err());
    }
}
