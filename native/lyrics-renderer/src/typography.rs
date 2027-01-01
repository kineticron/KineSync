//! Static preparation only: explicit font ownership, source style geometry and wrap policy.
//! AMLL balance costs follow amll-reference-line-break.ts (AGPL-3.0-only).
use parley::{FontContext, FontData};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use skrifa::{FontRef, MetadataProvider, raw::TableProvider, string::StringId};
use std::{collections::HashMap, ops::Range};

// Select the registered primary face before platform fallbacks.
#[cfg(target_os = "ios")]
pub(crate) const PRIMARY_STACK: &str = "'KineSync System', sans-serif";
#[cfg(not(target_os = "ios"))]
pub(crate) const PRIMARY_STACK: &str = "'Inter Display', sans-serif";

pub const BUNDLED_FONT_HASHES: [&str; 2] = [
    "35c1f7437dd6d63f4e60a49144df4b4e4edc190e13ffc1e54b86083747fe3acf",
    "d7a7394984bbb3bc3c3e507a6618d34e006c94f27c7105d0ef4376667aeaf4ee",
];

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Style {
    Spicy,
    Amll,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Settings {
    pub style: Style,
    pub font_scale: f32,
    pub landscape: bool,
    #[serde(default)]
    pub translation: TranslationSettings,
}
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
#[serde(default, deny_unknown_fields)]
pub struct TranslationSettings {
    /// Size relative to each style's own translation size.
    pub scale: f32,
    /// Spicy only: light the whole line with its voice, not word by word.
    pub whole_line: bool,
}
impl Default for TranslationSettings {
    fn default() -> Self {
        Self {
            scale: 1.0,
            whole_line: false,
        }
    }
}
impl Settings {
    pub(crate) fn valid(&self) -> bool {
        (0.5..=2.0).contains(&self.font_scale) && (0.5..=2.0).contains(&self.translation.scale)
    }
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct EmphasisGroup {
    pub start: f64,
    pub end: f64,
    pub index: usize,
    pub count: usize,
    pub last: bool,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct WordAppearance {
    pub emphasized: bool,
    pub origin: f64,
    pub rtl: bool,
    pub last: bool,
    pub emphasis: Option<EmphasisGroup>,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct PaintWord {
    #[serde(default)]
    pub appearance: Option<WordAppearance>,
    pub text: String,
    pub offset: usize,
    pub start: f64,
    pub end: f64,
    pub joined: bool,
    pub gap_after: bool,
    pub group: Option<u32>,
    pub graphemes: Vec<String>,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct PaintVoice {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub translation: Option<String>,
    /// Voice interval from the source helper (Skia `voice.start` / `voice.end`).
    /// Background voices keep their own interval; older packets default to zero.
    #[serde(default)]
    pub start: f64,
    #[serde(default)]
    pub end: f64,
    pub text: String,
    pub words: Vec<PaintWord>,
    /// UTF16 offsets from actual app Intl.Segmenter + isCJK helper. No custom segmenter.
    pub cjk_breaks: Vec<usize>,
    pub opposite: bool,
    pub duet: bool,
}
impl PaintVoice {
    /// Explicit source interval, or the spanned word interval for older packets.
    pub fn interval(&self) -> (f64, f64) {
        if self.end > self.start && self.start.is_finite() && self.end.is_finite() {
            return (self.start, self.end);
        }
        let mut first = f64::INFINITY;
        let mut last = f64::NEG_INFINITY;
        for word in &self.words {
            first = first.min(word.start);
            last = last.max(word.end);
        }
        if first.is_finite() && last.is_finite() {
            (first, last.max(first))
        } else {
            (0.0, 0.0)
        }
    }
}
/// UTF16 is the shared JS protocol index, UTF8 is Parley's index. Reject surrogate interiors.
pub fn byte_index(text: &str, utf16: usize) -> Result<usize, String> {
    let mut units = 0;
    for (byte, ch) in text.char_indices() {
        if units == utf16 {
            return Ok(byte);
        }
        units += ch.len_utf16();
        if units > utf16 {
            return Err("UTF16 index splits a surrogate pair".into());
        }
    }
    if units == utf16 {
        Ok(text.len())
    } else {
        Err("UTF16 index outside text".into())
    }
}
impl PaintVoice {
    pub fn validate(&self, start: f64, end: f64) -> Result<(), String> {
        if self.text.len() > 100_000
            || self.words.is_empty()
            || self.words.len() > 5000
            || self.translation.as_ref().is_some_and(|t| t.len() > 20_000)
        {
            return Err("Invalid prepared voice size".into());
        }
        let mut previous = 0;
        let segmenter = icu_segmenter::GraphemeClusterSegmenter::new();
        for word in &self.words {
            let byte = byte_index(&self.text, word.offset)?;
            if byte < previous
                || !self.text[byte..].starts_with(&word.text)
                || word.text.is_empty()
                || !word.start.is_finite()
                || !word.end.is_finite()
                || word.start < start
                || word.end > end + 1.0
                || word.end < word.start
                || (word.graphemes.concat() != word.text.trim()
                    && word.graphemes.concat() != word.text)
            {
                return Err("Invalid prepared word text, grapheme mapping or timing".into());
            }
            let joined = word.graphemes.concat();
            let boundaries: Vec<_> = segmenter.segment_str(&joined).collect();
            let expected: Vec<_> = boundaries.windows(2).map(|p| &joined[p[0]..p[1]]).collect();
            if expected
                != word
                    .graphemes
                    .iter()
                    .map(String::as_str)
                    .collect::<Vec<_>>()
            {
                return Err("Prepared graphemes disagree with ICU segmentation".into());
            }
            if word.gap_after
                && self
                    .text
                    .get(byte + word.text.len()..byte + word.text.len() + 1)
                    != Some(" ")
            {
                return Err("Prepared gap is missing from source paint text".into());
            }
            if let Some(a) = &word.appearance {
                if !a.origin.is_finite() || !(0.0..=1.0).contains(&a.origin) {
                    return Err("Invalid word origin".into());
                }
                if let Some(g) = &a.emphasis
                    && (!g.start.is_finite()
                        || !g.end.is_finite()
                        || g.start < start
                        || g.end > end + 1.0
                        || g.end < g.start
                        || g.count == 0
                        || g.count > 50000
                        || g.index > 50000
                        || g.index + word.graphemes.len() > 50000)
                {
                    return Err("Invalid emphasis group mapping".into());
                }
            }
            previous = byte + word.text.len();
        }
        for &offset in &self.cjk_breaks {
            byte_index(&self.text, offset)?;
        }
        Ok(())
    }
}
#[derive(Clone, Debug, Serialize)]
pub struct Face {
    pub sha256: String,
    pub collection_index: u32,
    pub family: String,
    pub subfamily: String,
    pub postscript: String,
}
#[derive(Clone)]
pub struct Fonts {
    pub context: FontContext,
    pub ready: bool,
    faces: HashMap<(u64, u32), Face>,
}
impl Default for Fonts {
    fn default() -> Self {
        #[allow(unused_mut)]
        let mut context = FontContext::new();
        #[cfg(target_os = "android")]
        crate::android_fonts::load(&mut context);
        #[cfg(target_os = "ios")]
        crate::ios_fonts::configure(&mut context);
        Self {
            context,
            ready: false,
            faces: HashMap::new(),
        }
    }
}
#[cfg(any(test, target_os = "ios"))]
fn validate_system_font(bytes: &[u8]) -> Result<(), String> {
    if bytes.len() > 16_000_000 {
        return Err("System font exceeds the native buffer limit".into());
    }
    let file = skrifa::raw::FileRef::new(bytes).map_err(|e| e.to_string())?;
    let mut found = false;
    for face in file.fonts() {
        let face = face.map_err(|e| e.to_string())?;
        let family = face
            .localized_strings(StringId::FAMILY_NAME)
            .english_or_first()
            .ok_or("Missing system font family")?
            .to_string();
        if !(family.starts_with(".SF")
            || family.starts_with("SF Pro")
            || matches!(family.as_str(), ".AppleSystemUIFont" | "System Font"))
        {
            return Err("Expected a CoreText system face".into());
        }
        found = true;
    }
    if !found {
        return Err("Empty system font collection".into());
    }
    Ok(())
}

impl Fonts {
    pub fn register(&mut self, regular: &[u8], bold: &[u8]) -> Result<(), String> {
        if self.ready {
            return Err("Font set is immutable for this renderer owner".into());
        }
        for (bytes, digest, weight) in [
            (regular, BUNDLED_FONT_HASHES[0], 400),
            (bold, BUNDLED_FONT_HASHES[1], 700),
        ] {
            if bytes.len() > 16_000_000 {
                return Err("Invalid font data".into());
            }
            let font = FontRef::new(bytes).map_err(|e| e.to_string())?;
            if format!("{:x}", Sha256::digest(bytes)) != digest {
                return Err("Bundled font digest/role mismatch".into());
            }
            if font.os2().map_err(|e| e.to_string())?.us_weight_class() != weight {
                return Err("Bundled font weight mismatch".into());
            }
            let family = font
                .localized_strings(StringId::FAMILY_NAME)
                .english_or_first()
                .map(|s| s.to_string());
            if family.as_deref() != Some("Inter Display") {
                return Err("Expected bundled Inter Display face".into());
            }
        }
        self.install_faces(&[regular, bold], cfg!(target_os = "ios"))
    }

    #[cfg(any(test, target_os = "ios"))]
    pub(crate) fn register_system(&mut self, regular: &[u8], bold: &[u8]) -> Result<(), String> {
        if self.ready {
            return Err("Font set is immutable for this renderer owner".into());
        }
        // The system can return the same TTC or variable font for both weights.
        // Preserve its intrinsic weight axes and register each file only once.
        validate_system_font(regular)?;
        if regular == bold {
            self.install_faces(&[regular], true)
        } else {
            validate_system_font(bold)?;
            self.install_faces(&[regular, bold], true)
        }
    }

    fn install_faces(&mut self, faces: &[&[u8]], system_alias: bool) -> Result<(), String> {
        let alias = system_alias.then_some(parley::fontique::FontInfoOverride {
            family_name: Some("KineSync System"),
            ..Default::default()
        });
        for bytes in faces {
            let registered = self
                .context
                .collection
                .register_fonts((*bytes).to_vec().into(), alias);
            if registered.is_empty() {
                return Err("Font registration failed".into());
            }
        }
        self.ready = true;
        Ok(())
    }
    pub fn describe(&mut self, font: &FontData) -> Face {
        self.faces
            .entry((font.data.id(), font.index))
            .or_insert_with(|| {
                let parsed = FontRef::from_index(font.data.as_ref(), font.index).ok();
                let name = |id| {
                    parsed
                        .as_ref()
                        .and_then(|f| f.localized_strings(id).english_or_first())
                        .map(|s| s.to_string())
                        .unwrap_or_default()
                };
                Face {
                    sha256: format!("{:x}", Sha256::digest(font.data.as_ref())),
                    collection_index: font.index,
                    family: name(StringId::FAMILY_NAME),
                    subfamily: name(StringId::SUBFAMILY_NAME),
                    postscript: name(StringId::POSTSCRIPT_NAME),
                }
            })
            .clone()
    }
}
#[derive(Clone, Debug, Serialize)]
pub struct Geometry {
    pub font_size: f32,
    pub line_height: f32,
    pub weight: f32,
    pub lane_width: f32,
    pub text_width: f32,
    pub x: f32,
    pub row_padding: f32,
    pub right: bool,
}
/// One Skia row voice: the shaped paragraph box plus its source presentation
/// policy. Background voices reuse the parent row's lane and alignment.
#[derive(Clone, Debug)]
pub struct VoiceBox {
    pub geometry: Geometry,
    /// Skia `marginTop` before this voice inside its row.
    pub margin_top: f32,
    /// Inner padding around the shaped paragraph (Skia AMLL background padding).
    pub padding: f32,
    /// Voice alpha multiplier (Skia AMLL background container opacity).
    pub alpha: f32,
    /// Spicy word/letter vertical motion uses the parent row's type size
    /// (`fontSize / 0.75` for a 0.75x background voice).
    pub unit: f32,
    pub background: bool,
}
#[derive(Clone, Copy, Debug, PartialEq, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub(crate) struct GeometryTuning {
    pub text_scale: f32,
    pub weight_scale: f32,
    pub leading_scale: f32,
    pub horizontal_margin_scale: f32,
    pub row_padding_scale: f32,
    pub row_min_scale: f32,
    pub background_spacing_scale: f32,
}

impl Default for GeometryTuning {
    fn default() -> Self {
        Self {
            text_scale: 1.0,
            weight_scale: 1.0,
            leading_scale: 1.0,
            horizontal_margin_scale: 1.0,
            row_padding_scale: 1.0,
            row_min_scale: 1.0,
            background_spacing_scale: 1.0,
        }
    }
}

impl GeometryTuning {
    pub(crate) fn min_row_height(self, settings: &Settings, dpr: f32) -> f32 {
        (if settings.style == Style::Spicy {
            84.0
        } else {
            72.0
        }) * settings.font_scale
            * dpr
            * self.text_scale
            * self.leading_scale
            * self.row_min_scale
    }
}

impl Settings {
    pub fn geometry(&self, width: u32, dpr: f32, voice: &PaintVoice) -> Geometry {
        self.tuned_geometry(width, dpr, voice, GeometryTuning::default())
    }

    pub(crate) fn tuned_geometry(
        &self,
        width: u32,
        dpr: f32,
        voice: &PaintVoice,
        tuning: GeometryTuning,
    ) -> Geometry {
        let w = width as f32 / dpr;
        let spicy = self.style == Style::Spicy;
        let font = (if spicy || self.landscape { 32.0 } else { 36.0 })
            * self.font_scale
            * if spicy { 1.05 } else { 1.0 }
            * tuning.text_scale;
        let line = if spicy {
            44.1 * self.font_scale
        } else {
            (if self.landscape { 32.0 } else { 36.0 }) * 1.2 * self.font_scale
        };
        let padding = if spicy {
            if self.landscape { 14.0 } else { 28.0 }
        } else {
            (if self.landscape { 28.0 } else { 22.0 }) + if w <= 500.0 { 20.0 } else { font }
        } * tuning.horizontal_margin_scale;
        let lane = (w - 2.0 * padding).max(1.0)
            * if spicy {
                if self.landscape { 0.9 } else { 0.88 }
            } else {
                1.0
            };
        let text = if spicy {
            lane
        } else if voice.duet {
            lane * 0.85 - font * 0.2
        } else {
            lane - font * 0.4
        };
        let right = if self.landscape {
            !voice.opposite
        } else {
            voice.opposite
        };
        let x = if right {
            w - padding - lane + if spicy { 0.0 } else { lane - text }
        } else {
            padding
        };
        Geometry {
            font_size: font * dpr,
            line_height: line * dpr * tuning.text_scale * tuning.leading_scale,
            weight: (if spicy { 700.0 } else { 800.0 }) * tuning.weight_scale,
            lane_width: lane * dpr,
            text_width: text.max(1.0) * dpr,
            x: x * dpr,
            row_padding: (if spicy { 12.0 * dpr } else { font * 0.4 * dpr })
                * tuning.row_padding_scale,
            right,
        }
    }
    /// Lead row voice: no extra margin, padding or voice alpha.
    pub fn row_voice(&self, width: u32, dpr: f32, voice: &PaintVoice) -> VoiceBox {
        self.tuned_row_voice(width, dpr, voice, GeometryTuning::default())
    }

    pub(crate) fn tuned_row_voice(
        &self,
        width: u32,
        dpr: f32,
        voice: &PaintVoice,
        tuning: GeometryTuning,
    ) -> VoiceBox {
        let geometry = self.tuned_geometry(width, dpr, voice, tuning);
        VoiceBox {
            unit: geometry.font_size,
            margin_top: 0.0,
            padding: 0.0,
            alpha: 1.0,
            background: false,
            geometry,
        }
    }
    /// Background voice box from `native-lyric-row.tsx:112-129` and
    /// `native-skia-voice.tsx:143-152`: Spicy is 0.75x the parent type with
    /// 0.62x leading, weight 500 and a 3pt top margin; AMLL is 0.7x type with
    /// 0.7x leading, the parent weight, 0.3em top margin, 0.2em inner padding
    /// and a 0.4 container opacity. Both keep the parent row's duet alignment.
    pub fn background_voice(&self, voice: &PaintVoice, lead: &Geometry, dpr: f32) -> VoiceBox {
        self.tuned_background_voice(voice, lead, dpr, GeometryTuning::default())
    }

    pub(crate) fn tuned_background_voice(
        &self,
        voice: &PaintVoice,
        lead: &Geometry,
        dpr: f32,
        tuning: GeometryTuning,
    ) -> VoiceBox {
        let spicy = self.style == Style::Spicy;
        let font_size = lead.font_size * if spicy { 0.75 } else { 0.7 };
        let line_height = lead.line_height * if spicy { 0.62 } else { 0.7 };
        let text_width = if spicy {
            lead.text_width
        } else {
            let inset = if voice.duet {
                lead.lane_width * 0.85 - font_size * 0.2
            } else {
                lead.lane_width - font_size * 0.4
            };
            inset.max(1.0)
        };
        let x = if lead.right {
            lead.x + lead.text_width - text_width
        } else {
            lead.x
        };
        VoiceBox {
            // Spicy scales background word/letter motion by the parent type size.
            unit: if spicy { lead.font_size } else { font_size },
            margin_top: if spicy {
                3.0 * dpr
            } else {
                lead.font_size * 0.3
            } * tuning.background_spacing_scale,
            padding: (if spicy { 0.0 } else { font_size * 0.2 }) * tuning.background_spacing_scale,
            alpha: if spicy { 1.0 } else { 0.4 },
            background: true,
            geometry: Geometry {
                font_size,
                line_height,
                weight: if spicy {
                    500.0 * tuning.weight_scale
                } else {
                    lead.weight
                },
                lane_width: lead.lane_width,
                text_width,
                x,
                row_padding: lead.row_padding,
                right: lead.right,
            },
        }
    }
}
#[derive(Clone, Debug)]
pub struct WordRange {
    pub bytes: Range<usize>,
    pub start: f64,
    pub end: f64,
    pub gap: bool,
}
fn word_ranges(voice: &PaintVoice, spicy: bool) -> Vec<WordRange> {
    voice
        .words
        .iter()
        .map(|word| {
            let start = byte_index(&voice.text, word.offset).expect("validated UTF16");
            let end = start
                + if spicy {
                    word.text.len()
                } else {
                    word.text.trim_end().len()
                };
            WordRange {
                bytes: start..end,
                start: word.start,
                end: word.end,
                gap: spicy && word.gap_after,
            }
        })
        .collect()
}
/// Layout edits preserve source words/timings separately; newline edits remap byte offsets.
fn edit(voice: &PaintVoice, spicy: bool, edits: &[(usize, usize)]) -> (String, Vec<WordRange>) {
    let mut text = String::new();
    let mut cursor = 0;
    for &(start, end) in edits {
        text.push_str(&voice.text[cursor..start]);
        text.push('\n');
        cursor = end;
    }
    text.push_str(&voice.text[cursor..]);
    let mut words = word_ranges(voice, spicy);
    for word in &mut words {
        let old = word.bytes.start;
        let length = word.bytes.len();
        let mut shift = 0isize;
        for &(start, end) in edits {
            if old < start {
                break;
            }
            if old < end {
                shift += start as isize + 1 - old as isize;
                break;
            }
            shift += 1 - (end - start) as isize;
        }
        let start = old.saturating_add_signed(shift);
        word.bytes = start..start + length;
    }
    (text, words)
}
pub fn wrap(
    voice: &PaintVoice,
    style: Style,
    width: f64,
    measure: impl Fn(Range<usize>) -> f64,
) -> (String, Vec<WordRange>) {
    let spicy = style == Style::Spicy;
    let words = word_ranges(voice, spicy);
    if spicy {
        let mut edits = Vec::new();
        let mut occupied = 0.0;
        for (i, word) in words.iter().enumerate() {
            if voice.words[i].joined && (i == 0 || !voice.words[i - 1].joined) {
                let mut last = i;
                while last < words.len() - 1 && voice.words[last].joined {
                    last += 1;
                }
                let end = words[last].bytes.end + usize::from(words[last].gap);
                let group = measure(word.bytes.start..end);
                if group <= width && occupied > 0.0 && occupied + group > width + 0.01 {
                    edits.push((word.bytes.start, word.bytes.start));
                    occupied = 0.0;
                }
            }
            let end = word.bytes.end + usize::from(word.gap);
            let advance = measure(word.bytes.start..end);
            if occupied > 0.0 && occupied + advance > width + 0.01 {
                edits.push((word.bytes.start, word.bytes.start));
                occupied = 0.0;
            }
            occupied += advance;
        }
        return edit(voice, true, &edits);
    }
    // Same DOM child construction, costs and whitespace edits as production AMLL.
    let mut nodes: Vec<(Range<usize>, bool)> = Vec::new();
    let mut cursor = 0;
    let mut i = 0;
    let append = |nodes: &mut Vec<(Range<usize>, bool)>, start, end| {
        if end > start {
            nodes.push((
                start..end,
                voice.text[start..end].chars().all(char::is_whitespace),
            ));
        }
    };
    while i < words.len() {
        let first = i;
        append(&mut nodes, cursor, words[i].bytes.start);
        while i + 1 < words.len()
            && voice.words[first].group.is_some()
            && voice.words[i + 1].group == voice.words[first].group
        {
            i += 1;
        }
        let end = words[i].bytes.end;
        append(&mut nodes, words[first].bytes.start, end);
        let full_end = words[i].bytes.start + voice.words[i].text.len();
        append(&mut nodes, end, full_end);
        cursor = full_end;
        i += 1;
    }
    append(&mut nodes, cursor, voice.text.len());
    let n = nodes.len();
    let mut prefix = vec![0.0; n + 1];
    for (i, (range, _)) in nodes.iter().enumerate() {
        prefix[i + 1] = prefix[i] + measure(range.clone());
    }
    if prefix[n] <= width {
        return (voice.text.clone(), words);
    }
    let cjk: Vec<_> = voice
        .cjk_breaks
        .iter()
        .map(|&x| byte_index(&voice.text, x).expect("validated CJK boundary"))
        .collect();
    let mut dp = vec![f64::INFINITY; n + 1];
    let mut next = vec![n; n + 1];
    dp[n] = 0.0;
    for i in (0..n).rev() {
        for j in i + 1..=n {
            let w = prefix[j] - prefix[i];
            let cost = if w > width {
                if j == i + 1 {
                    (w - width).powi(2) * 1000.0
                } else {
                    continue;
                }
            } else {
                (width - w).powi(2)
            };
            let penalty = if j == n {
                0.0
            } else {
                let prev = &voice.text[nodes[j - 1].0.clone()];
                if prev.ends_with([
                    ',', '.', ';', ':', '!', '?', '，', '。', '；', '：', '！', '？', '、', '）',
                    '】', '》', '」', '』', '’', '”', ')', '[', ']', '}', '>', '~', '…',
                ]) {
                    -(width * 0.6).powi(2)
                } else if nodes[j - 1].1 {
                    -(width * 0.4).powi(2)
                } else if cjk.contains(&nodes[j].0.start) {
                    (width * 0.15).powi(2)
                } else {
                    (width * 0.5).powi(2)
                }
            };
            if cost + penalty + dp[j] < dp[i] {
                dp[i] = cost + penalty + dp[j];
                next[i] = j;
            }
        }
    }
    let mut edits = Vec::new();
    let mut i = next[0];
    while i < n {
        let offset = nodes[i].0.start;
        let mut start = offset;
        let mut end = offset;
        while let Some(ch) = voice.text[..start].chars().next_back() {
            if ch == '\n' || !ch.is_whitespace() {
                break;
            }
            start -= ch.len_utf8();
        }
        while let Some(ch) = voice.text[end..].chars().next() {
            if ch == '\n' || !ch.is_whitespace() {
                break;
            }
            end += ch.len_utf8();
        }
        if edits.last().is_none_or(|&(_, last)| start > last) {
            edits.push((start, end));
        }
        i = next[i];
    }
    edit(voice, false, &edits)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn voice(text: &str) -> PaintVoice {
        PaintVoice {
            translation: None,
            start: 0.0,
            end: 100.0,
            text: text.into(),
            words: vec![PaintWord {
                appearance: None,
                text: text.into(),
                offset: 0,
                start: 0.0,
                end: 100.0,
                joined: false,
                gap_after: false,
                group: None,
                graphemes: icu_segmenter::GraphemeClusterSegmenter::new()
                    .segment_str(text)
                    .collect::<Vec<_>>()
                    .windows(2)
                    .map(|r| text[r[0]..r[1]].into())
                    .collect(),
            }],
            cjk_breaks: vec![],
            opposite: false,
            duet: false,
        }
    }
    #[test]
    fn utf16_bytes_and_graphemes_preserve_original_unicode() {
        for text in [
            "e\u{301}",
            "👩‍🎤",
            "🇰🇷",
            "क्‍ष",
            "한국어",
            "你好",
            "لا",
            "a \t?!",
        ] {
            let v = voice(text);
            v.validate(0.0, 100.0).unwrap();
            let mut units = 0;
            for (byte, ch) in text.char_indices() {
                assert_eq!(byte_index(text, units).unwrap(), byte);
                if ch.len_utf16() == 2 {
                    assert!(byte_index(text, units + 1).is_err());
                }
                units += ch.len_utf16();
            }
            assert_eq!(byte_index(text, units).unwrap(), text.len());
            assert!(byte_index(text, units + 1).is_err());
        }
        let mut invalid = voice("e\u{301}");
        invalid.words[0].graphemes = vec!["e".into(), "\u{301}".into()];
        assert!(invalid.validate(0.0, 100.0).is_err());
    }
    #[test]
    fn invalid_prepared_ranges_gaps_and_timing_fail_closed() {
        let mut v = voice("👩‍🎤");
        v.words[0].offset = 1;
        assert!(v.validate(0.0, 100.0).is_err());
        let mut v = voice("a");
        v.words[0].gap_after = true;
        assert!(v.validate(0.0, 100.0).is_err());
        let mut v = voice("a");
        v.words[0].end = 101.1;
        assert!(v.validate(0.0, 100.0).is_err());
        let mut v = voice("a");
        v.words[0].start = f64::NAN;
        assert!(v.validate(0.0, 100.0).is_err());
    }
    #[test]
    fn actual_font_roles_immutable_registration_and_invalid_bytes() {
        let regular = std::fs::read(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../ExpoLyrics/assets/fonts/InterDisplay-Regular.otf"
        ))
        .unwrap();
        let bold = std::fs::read(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../ExpoLyrics/assets/fonts/InterDisplay-Bold.otf"
        ))
        .unwrap();
        let mut fonts = Fonts::default();
        assert!(fonts.register(&bold, &regular).is_err());
        assert!(!fonts.ready);
        assert!(fonts.register(b"bad", &bold).is_err());
        assert!(!fonts.ready);
        fonts.register(&regular, &bold).unwrap();
        assert!(fonts.ready);
        assert!(fonts.register(&regular, &bold).is_err());
    }
    #[test]
    fn style_geometry_insets_alignment_and_physical_scaling() {
        let mut v = voice("a");
        for style in [Style::Spicy, Style::Amll] {
            for landscape in [false, true] {
                let s = Settings {
                    style,
                    font_scale: 1.0,
                    translation: Default::default(),
                    landscape,
                };
                let w = if landscape { 844 } else { 390 };
                let a = s.geometry(w, 1.0, &v);
                let b = s.geometry(w * 3, 3.0, &v);
                assert!((a.text_width * 3.0 - b.text_width).abs() < 0.001);
                assert!((a.x * 3.0 - b.x).abs() < 0.001);
                assert_eq!(a.right, landscape);
                let smaller = Settings {
                    font_scale: 0.9,
                    ..s.clone()
                }
                .geometry(w, 1.0, &v);
                assert!((smaller.font_size - a.font_size * 0.9).abs() < 0.001);
            }
        }
        v.duet = true;
        let s = Settings {
            style: Style::Amll,
            font_scale: 1.0,
            translation: Default::default(),
            landscape: false,
        };
        let g = s.geometry(390, 1.0, &v);
        assert!((g.text_width - (g.lane_width * 0.85 - g.font_size * 0.2)).abs() < 0.001);
        v.opposite = true;
        assert!(s.geometry(390, 1.0, &v).right);
    }
}

#[cfg(test)]
mod source_policy_tests {
    use super::*;
    #[derive(Deserialize)]
    struct Case {
        name: String,
        style: Style,
        width: f64,
        start: f64,
        end: f64,
        voice: PaintVoice,
        expected_text: String,
        expected_ranges: Vec<Vec<usize>>,
    }
    #[derive(Deserialize)]
    struct SourceProof {
        path: String,
        sha256: String,
    }
    #[derive(Deserialize)]
    struct Cases {
        cases: Vec<Case>,
        sources: Vec<SourceProof>,
    }
    #[test]
    fn production_wrapping_and_unicode_offset_goldens() {
        let cases: Cases =
            serde_json::from_str(include_str!("../test/typography-policy.json")).unwrap();
        use sha2::Digest;
        for source in &cases.sources {
            let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../..")
                .join(&source.path);
            let bytes = std::fs::read(path).expect("golden production source exists");
            assert_eq!(
                format!("{:x}", sha2::Sha256::digest(bytes)),
                source.sha256,
                "policy golden source changed: {}",
                source.path
            );
        }
        assert_eq!(cases.cases.len(), 54);
        let segmenter = icu_segmenter::GraphemeClusterSegmenter::new();
        for c in cases.cases {
            c.voice
                .validate(c.start, c.end)
                .unwrap_or_else(|e| panic!("{} {:?}: {e}", c.name, c.style));
            let (text, words) = wrap(&c.voice, c.style, c.width, |range| {
                segmenter
                    .segment_str(&c.voice.text[range])
                    .count()
                    .saturating_sub(1) as f64
            });
            assert_eq!(
                text, c.expected_text,
                "{} {:?} width{}",
                c.name, c.style, c.width
            );
            assert_eq!(
                words
                    .iter()
                    .map(|w| vec![w.bytes.start, w.bytes.end])
                    .collect::<Vec<_>>(),
                c.expected_ranges,
                "{} {:?} offsets",
                c.name,
                c.style
            );
        }
    }
}

#[cfg(test)]
mod system_font_tests {
    use super::*;

    #[test]
    fn system_file_validation_checks_every_collection_face() {
        let oversized = vec![0; 16_000_001];
        assert_eq!(
            validate_system_font(&oversized).unwrap_err(),
            "System font exceeds the native buffer limit"
        );
        assert_eq!(
            Fonts::default().register(&oversized, &[]).unwrap_err(),
            "Invalid font data"
        );
        let mut bytes = include_bytes!("../tests/fonts/cjk-subset.ttc").to_vec();
        assert!(validate_system_font(&bytes).is_err());
        assert!(validate_system_font(&bytes[..24]).is_err());
        assert!(
            validate_system_font(include_bytes!(
                "../../../ExpoLyrics/assets/fonts/InterDisplay-Regular.otf"
            ))
            .is_err()
        );
        // Test only the family gate and TTC traversal with the two-face fixture.
        // These are deliberately synthetic names, not Apple font data.
        let encode = |s: &str| {
            s.encode_utf16()
                .flat_map(u16::to_be_bytes)
                .collect::<Vec<_>>()
        };
        let old = encode("KineSync CJK Test");
        let new = encode(".SF Synthetic TTC");
        let offsets = bytes
            .windows(old.len())
            .enumerate()
            .filter_map(|(i, w)| (w == old).then_some(i))
            .collect::<Vec<_>>();
        assert!(!offsets.is_empty());
        for i in offsets {
            bytes[i..i + old.len()].copy_from_slice(&new);
        }
        let mut fonts = Fonts::default();
        assert!(fonts.register_system(&bytes, b"malformed").is_err());
        assert!(!fonts.ready);
        fonts.register_system(&bytes, &bytes).unwrap();
        let family = fonts
            .context
            .collection
            .family_by_name("KineSync System")
            .unwrap();
        assert_eq!(family.fonts().len(), 2);
        assert!(fonts.register_system(&bytes, &bytes).is_err());
    }
}
