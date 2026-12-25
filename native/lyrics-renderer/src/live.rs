//! Validated live-track protocol and monotonic anchor state, independent of the platform ABI.
use crate::{Atom, Line, clock};
use serde::{Deserialize, Serialize};
use std::time::Instant;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TrackPacket {
    pub schema: u32,
    /// sRGB highlight and relative surrounding line brightness.
    #[serde(default)]
    pub theme: Option<[u8; 4]>,
    #[serde(default)]
    pub settings: Option<crate::typography::Settings>,
    pub generation: u64,
    pub track_id: String,
    #[serde(default)]
    pub render_epoch: Option<u64>,
    #[serde(default)]
    pub reduce_motion: bool,
    /// Footer credits shown below the last row (`native-lyrics-view.tsx`
    /// footer). Optional so older packets keep parsing unchanged.
    #[serde(default)]
    pub credits: Option<Credits>,
    #[serde(default)]
    pub empty: Option<EmptyState>,
    pub lines: Vec<WireLine>,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct EmptyState {
    pub title: String,
    pub subtitle: String,
}
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Credits {
    #[serde(default)]
    pub songwriters: Vec<String>,
    #[serde(default)]
    pub attribution: Option<Attribution>,
}
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Attribution {
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub community: bool,
    #[serde(default)]
    pub maker: Option<String>,
    #[serde(default)]
    pub uploader: Option<String>,
    #[serde(default)]
    pub maker_url: Option<String>,
    #[serde(default)]
    pub uploader_url: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WireLine {
    #[serde(default)]
    pub paint: Option<crate::typography::PaintVoice>,
    /// Background vocal voices in source display order (Skia `backgrounds`).
    #[serde(default)]
    pub backgrounds: Vec<crate::typography::PaintVoice>,
    pub start: f64,
    pub end: f64,
    /// Package end including background voices. Optional for older packets.
    #[serde(default)]
    pub background_end: Option<f64>,
    pub atoms: Vec<WireAtom>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WireAtom {
    pub text: String,
    pub start: f64,
    pub end: f64,
}
impl TrackPacket {
    pub fn parse(bytes: &[u8]) -> Result<Self, String> {
        if bytes.len() > 2_000_000 {
            return Err("Track packet exceeds 2 MB".into());
        }
        let packet: Self = serde_json::from_slice(bytes).map_err(|e| e.to_string())?;
        // Schema6 payloads gain optional background voices: an additive field
        // that older binaries reject, so ABI8 (not the schema number) is the
        // client-compatibility gate. Old packets parse with no backgrounds.
        if packet.schema != 6
            || packet.theme.is_some_and(|t| !(40..=75).contains(&t[3]))
            || packet
                .settings
                .as_ref()
                .is_some_and(|s| !s.font_scale.is_finite() || !(0.5..=2.0).contains(&s.font_scale))
            || packet.generation == 0
            || packet.render_epoch == Some(0)
            || packet.track_id.is_empty()
            || packet.track_id.len() > 1024
            || (packet.lines.is_empty() != packet.empty.is_some())
            || packet.empty.as_ref().is_some_and(|e| {
                e.title.is_empty()
                    || e.title.len() > 2000
                    || e.subtitle.len() > 2000
                    || e.title.contains('\0')
                    || e.subtitle.contains('\0')
            })
            || packet.lines.len() > 2000
        {
            return Err("Invalid track identity or line count".into());
        }
        if packet
            .credits
            .as_ref()
            .is_some_and(|credits| !crate::credits::valid(credits))
        {
            return Err("Invalid footer credits".into());
        }
        let mut count = 0;
        for line in &packet.lines {
            // Starts may overlap or even be out of source order (duet lines can
            // begin a few milliseconds before the line above them). Display order
            // stays the packet order; active-line lookup is overlap-safe instead.
            if line.end <= line.start
                || !valid_interval(line.start, line.end)
                || line.atoms.is_empty()
            {
                return Err("Invalid line timing".into());
            }
            if let Some(paint) = &line.paint {
                paint.validate(line.start, line.end)?;
            }
            if line.backgrounds.len() > MAX_BACKGROUND_VOICES {
                return Err("Too many background voices".into());
            }
            for background in &line.backgrounds {
                // A background voice owns its own syllable interval, which may
                // extend past the lead end. It stays inside the line's package
                // end apart from the tolerated 1 ms word-end rounding, and it
                // inherits the row's duet alignment instead of overriding it.
                let (first, last) = background.interval();
                background.validate(first, last)?;
                if last > line.background_end.unwrap_or(line.end) + 1.0
                    || line.paint.as_ref().is_some_and(|lead| {
                        lead.duet != background.duet || lead.opposite != background.opposite
                    })
                {
                    return Err("Background voice disagrees with its parent row".into());
                }
            }
            if let Some(background_end) = line.background_end
                && (!valid_interval(line.start, background_end) || background_end < line.end)
            {
                return Err("Invalid background voice end".into());
            }
            for atom in &line.atoms {
                count += 1;
                if !valid_interval(atom.start, atom.end)
                    || atom.text.is_empty()
                    || atom.start < line.start
                    || atom.end > line.end
                {
                    return Err("Invalid atom timing or text".into());
                }
            }
        }
        if count > 50_000 {
            return Err("Too many timed atoms".into());
        }
        Ok(packet)
    }
    pub fn into_lines(self) -> Vec<Line> {
        self.lines
            .into_iter()
            .map(|line| {
                let mut text = String::new();
                let atoms = line
                    .atoms
                    .into_iter()
                    .map(|atom| {
                        let start = text.len();
                        text.push_str(&atom.text);
                        Atom {
                            bytes: start..text.len(),
                            start: atom.start,
                            end: atom.end,
                        }
                    })
                    .collect();
                Line {
                    paint: line.paint,
                    backgrounds: line.backgrounds,
                    text,
                    start: line.start,
                    end: line.end,
                    background_end: line.background_end.unwrap_or(line.end).max(line.end),
                    atoms,
                }
            })
            .collect()
    }
}
/// Skia rows may carry several background voices; bound the retained count.
pub const MAX_BACKGROUND_VOICES: usize = 16;
fn valid_interval(start: f64, end: f64) -> bool {
    start.is_finite() && end.is_finite() && start >= 0.0 && end >= start && end <= 86_400_000.0
}
#[derive(Default)]
pub struct Timeline {
    pub generation: u64,
    pub sequence: u64,
    pub position: f64,
    pub native_ms: f64,
    pub playing: bool,
    pub rate: f64,
    pub anchored: bool,
    // Native input without a timestamp can still project the accepted clock.
    native_clock_sample: Option<(f64, Instant)>,
}
impl Timeline {
    pub fn replace(&mut self, generation: u64) -> bool {
        self.revise(generation, false)
    }
    pub(crate) fn revise(&mut self, generation: u64, retain_anchor: bool) -> bool {
        if generation <= self.generation {
            return false;
        }
        if retain_anchor {
            self.generation = generation;
            self.sequence = 0;
        } else {
            *self = Self {
                generation,
                rate: 1.0,
                ..Self::default()
            };
        }
        true
    }
    #[allow(clippy::too_many_arguments, reason = "Shared native anchor protocol")]
    pub fn anchor(
        &mut self,
        generation: u64,
        sequence: u64,
        position: f64,
        sampled_native_ms: f64,
        now_native_ms: f64,
        playing: bool,
        rate: f64,
    ) -> Result<bool, String> {
        if generation != self.generation || sequence <= self.sequence {
            return Ok(false);
        }
        if !position.is_finite()
            || position < 0.0
            || !sampled_native_ms.is_finite()
            || sampled_native_ms < 0.0
            || !now_native_ms.is_finite()
            || sampled_native_ms > now_native_ms + 100.0
            || !rate.is_finite()
            || !(0.0..=4.0).contains(&rate)
        {
            return Err("Invalid playback anchor".into());
        }
        self.sequence = sequence;
        self.position = position;
        self.native_ms = sampled_native_ms;
        self.playing = playing;
        self.rate = rate;
        self.anchored = true;
        self.native_clock_sample = Some((now_native_ms, Instant::now()));
        Ok(true)
    }

    pub(crate) fn position_at_input(&self) -> f64 {
        self.native_clock_sample
            .map_or(self.position, |(native_ms, sampled)| {
                self.position(native_ms + sampled.elapsed().as_secs_f64() * 1000.0)
            })
    }
    pub fn position(&self, now_native_ms: f64) -> f64 {
        clock(
            self.position,
            self.native_ms,
            now_native_ms,
            self.playing,
            self.rate,
        )
    }
}
/// Keep a future display target, refresh after worker/acquisition stalls.
pub fn frame_clock(target_ms: f64, sampled_ms: f64, elapsed_ms: f64) -> f64 {
    target_ms.max(sampled_ms + elapsed_ms)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn stalled_acquisition_uses_fresh_clock_and_pause_seek_resume() {
        assert_eq!(frame_clock(1008.0, 1000.0, 2.0), 1008.0);
        assert_eq!(frame_clock(1008.0, 1000.0, 40.0), 1040.0);
        let mut t = Timeline::default();
        t.replace(1);
        t.anchor(1, 1, 500.0, 1000.0, 1000.0, true, 1.0).unwrap();
        assert_eq!(t.position(frame_clock(1008.0, 1000.0, 40.0)), 540.0);
        t.anchor(1, 2, 540.0, 1040.0, 1040.0, false, 1.0).unwrap();
        assert_eq!(t.position(frame_clock(1048.0, 1040.0, 100.0)), 540.0);
        t.anchor(1, 3, 20.0, 1140.0, 1140.0, true, 2.0).unwrap();
        assert_eq!(t.position(frame_clock(1148.0, 1140.0, 40.0)), 100.0);
    }
    #[test]
    fn display_target_projects_independently_of_worker_sample_time() {
        let mut t = Timeline::default();
        t.replace(1);
        t.anchor(1, 1, 2000.0, 10000.0, 10003.0, true, 0.5).unwrap();
        assert_eq!(t.position(10008.0), 2004.0); // display target
        assert_eq!(t.position(10003.0), 2001.5); // actual worker sample
        t.anchor(1, 2, 2004.0, 10008.0, 10010.0, false, 0.5)
            .unwrap();
        assert_eq!(t.position(20000.0), 2004.0);
        t.anchor(1, 3, 2004.0, 20000.0, 20000.0, true, 1.5).unwrap();
        assert_eq!(t.position(20008.0), 2016.0);
    }
    #[test]
    fn stale_track_and_anchor_pause_seek_rate() {
        let mut t = Timeline::default();
        assert!(t.replace(2));
        assert!(!t.replace(1));
        assert!(t.anchor(2, 1, 500.0, 1000.0, 1010.0, true, 2.0).unwrap());
        assert_eq!(t.position(1100.0), 700.0);
        assert!(!t.anchor(1, 99, 0.0, 1000.0, 1100.0, true, 1.0).unwrap());
        assert!(!t.anchor(2, 1, 0.0, 1000.0, 1100.0, true, 1.0).unwrap());
        assert!(t.anchor(2, 2, 40.0, 1100.0, 1100.0, false, 1.0).unwrap());
        assert_eq!(t.position(5000.0), 40.0);
        assert!(t.replace(3));
        assert!(!t.anchored);
        assert!(t.anchor(3, 1, 0.0, f64::NAN, 0.0, true, 1.0).is_err());
    }

    #[test]
    fn content_and_motion_revisions_keep_playing_and_paused_anchors() {
        let mut timeline = Timeline::default();
        assert!(timeline.replace(1));
        assert!(
            timeline
                .anchor(1, 1, 300.0, 1000.0, 1000.0, true, 1.5)
                .unwrap()
        );
        assert!(timeline.revise(2, true));
        assert!(timeline.anchored);
        assert_eq!(timeline.position(1100.0), 450.0);
        assert!(
            !timeline
                .anchor(1, 2, 0.0, 1100.0, 1100.0, true, 1.0)
                .unwrap()
        );
        assert!(
            timeline
                .anchor(2, 3, 450.0, 1100.0, 1100.0, false, 1.5)
                .unwrap()
        );
        assert!(timeline.revise(3, true));
        assert_eq!(timeline.position(5000.0), 450.0);
        assert!(!timeline.playing);
        assert!(!timeline.revise(2, false));
        assert!(timeline.revise(4, false));
        assert!(!timeline.anchored);
    }

    #[test]
    fn transition_fields_are_optional_on_schema_six() {
        let packet = r#"{"schema":6,"generation":1,"track_id":"song","lines":[],"empty":{"title":"No lyrics","subtitle":""}}"#;
        let old = TrackPacket::parse(packet.as_bytes()).unwrap();
        assert_eq!(old.render_epoch, None);
        assert!(!old.reduce_motion);
        let enhanced = packet.replace(
            r#""lines":[],"#,
            r#""render_epoch":42,"reduce_motion":true,"lines":[],"#,
        );
        let current = TrackPacket::parse(enhanced.as_bytes()).unwrap();
        assert_eq!(current.render_epoch, Some(42));
        assert!(current.reduce_motion);
        assert!(TrackPacket::parse(enhanced.replace(":42", ":0").as_bytes()).is_err());
    }
    #[test]
    fn empty_packets_are_explicit_bounded_and_cannot_hide_timed_rows() {
        let packet = br#"{"schema":6,"generation":1,"track_id":"empty","lines":[],"empty":{"title":"This song is an instrumental","subtitle":"Source: unavailable"}}"#;
        let parsed = TrackPacket::parse(packet).unwrap();
        assert!(parsed.lines.is_empty());
        assert_eq!(parsed.empty.unwrap().title, "This song is an instrumental");
        let no_state = br#"{"schema":6,"generation":1,"track_id":"empty","lines":[]}"#;
        assert!(TrackPacket::parse(no_state).is_err());
        let mut value: serde_json::Value = serde_json::from_slice(packet).unwrap();
        value["lines"] =
            serde_json::json!([{"start":0,"end":100,"atoms":[{"text":"a","start":0,"end":100}]}]);
        assert!(TrackPacket::parse(&serde_json::to_vec(&value).unwrap()).is_err());
        value["lines"] = serde_json::json!([]);
        value["empty"]["subtitle"] = "x".repeat(2001).into();
        assert!(TrackPacket::parse(&serde_json::to_vec(&value).unwrap()).is_err());
    }

    #[test]
    fn live_korean_byte_ranges_and_invalid_payload() {
        let packet = br#"{"schema":6,"generation":1,"track_id":"live","lines":[{"start":0,"end":100,"atoms":[{"text":"a ","start":0,"end":40},{"text":"b","start":40,"end":100}]}]}"#;
        let lines = TrackPacket::parse(packet).unwrap().into_lines();
        assert_eq!(lines[0].text, "a b");
        assert_eq!(lines[0].atoms[1].bytes, 2..3);
        assert!(TrackPacket::parse(b"{}").is_err());
        assert!(TrackPacket::parse(&vec![b' '; 2_000_001]).is_err());
        let unicode = String::from_utf8(packet.to_vec())
            .unwrap()
            .replace("a ", "뒤 ");
        let lines = TrackPacket::parse(unicode.as_bytes()).unwrap().into_lines();
        assert_eq!(lines[0].atoms[1].bytes, 4..5);
    }
    #[test]
    fn overlapping_duet_starts_and_background_tails_parse_in_source_order() {
        // `promise` by slayr: the second duet line starts 2 ms before the first.
        let packet = br#"{"schema":6,"generation":1,"track_id":"duet","lines":[
            {"start":1000,"end":4000,"atoms":[{"text":"a","start":1000,"end":4000}]},
            {"start":998,"end":4200,"atoms":[{"text":"b","start":998,"end":4200}]},
            {"start":5000,"end":6000,"background_end":9000,"atoms":[{"text":"c","start":5000,"end":6000}]}]}"#;
        let lines = TrackPacket::parse(packet).unwrap().into_lines();
        assert_eq!((lines[0].start, lines[1].start), (1000.0, 998.0));
        assert_eq!(lines[2].background_end, 9000.0);
        assert_eq!(lines[0].text, "a");
        let invalid = String::from_utf8(packet.to_vec())
            .unwrap()
            .replace("\"background_end\":9000", "\"background_end\":5000");
        assert!(TrackPacket::parse(invalid.as_bytes()).is_err());
    }

    #[test]
    fn background_voice_end_must_cover_its_words() {
        let stale = br#"{"schema":6,"generation":1,"track_id":"modeled-bg-tail","lines":[
            {"start":1000,"end":2000,"background_end":4000,
             "atoms":[{"text":"main","start":1000,"end":2000}],
             "backgrounds":[{"start":2000,"end":3800,"text":"echo tail",
               "words":[
                 {"text":"echo","offset":0,"start":2000,"end":3000,"joined":false,"gap_after":true,
                  "group":null,"graphemes":["e","c","h","o"]},
                 {"text":"tail","offset":5,"start":3000,"end":4000,"joined":false,"gap_after":false,
                  "group":null,"graphemes":["t","a","i","l"]}
               ],"cjk_breaks":[],"opposite":false,"duet":false}]}]}"#;
        assert_eq!(
            TrackPacket::parse(stale).err().as_deref(),
            Some("Invalid prepared word text, grapheme mapping or timing")
        );

        let mut corrected: serde_json::Value = serde_json::from_slice(stale).unwrap();
        corrected["lines"][0]["backgrounds"][0]["end"] = 4000.into();
        let packet = TrackPacket::parse(&serde_json::to_vec(&corrected).unwrap()).unwrap();
        let line = &packet.lines[0];
        assert_eq!(line.end, 2000.0);
        assert_eq!(line.background_end, Some(4000.0));
        assert_eq!(line.backgrounds[0].interval(), (2000.0, 4000.0));
        assert_eq!(line.backgrounds[0].words[1].end, 4000.0);
    }
}
