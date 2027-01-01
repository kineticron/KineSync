//! Live glyph atlas using `skrifa` analytical non-zero winding rasterization.
//! Interlude dots are drawn as circles in the same pass.
//! Unsupported glyphs, clips, paints, or atlas overflow fall back to whole-scene Vello.

use std::collections::HashMap;
use std::time::Instant;

use skrifa::MetadataProvider;
use skrifa::instance::{LocationRef, Size};
use skrifa::outline::{DrawSettings, OutlinePen};
use skrifa::{FontRef, GlyphId, Tag};
use wgpu::util::{BufferInitDescriptor, DeviceExt};
use wgpu::{
    AddressMode, BindGroup, BindGroupDescriptor, BindGroupEntry, BindGroupLayoutDescriptor,
    BindGroupLayoutEntry, BindingResource, BindingType, BlendState, Buffer, BufferBinding,
    BufferBindingType, BufferDescriptor, BufferSize, BufferUsages, Color, ColorTargetState,
    ColorWrites, CommandEncoder, Device, Extent3d, FilterMode, FragmentState, LoadOp, Operations,
    Origin3d, PipelineLayoutDescriptor, PrimitiveState, Queue, RenderPassColorAttachment,
    RenderPassDescriptor, RenderPipeline, RenderPipelineDescriptor, SamplerBindingType,
    SamplerDescriptor, ShaderModuleDescriptor, ShaderSource, ShaderStages, StoreOp,
    TexelCopyBufferLayout, TexelCopyTextureInfo, Texture, TextureAspect, TextureDescriptor,
    TextureDimension, TextureFormat, TextureUsages, TextureView, TextureViewDescriptor,
    TextureViewDimension, VertexAttribute, VertexBufferLayout, VertexFormat, VertexState,
    VertexStepMode,
};

pub(crate) const ATLAS_SIZE: u32 = 2048;
const ATLAS_PAD: u32 = 1;
const MAX_INSTANCES: usize = 16_384;
const SHADER_ATLAS: &str = include_str!("atlas_text.wgsl");
const SHADER_UNPREMUL: &str = r#"
@group(0) @binding(0) var premul_src: texture_2d<f32>;
@group(0) @binding(1) var sharp_dst: texture_storage_2d<rgba8unorm, write>;

// The changed pixels. The source strip starts at its top row, and a full repaint starts at 0.
@group(0) @binding(2) var<uniform> area: vec4<u32>;

@compute @workgroup_size(8, 8)
fn unpremul_to_sharp(@builtin(global_invocation_id) id: vec3<u32>) {
    let gid = id.xy + area.xy;
    let size = textureDimensions(sharp_dst);
    if any(gid >= min(size, area.zw)) {
        return;
    }
    let p = textureLoad(premul_src, gid - vec2<u32>(0u, area.y), 0);
    let rgb = select(vec3<f32>(0.0), clamp(p.rgb / p.a, vec3<f32>(0.0), vec3<f32>(1.0)), p.a > 1e-6);
    textureStore(sharp_dst, gid, vec4<f32>(rgb, clamp(p.a, 0.0, 1.0)));
}
"#;

const SHADER_GROUP_COMPOSITE: &str = r#"
struct GroupUniform {
    viewport: vec2<f32>,
    alpha: f32,
    _pad: f32,
    bounds: vec4<f32>,
    xform_0: vec4<f32>, // (a, c, tx, 0)
    xform_1: vec4<f32>, // (b, d, ty, 0)
}
@group(0) @binding(0) var<uniform> gu: GroupUniform;
@group(0) @binding(1) var group_tex: texture_2d<f32>;

@vertex
fn vs_group(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4<f32> {
    var corners = array<vec2<f32>, 6>(
        vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 0.0), vec2<f32>(0.0, 1.0),
        vec2<f32>(1.0, 0.0), vec2<f32>(1.0, 1.0), vec2<f32>(0.0, 1.0),
    );
    let c = corners[vid];
    let lx = mix(gu.bounds.x, gu.bounds.z, c.x);
    let ly = mix(gu.bounds.y, gu.bounds.w, c.y);
    let sx = gu.xform_0.x * lx + gu.xform_0.y * ly + gu.xform_0.z;
    let sy = gu.xform_1.x * lx + gu.xform_1.y * ly + gu.xform_1.z;
    let ndc = vec2<f32>(sx / gu.viewport.x * 2.0 - 1.0, 1.0 - sy / gu.viewport.y * 2.0);
    return vec4<f32>(ndc, 0.0, 1.0);
}

@fragment
fn fs_group(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
    let coord = vec2<i32>(floor(pos.xy));
    let dims = vec2<i32>(textureDimensions(group_tex));
    if any(coord < vec2<i32>(0)) || any(coord >= dims) {
        return vec4<f32>(0.0);
    }
    return textureLoad(group_tex, coord, 0) * gu.alpha;
}
"#;

fn valid_rect(r: [f32; 4]) -> bool {
    r.iter().all(|v| v.is_finite()) && r[2] > r[0] && r[3] > r[1]
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GlyphEncodeMode {
    White = 0,
    EncodedAppearance = 1,
    InactiveRed = 2,
}

impl GlyphEncodeMode {
    fn as_f32(self) -> f32 {
        match self {
            Self::White => 0.0,
            Self::EncodedAppearance => 1.0,
            Self::InactiveRed => 2.0,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FallbackReason {
    Disabled,
    UnsupportedContent,
    UnsupportedClip,
    ColorGlyph,
    MissingGlyph,
    InvalidFont,
    AtlasOverflow,
    InstanceOverflow,
}

impl FallbackReason {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Disabled => "atlas_disabled",
            Self::UnsupportedContent => "unsupported_content",
            Self::UnsupportedClip => "unsupported_clip",
            Self::ColorGlyph => "color_glyph",
            Self::MissingGlyph => "missing_glyph",
            Self::InvalidFont => "invalid_font",
            Self::AtlasOverflow => "atlas_overflow",
            Self::InstanceOverflow => "instance_overflow",
        }
    }
}

/// Transformed clip/opacity layer matching `scene.push_layer(..., alpha, transform, &bounds)`.
#[derive(Clone, Copy, Debug)]
pub struct AtlasGroup {
    pub alpha: f32,
    /// Local-space `[x0, y0, x1, y1]` group clip bounds.
    pub bounds: [f32; 4],
    /// Full 2D affine `[a, b, c, d, e, f]` mapping group-local coords to surface pixels.
    pub transform: [f32; 6],
}

/// Exact glyph draw record emitted directly from `TrackScene` without re-layout.
#[derive(Clone)]
pub struct AtlasGlyph {
    pub font: parley::FontData,
    pub font_size: f32,
    pub coords: Vec<i16>,
    pub glyph_id: u32,
    pub x: f32,
    pub y: f32,
    /// Full 2D affine `[a, b, c, d, e, f]` mapping glyph-local coords to surface pixels.
    pub transform: [f32; 6],
    /// Linear gradient endpoints in glyph-local x coordinates.
    pub grad_x0: f32,
    pub grad_x1: f32,
    /// Linear (pre-sRGB) encoded channel values at stop 0 (bright) and stop 1 (dark).
    pub bright_alpha: f32,
    pub dark_alpha: f32,
    pub glow_bright_near: f32,
    pub glow_bright_far: f32,
    pub glow_dark_near: f32,
    pub glow_dark_far: f32,
    /// Optional local-space rectangular clip `[x0, y0, x1, y1]`.
    pub clip_rect: Option<[f32; 4]>,
    pub mode: GlyphEncodeMode,
    /// `0` = ungrouped (drawn directly to `premul_tex`); `>= 1` = index `group_id - 1` into `AtlasFrame::groups`.
    pub group_id: u32,
}

/// A filled circle with a soft shadow, painted below every glyph. Sizes are before `scale`.
#[derive(Clone, Copy, Debug)]
pub struct AtlasDot {
    /// Surface pixels.
    pub center: [f32; 2],
    pub scale: f32,
    pub radius: f32,
    pub sigma: f32,
    pub fill: f32,
    pub shadow: f32,
    /// Of the circle and its shadow together.
    pub opacity: f32,
}

/// Per-frame ordered atlas draw list plus instrumentation and fallback flag.
#[derive(Default)]
pub struct AtlasFrame {
    pub band: (f32, f32),
    pub dots: Vec<AtlasDot>,
    pub glyphs: Vec<AtlasGlyph>,
    pub groups: Vec<AtlasGroup>,
    pub clip_count: usize,
    pub fallback_reason: Option<FallbackReason>,
}

impl AtlasFrame {
    pub fn mark_fallback(&mut self, reason: FallbackReason) {
        if self.fallback_reason.is_none() {
            self.fallback_reason = Some(reason);
        }
    }

    pub fn glyph_count(&self) -> usize {
        self.glyphs.len()
    }
}

/// Statistics returned from `Gpu::render_appearance_atlas`.
pub struct AtlasRenderStats {
    pub frame: crate::gpu::FrameStats,
    pub used_atlas: bool,
    pub fallback_reason: Option<FallbackReason>,
    pub glyph_count: usize,
    pub clip_count: usize,
    pub overlap_pairs: usize,
    pub draw_count: usize,
    pub new_glyph_uploads: usize,
    pub atlas_prep_ms: f64,
}

#[derive(Clone, PartialEq, Eq, Hash)]
struct GlyphKey {
    blob_id: u64,
    font_index: u32,
    font_size_bits: u32,
    glyph_id: u32,
    coords: Vec<i16>,
}

#[derive(Clone, Copy)]
struct AtlasEntry {
    uv_origin: [f32; 2],
    uv_size: [f32; 2],
    bearing_x: f32,
    bearing_y: f32,
    width: f32,
    height: f32,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub(crate) struct GlyphInstance {
    dst_origin: [f32; 2],
    dst_size: [f32; 2],
    uv_origin: [f32; 2],
    uv_size: [f32; 2],
    xform_0: [f32; 3],
    xform_1: [f32; 3],
    grad_params: [f32; 4],
    glow_params: [f32; 4],
    clip_rect: [f32; 4],
    mode: f32,
}

impl GlyphInstance {
    fn screen_bounds(&self) -> [f32; 4] {
        let [lx, ly] = self.dst_origin;
        let [w, h] = self.dst_size;
        let corners = [(lx, ly), (lx + w, ly), (lx, ly + h), (lx + w, ly + h)];
        let (mut min_x, mut min_y) = (f32::INFINITY, f32::INFINITY);
        let (mut max_x, mut max_y) = (f32::NEG_INFINITY, f32::NEG_INFINITY);
        for (x, y) in corners {
            let sx = self.xform_0[0] * x + self.xform_0[1] * y + self.xform_0[2];
            let sy = self.xform_1[0] * x + self.xform_1[1] * y + self.xform_1[2];
            min_x = min_x.min(sx);
            min_y = min_y.min(sy);
            max_x = max_x.max(sx);
            max_y = max_y.max(sy);
        }
        [min_x, min_y, max_x, max_y]
    }
}

fn dot_instance(dot: &AtlasDot) -> GlyphInstance {
    // Vello paints its blurred rectangle up to 2.5 sigma outside the edge.
    let reach = if dot.shadow > 0.0 {
        2.5 * dot.sigma
    } else {
        1.0 / dot.scale
    };
    let half = dot.radius + reach;
    GlyphInstance {
        dst_origin: [-half; 2],
        dst_size: [2.0 * half; 2],
        uv_origin: [0.0; 2],
        uv_size: [0.0; 2],
        xform_0: [dot.scale, 0.0, dot.center[0]],
        xform_1: [0.0, dot.scale, dot.center[1]],
        grad_params: [dot.radius, dot.sigma, dot.fill, dot.shadow],
        glow_params: [dot.opacity, 0.0, 0.0, 0.0],
        clip_rect: [0.0; 4],
        mode: 3.0,
    }
}

/// Glyphs replace what lies under them, so dots must not show through text. Glow
/// beyond 1.25 sigma is at most 2.5 percent and can hide under text unseen.
fn touches(dots: &[AtlasDot], text: &[GlyphInstance]) -> bool {
    dots.iter().filter(|dot| dot.opacity > 0.0).any(|dot| {
        let glow = if dot.shadow > 0.0 {
            1.25 * dot.sigma
        } else {
            0.0
        };
        let reach = (dot.radius + glow) * dot.scale;
        let [x, y] = dot.center;
        text.iter().any(|glyph| {
            let b = glyph.screen_bounds();
            b[0] < x + reach && b[2] > x - reach && b[1] < y + reach && b[3] > y - reach
        })
    })
}

fn instances_as_bytes(insts: &[GlyphInstance]) -> &[u8] {
    // SAFETY: `GlyphInstance` is `#[repr(C)]` POD of `f32`s with no internal padding.
    unsafe { std::slice::from_raw_parts(insts.as_ptr().cast::<u8>(), std::mem::size_of_val(insts)) }
}

fn f32s_as_bytes(vals: &[f32]) -> &[u8] {
    // SAFETY: `f32` is POD with no padding.
    unsafe { std::slice::from_raw_parts(vals.as_ptr().cast::<u8>(), std::mem::size_of_val(vals)) }
}

/// Rows of the reusable strip. Taller changes repaint the whole surface.
pub(crate) const STRIP_ROWS: u32 = 384;

/// Where the changed area sits in the globals buffer, a uniform offset every device allows.
const AREA_AT: u64 = 256;
/// After the globals and the changed area: one block per run, then the instances.
const RUNS_AT: u64 = 512;
const RUN_BLOCK: u64 = 256;
const MAX_RUNS: usize = 1024;

pub(crate) fn region_bytes(v: [u32; 4]) -> [u8; 16] {
    std::array::from_fn(|i| v[i / 4].to_le_bytes()[i % 4])
}

fn overlap(a: [u32; 4], b: [u32; 4]) -> Option<[u32; 4]> {
    let r = [
        a[0].max(b[0]),
        a[1].max(b[1]),
        a[2].min(b[2]),
        a[3].min(b[3]),
    ];
    (r[0] < r[2] && r[1] < r[3]).then_some(r)
}

/// What has to be painted again to turn `old` into `new`.
pub(crate) enum Change {
    Nothing,
    Area([u32; 4]),
    Everything,
}

pub(crate) fn change(old: &PreparedAtlas, new: &PreparedAtlas, width: u32, height: u32) -> Change {
    let same_shape = old.refills == new.refills
        && old.instances.len() == new.instances.len()
        && old.runs.len() == new.runs.len()
        && old
            .runs
            .iter()
            .zip(&new.runs)
            .all(|(a, b)| a.1 == b.1 && (a.0 == 0) == (b.0 == 0));
    if !same_shape {
        return Change::Everything;
    }
    let mut area: Option<[u32; 4]> = None;
    let mut add = |insts: [&[GlyphInstance]; 2]| {
        for r in insts.into_iter().filter_map(|i| ink_rect(i, width, height)) {
            area = Some(area.map_or(r, |a| {
                [
                    a[0].min(r[0]),
                    a[1].min(r[1]),
                    a[2].max(r[2]),
                    a[3].max(r[3]),
                ]
            }));
        }
    };
    for ((old_gid, range), (new_gid, _)) in old.runs.iter().zip(&new.runs) {
        let range = range.start as usize..range.end as usize;
        let (a, b) = (&old.instances[range.clone()], &new.instances[range]);
        if *old_gid > 0 {
            let (g, h) = (
                old.groups[*old_gid as usize - 1],
                new.groups[*new_gid as usize - 1],
            );
            if g.alpha != h.alpha
                || g.bounds != h.bounds
                || g.transform != h.transform
                || instances_as_bytes(a) != instances_as_bytes(b)
            {
                add([a, b]);
            }
            continue;
        }
        for (a, b) in a.chunks(1).zip(b.chunks(1)) {
            if instances_as_bytes(a) != instances_as_bytes(b) {
                add([a, b]);
            }
        }
    }
    match area {
        None => Change::Nothing,
        Some(a) if a[3] - a[1] <= STRIP_ROWS => Change::Area(a),
        Some(_) => Change::Everything,
    }
}

/// Whole-pixel box around the ink of `insts` inside the viewport.
fn ink_rect(insts: &[GlyphInstance], width: u32, height: u32) -> Option<[u32; 4]> {
    let mut all = [
        f32::INFINITY,
        f32::INFINITY,
        f32::NEG_INFINITY,
        f32::NEG_INFINITY,
    ];
    for b in insts.iter().map(GlyphInstance::screen_bounds) {
        all = [
            all[0].min(b[0]),
            all[1].min(b[1]),
            all[2].max(b[2]),
            all[3].max(b[3]),
        ];
    }
    // Float casts saturate, so off-screen edges clamp to the viewport.
    let r = [
        all[0].floor() as u32,
        all[1].floor() as u32,
        (all[2].ceil() as u32).min(width),
        (all[3].ceil() as u32).min(height),
    ];
    (r[0] < r[2] && r[1] < r[3]).then_some(r)
}

/// Counts overlapping screen-space quad pairs among ordered instances (instrumentation).
pub(crate) fn count_screen_overlaps(insts: &[GlyphInstance]) -> usize {
    let bounds: Vec<[f32; 4]> = insts.iter().map(GlyphInstance::screen_bounds).collect();
    let mut pairs = 0usize;
    for i in 0..bounds.len() {
        let a = bounds[i];
        if a[2] <= a[0] || a[3] <= a[1] {
            continue;
        }
        for b in &bounds[(i + 1)..] {
            if b[2] <= b[0] || b[3] <= b[1] {
                continue;
            }
            if a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1] {
                pairs += 1;
            }
        }
    }
    pairs
}

/// Simple deterministic shelf allocator with explicit overflow signaling.
struct ShelfPacker {
    size: u32,
    cursor_x: u32,
    cursor_y: u32,
    shelf_h: u32,
}

impl ShelfPacker {
    fn new(size: u32) -> Self {
        Self {
            size,
            cursor_x: 0,
            cursor_y: 0,
            shelf_h: 0,
        }
    }

    fn allocate(&mut self, w: u32, h: u32) -> Option<(u32, u32)> {
        if w == 0 || h == 0 || w > self.size || h > self.size {
            return None;
        }
        if self.cursor_x.checked_add(w).is_none_or(|x| x > self.size) {
            self.cursor_x = 0;
            self.cursor_y = self.cursor_y.checked_add(self.shelf_h)?;
            self.shelf_h = 0;
        }
        if self.cursor_y.checked_add(h).is_none_or(|y| y > self.size) {
            return None;
        }
        let pos = (self.cursor_x, self.cursor_y);
        self.cursor_x += w;
        self.shelf_h = self.shelf_h.max(h);
        Some(pos)
    }
}

/// Collected contour edge segment in glyph pixel coordinates (Y-down).
#[derive(Clone, Copy)]
struct Seg {
    x0: f32,
    y0: f32,
    x1: f32,
    y1: f32,
}

/// `skrifa::outline::OutlinePen` flattening curves into Y-down line segments.
struct FlatPen {
    segs: Vec<Seg>,
    start: (f32, f32),
    cur: (f32, f32),
}

impl FlatPen {
    fn new() -> Self {
        Self {
            segs: Vec::new(),
            start: (0.0, 0.0),
            cur: (0.0, 0.0),
        }
    }

    fn push_line(&mut self, x1: f32, y1: f32) {
        let (x0, y0) = self.cur;
        if (x1 - x0).abs() > 1e-6 || (y1 - y0).abs() > 1e-6 {
            self.segs.push(Seg { x0, y0, x1, y1 });
        }
        self.cur = (x1, y1);
    }
}

impl OutlinePen for FlatPen {
    fn move_to(&mut self, x: f32, y: f32) {
        // Flip Y from font coordinates (Y-up) to bitmap/screen coordinates (Y-down).
        let p = (x, -y);
        self.start = p;
        self.cur = p;
    }

    fn line_to(&mut self, x: f32, y: f32) {
        self.push_line(x, -y);
    }

    fn quad_to(&mut self, cx0: f32, cy0: f32, x: f32, y: f32) {
        let (x0, y0) = self.cur;
        let (cx, cy) = (cx0, -cy0);
        let (x2, y2) = (x, -y);
        let dx = x0 - 2.0 * cx + x2;
        let dy = y0 - 2.0 * cy + y2;
        let dist = (dx * dx + dy * dy).sqrt();
        let steps = ((dist * 2.0).sqrt().ceil() as usize).clamp(4, 32);
        for i in 1..=steps {
            let t = i as f32 / steps as f32;
            let mt = 1.0 - t;
            let px = mt * mt * x0 + 2.0 * mt * t * cx + t * t * x2;
            let py = mt * mt * y0 + 2.0 * mt * t * cy + t * t * y2;
            self.push_line(px, py);
        }
    }

    fn curve_to(&mut self, cx0: f32, cy0: f32, cx1: f32, cy1: f32, x: f32, y: f32) {
        let (x0, y0) = self.cur;
        let (c0x, c0y) = (cx0, -cy0);
        let (c1x, c1y) = (cx1, -cy1);
        let (x3, y3) = (x, -y);
        let d0 = (x0 - 2.0 * c0x + c1x).hypot(y0 - 2.0 * c0y + c1y);
        let d1 = (c0x - 2.0 * c1x + x3).hypot(c0y - 2.0 * c1y + y3);
        let steps = ((d0.max(d1) * 2.0).sqrt().ceil() as usize).clamp(4, 48);
        for i in 1..=steps {
            let t = i as f32 / steps as f32;
            let mt = 1.0 - t;
            let px = mt * mt * mt * x0
                + 3.0 * mt * mt * t * c0x
                + 3.0 * mt * t * t * c1x
                + t * t * t * x3;
            let py = mt * mt * mt * y0
                + 3.0 * mt * mt * t * c0y
                + 3.0 * mt * t * t * c1y
                + t * t * t * y3;
            self.push_line(px, py);
        }
    }

    fn close(&mut self) {
        self.push_line(self.start.0, self.start.1);
    }
}

struct RasterBitmap {
    width: u32,
    height: u32,
    bearing_x: i32,
    bearing_y: i32,
    data: Vec<u8>,
}

/// Checks if a font contains color tables that require whole-scene Vello fallback.
fn font_has_color_glyph_tables(font: &FontRef<'_>) -> bool {
    font.table_data(Tag::new(b"COLR")).is_some()
        || font.table_data(Tag::new(b"CBDT")).is_some()
        || font.table_data(Tag::new(b"sbix")).is_some()
        || font.table_data(Tag::new(b"SVG ")).is_some()
}

/// Whether a glyph is one circle, to within one percent of its radius.
pub(crate) fn is_round(font: &parley::FontData, size: f32, glyph: u32) -> bool {
    let mut pen = FlatPen::new();
    let drawn = FontRef::from_index(font.data.as_ref(), font.index)
        .ok()
        .and_then(|font| font.outline_glyphs().get(GlyphId::new(glyph)))
        .is_some_and(|outline| {
            let settings = DrawSettings::unhinted(Size::new(size), LocationRef::default());
            outline.draw(settings, &mut pen).is_ok()
        });
    let (mut low, mut high) = ([f32::INFINITY; 2], [f32::NEG_INFINITY; 2]);
    for s in &pen.segs {
        low = [low[0].min(s.x0), low[1].min(s.y0)];
        high = [high[0].max(s.x0), high[1].max(s.y0)];
    }
    let center = [(low[0] + high[0]) * 0.5, (low[1] + high[1]) * 0.5];
    let radius = (high[0] - low[0] + high[1] - low[1]) * 0.25;
    drawn
        && radius > 0.0
        && pen.segs.iter().all(|s| {
            let distance = (s.x0 - center[0]).hypot(s.y0 - center[1]);
            (distance - radius).abs() <= radius * 0.01
        })
}

/// Rasterizes a single glyph outline using analytical non-zero winding coverage (R8Unorm).
/// Returns `Ok(None)` for valid empty/whitespace glyphs (advance only, no bitmap).
fn rasterize_glyph(
    font_data: &[u8],
    font_index: u32,
    font_size: f32,
    coords: &[i16],
    glyph_id: u32,
) -> Result<Option<RasterBitmap>, FallbackReason> {
    if !font_size.is_finite() || font_size <= 0.0 || font_size > 1024.0 {
        return Err(FallbackReason::InvalidFont);
    }
    if glyph_id == 0 {
        return Err(FallbackReason::MissingGlyph);
    }
    let font =
        FontRef::from_index(font_data, font_index).map_err(|_| FallbackReason::InvalidFont)?;
    if font_has_color_glyph_tables(&font) {
        return Err(FallbackReason::ColorGlyph);
    }
    let gid_u16 = u16::try_from(glyph_id).map_err(|_| FallbackReason::MissingGlyph)?;
    let outlines = font.outline_glyphs();
    let Some(outline) = outlines.get(GlyphId::from(gid_u16)) else {
        return Err(FallbackReason::MissingGlyph);
    };
    let f2dot14: Vec<skrifa::prelude::NormalizedCoord> = coords
        .iter()
        .copied()
        .map(skrifa::prelude::NormalizedCoord::from_bits)
        .collect();
    let loc = LocationRef::new(&f2dot14);
    let settings = DrawSettings::unhinted(Size::new(font_size), loc);
    let mut pen = FlatPen::new();
    if outline.draw(settings, &mut pen).is_err() {
        return Err(FallbackReason::MissingGlyph);
    }
    if pen.segs.is_empty() {
        return Ok(None);
    }

    let (mut min_x, mut min_y) = (f32::INFINITY, f32::INFINITY);
    let (mut max_x, mut max_y) = (f32::NEG_INFINITY, f32::NEG_INFINITY);
    for s in &pen.segs {
        min_x = min_x.min(s.x0).min(s.x1);
        max_x = max_x.max(s.x0).max(s.x1);
        min_y = min_y.min(s.y0).min(s.y1);
        max_y = max_y.max(s.y0).max(s.y1);
    }
    if !min_x.is_finite() || !min_y.is_finite() || max_x <= min_x || max_y <= min_y {
        return Ok(None);
    }
    let x0 = min_x.floor() as i32;
    let y0 = min_y.floor() as i32;
    let x1 = max_x.ceil() as i32;
    let y1 = max_y.ceil() as i32;
    let width = (x1 - x0).max(0) as u32;
    let height = (y1 - y0).max(0) as u32;
    if width == 0 || height == 0 {
        return Ok(None);
    }
    if width > ATLAS_SIZE - ATLAS_PAD * 2 || height > ATLAS_SIZE - ATLAS_PAD * 2 {
        return Err(FallbackReason::AtlasOverflow);
    }

    // Analytical scanline non-zero winding coverage (exact signed trapezoidal area).
    let w = width as usize;
    let h = height as usize;
    let mut data = vec![0u8; w * h];
    let mut area = vec![0.0_f32; w + 1];
    let mut cover = vec![0.0_f32; w + 1];

    for row in 0..h {
        let ry0 = (y0 + row as i32) as f32;
        let ry1 = ry0 + 1.0;
        area.fill(0.0);
        cover.fill(0.0);

        for s in &pen.segs {
            if (s.y1 - s.y0).abs() <= 1e-7 {
                continue;
            }
            let (dir, sy0, sx0, sy1, sx1) = if s.y0 < s.y1 {
                (1.0_f32, s.y0, s.x0, s.y1, s.x1)
            } else {
                (-1.0_f32, s.y1, s.x1, s.y0, s.x0)
            };
            if sy1 <= ry0 || sy0 >= ry1 {
                continue;
            }
            let inv_dy = 1.0 / (sy1 - sy0);
            let cy0 = sy0.max(ry0);
            let cy1 = sy1.min(ry1);
            let cx0 = sx0 + (cy0 - sy0) * (sx1 - sx0) * inv_dy - x0 as f32;
            let cx1 = sx0 + (cy1 - sy0) * (sx1 - sx0) * inv_dy - x0 as f32;
            let dy = (cy1 - cy0) * dir;

            let (px0, px1) = if cx0 <= cx1 { (cx0, cx1) } else { (cx1, cx0) };
            let ix0 = (px0.floor() as i32).clamp(0, w as i32) as usize;
            let ix1 = (px1.floor() as i32).clamp(0, w as i32) as usize;

            if ix0 == ix1 {
                if ix0 < w {
                    let mid = 0.5 * (px0 + px1) - ix0 as f32;
                    area[ix0] += dy * (1.0 - mid.clamp(0.0, 1.0));
                    cover[ix0 + 1] += dy;
                }
            } else {
                let span = (px1 - px0).max(1e-6);
                let mut cur_x = px0;
                for ix in ix0..=ix1.min(w - 1) {
                    let next_x = ((ix + 1) as f32).min(px1);
                    let seg_w = (next_x - cur_x).max(0.0);
                    let sub_dy = dy * (seg_w / span);
                    let mid = 0.5 * (cur_x + next_x) - ix as f32;
                    area[ix] += sub_dy * (1.0 - mid.clamp(0.0, 1.0));
                    cover[ix + 1] += sub_dy;
                    cur_x = next_x;
                    if next_x >= px1 {
                        break;
                    }
                }
            }
        }

        let mut acc = 0.0_f32;
        let row_off = row * w;
        for col in 0..w {
            acc += cover[col];
            let val = (acc + area[col]).abs().clamp(0.0, 1.0);
            data[row_off + col] = (val * 255.0 + 0.5) as u8;
        }
    }

    Ok(Some(RasterBitmap {
        width,
        height,
        bearing_x: x0,
        bearing_y: -y0,
        data,
    }))
}

pub(crate) struct GlyphAtlas {
    tex: Texture,
    packer: ShelfPacker,
    entries: HashMap<GlyphKey, AtlasEntry>,
    pipeline: RenderPipeline,
    /// All a frame changes, so it takes one upload. Each one costs a staging buffer.
    frame_buf: Buffer,
    frame_bytes: Vec<u8>,
    bind_group: BindGroup,
    quad_buf: Buffer,
    inst_cap: usize,
    total_uploads: usize,
    full_frames: u32,
    refills: u32,
    strip: [(Texture, TextureView); 2],
    premul_tex: Texture,
    premul_view: TextureView,
    group_tex: Texture,
    group_view: TextureView,
    premul_size: (u32, u32),
    unpremul_pipeline: wgpu::ComputePipeline,
    unpremul_bgl: wgpu::BindGroupLayout,
    /// Full size and strip, with the target they were made for.
    unpremul_groups: [Option<(TextureView, BindGroup)>; 2],
    group_pipeline: RenderPipeline,
    group_bgl: wgpu::BindGroupLayout,
    /// Full size and strip.
    group_bind_groups: [BindGroup; 2],
}

fn create_premul_texture(device: &Device, width: u32, height: u32) -> (Texture, TextureView) {
    let tex = device.create_texture(&TextureDescriptor {
        label: Some("glyph-atlas-premul"),
        size: Extent3d {
            width: width.max(1),
            height: height.max(1),
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: TextureDimension::D2,
        format: TextureFormat::Rgba16Float,
        usage: TextureUsages::RENDER_ATTACHMENT | TextureUsages::TEXTURE_BINDING,
        view_formats: &[],
    });
    let view = tex.create_view(&TextureViewDescriptor::default());
    (tex, view)
}

fn group_bind_group(
    device: &Device,
    layout: &wgpu::BindGroupLayout,
    frame_buf: &Buffer,
    view: &TextureView,
) -> BindGroup {
    device.create_bind_group(&BindGroupDescriptor {
        label: Some("glyph-atlas-group-bg"),
        layout,
        entries: &[
            BindGroupEntry {
                binding: 0,
                resource: BindingResource::Buffer(BufferBinding {
                    buffer: frame_buf,
                    offset: 0,
                    size: BufferSize::new(64),
                }),
            },
            BindGroupEntry {
                binding: 1,
                resource: BindingResource::TextureView(view),
            },
        ],
    })
}

pub(crate) struct PreparedAtlas {
    pub(crate) instances: Vec<GlyphInstance>,
    pub(crate) runs: Vec<(u32, std::ops::Range<u32>)>,
    pub(crate) groups: Vec<AtlasGroup>,
    pub(crate) uploads: usize,
    pub(crate) prep_ms: f64,
    /// A refill can put another glyph at the same texture position.
    pub(crate) refills: u32,
}

impl GlyphAtlas {
    pub(crate) fn new(device: &Device, width: u32, height: u32) -> Self {
        let tex = device.create_texture(&TextureDescriptor {
            label: Some("glyph-atlas"),
            size: Extent3d {
                width: ATLAS_SIZE,
                height: ATLAS_SIZE,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: TextureDimension::D2,
            format: TextureFormat::R8Unorm,
            usage: TextureUsages::TEXTURE_BINDING | TextureUsages::COPY_DST,
            view_formats: &[],
        });
        let view = tex.create_view(&TextureViewDescriptor::default());
        let sampler = device.create_sampler(&SamplerDescriptor {
            label: Some("glyph-atlas-sampler"),
            address_mode_u: AddressMode::ClampToEdge,
            address_mode_v: AddressMode::ClampToEdge,
            mag_filter: FilterMode::Linear,
            min_filter: FilterMode::Linear,
            ..Default::default()
        });
        let frame_buf = device.create_buffer(&BufferDescriptor {
            label: Some("glyph-atlas-frame"),
            size: RUNS_AT
                + MAX_RUNS as u64 * RUN_BLOCK
                + (MAX_INSTANCES * std::mem::size_of::<GlyphInstance>()) as u64,
            usage: BufferUsages::UNIFORM | BufferUsages::VERTEX | BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let shader = device.create_shader_module(ShaderModuleDescriptor {
            label: Some("glyph-atlas-shader"),
            source: ShaderSource::Wgsl(SHADER_ATLAS.into()),
        });
        let bgl = device.create_bind_group_layout(&BindGroupLayoutDescriptor {
            label: Some("glyph-atlas-bgl"),
            entries: &[
                BindGroupLayoutEntry {
                    binding: 0,
                    visibility: ShaderStages::VERTEX_FRAGMENT,
                    ty: BindingType::Buffer {
                        ty: BufferBindingType::Uniform,
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
                BindGroupLayoutEntry {
                    binding: 1,
                    visibility: ShaderStages::FRAGMENT,
                    ty: BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                BindGroupLayoutEntry {
                    binding: 2,
                    visibility: ShaderStages::FRAGMENT,
                    ty: BindingType::Sampler(SamplerBindingType::Filtering),
                    count: None,
                },
            ],
        });
        let bind_group = device.create_bind_group(&BindGroupDescriptor {
            label: Some("glyph-atlas-bg"),
            layout: &bgl,
            entries: &[
                BindGroupEntry {
                    binding: 0,
                    resource: BindingResource::Buffer(BufferBinding {
                        buffer: &frame_buf,
                        offset: 0,
                        size: BufferSize::new(32),
                    }),
                },
                BindGroupEntry {
                    binding: 1,
                    resource: BindingResource::TextureView(&view),
                },
                BindGroupEntry {
                    binding: 2,
                    resource: BindingResource::Sampler(&sampler),
                },
            ],
        });
        let pl = device.create_pipeline_layout(&PipelineLayoutDescriptor {
            label: Some("glyph-atlas-pl"),
            bind_group_layouts: &[Some(&bgl)],
            immediate_size: 0,
        });
        let quad: [f32; 12] = [0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 1.0, 0.0, 1.0, 1.0, 0.0, 1.0];
        let quad_buf = device.create_buffer_init(&BufferInitDescriptor {
            label: Some("glyph-atlas-quad"),
            contents: f32s_as_bytes(&quad),
            usage: BufferUsages::VERTEX,
        });
        let stride = std::mem::size_of::<GlyphInstance>() as u64;
        let pipeline = device.create_render_pipeline(&RenderPipelineDescriptor {
            label: Some("glyph-atlas-pipeline"),
            layout: Some(&pl),
            vertex: VertexState {
                module: &shader,
                entry_point: Some("vs_main"),
                buffers: &[
                    Some(VertexBufferLayout {
                        array_stride: 8,
                        step_mode: VertexStepMode::Vertex,
                        attributes: &[VertexAttribute {
                            format: VertexFormat::Float32x2,
                            offset: 0,
                            shader_location: 0,
                        }],
                    }),
                    Some(VertexBufferLayout {
                        array_stride: stride,
                        step_mode: VertexStepMode::Instance,
                        attributes: &[
                            VertexAttribute {
                                format: VertexFormat::Float32x2,
                                offset: 0,
                                shader_location: 1,
                            },
                            VertexAttribute {
                                format: VertexFormat::Float32x2,
                                offset: 8,
                                shader_location: 2,
                            },
                            VertexAttribute {
                                format: VertexFormat::Float32x2,
                                offset: 16,
                                shader_location: 3,
                            },
                            VertexAttribute {
                                format: VertexFormat::Float32x2,
                                offset: 24,
                                shader_location: 4,
                            },
                            VertexAttribute {
                                format: VertexFormat::Float32x3,
                                offset: 32,
                                shader_location: 5,
                            },
                            VertexAttribute {
                                format: VertexFormat::Float32x3,
                                offset: 44,
                                shader_location: 6,
                            },
                            VertexAttribute {
                                format: VertexFormat::Float32x4,
                                offset: 56,
                                shader_location: 7,
                            },
                            VertexAttribute {
                                format: VertexFormat::Float32x4,
                                offset: 72,
                                shader_location: 8,
                            },
                            VertexAttribute {
                                format: VertexFormat::Float32x4,
                                offset: 88,
                                shader_location: 9,
                            },
                            VertexAttribute {
                                format: VertexFormat::Float32,
                                offset: 104,
                                shader_location: 10,
                            },
                        ],
                    }),
                ],
                compilation_options: Default::default(),
            },
            fragment: Some(FragmentState {
                module: &shader,
                entry_point: Some("fs_main"),
                // Exact premultiplied Porter-Duff source-over blending in Rgba16Float,
                // then resolved to straight RGBA8 in `sharp` via `unpremul_to_sharp`.
                targets: &[Some(ColorTargetState {
                    format: TextureFormat::Rgba16Float,
                    blend: Some(BlendState::PREMULTIPLIED_ALPHA_BLENDING),
                    write_mask: ColorWrites::ALL,
                })],
                compilation_options: Default::default(),
            }),
            primitive: PrimitiveState::default(),
            depth_stencil: None,
            multisample: Default::default(),
            multiview_mask: None,
            cache: None,
        });
        let (premul_tex, premul_view) = create_premul_texture(device, width, height);
        let (group_tex, group_view) = create_premul_texture(device, width, height);
        let group_shader = device.create_shader_module(ShaderModuleDescriptor {
            label: Some("glyph-atlas-group-shader"),
            source: ShaderSource::Wgsl(SHADER_GROUP_COMPOSITE.into()),
        });
        let group_bgl = device.create_bind_group_layout(&BindGroupLayoutDescriptor {
            label: Some("glyph-atlas-group-bgl"),
            entries: &[
                BindGroupLayoutEntry {
                    binding: 0,
                    visibility: ShaderStages::VERTEX_FRAGMENT,
                    ty: BindingType::Buffer {
                        ty: BufferBindingType::Uniform,
                        has_dynamic_offset: true,
                        min_binding_size: None,
                    },
                    count: None,
                },
                BindGroupLayoutEntry {
                    binding: 1,
                    visibility: ShaderStages::FRAGMENT,
                    ty: BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: false },
                        view_dimension: TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
            ],
        });
        let strip = [
            create_premul_texture(device, width, STRIP_ROWS),
            create_premul_texture(device, width, STRIP_ROWS),
        ];
        let group_bind_groups = [&group_view, &strip[1].1]
            .map(|view| group_bind_group(device, &group_bgl, &frame_buf, view));
        let group_pl = device.create_pipeline_layout(&PipelineLayoutDescriptor {
            label: Some("glyph-atlas-group-pl"),
            bind_group_layouts: &[Some(&group_bgl)],
            immediate_size: 0,
        });
        let group_pipeline = device.create_render_pipeline(&RenderPipelineDescriptor {
            label: Some("glyph-atlas-group-pipeline"),
            layout: Some(&group_pl),
            vertex: VertexState {
                module: &group_shader,
                entry_point: Some("vs_group"),
                buffers: &[],
                compilation_options: Default::default(),
            },
            fragment: Some(FragmentState {
                module: &group_shader,
                entry_point: Some("fs_group"),
                targets: &[Some(ColorTargetState {
                    format: TextureFormat::Rgba16Float,
                    blend: Some(BlendState::PREMULTIPLIED_ALPHA_BLENDING),
                    write_mask: ColorWrites::ALL,
                })],
                compilation_options: Default::default(),
            }),
            primitive: PrimitiveState::default(),
            depth_stencil: None,
            multisample: Default::default(),
            multiview_mask: None,
            cache: None,
        });
        let unpremul_shader = device.create_shader_module(ShaderModuleDescriptor {
            label: Some("glyph-atlas-unpremul-shader"),
            source: ShaderSource::Wgsl(SHADER_UNPREMUL.into()),
        });
        let unpremul_bgl = device.create_bind_group_layout(&BindGroupLayoutDescriptor {
            label: Some("glyph-atlas-unpremul-bgl"),
            entries: &[
                BindGroupLayoutEntry {
                    binding: 0,
                    visibility: ShaderStages::COMPUTE,
                    ty: BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: false },
                        view_dimension: TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                BindGroupLayoutEntry {
                    binding: 1,
                    visibility: ShaderStages::COMPUTE,
                    ty: BindingType::StorageTexture {
                        access: wgpu::StorageTextureAccess::WriteOnly,
                        format: TextureFormat::Rgba8Unorm,
                        view_dimension: TextureViewDimension::D2,
                    },
                    count: None,
                },
                BindGroupLayoutEntry {
                    binding: 2,
                    visibility: ShaderStages::COMPUTE,
                    ty: BindingType::Buffer {
                        ty: BufferBindingType::Uniform,
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
            ],
        });
        let unpremul_pl = device.create_pipeline_layout(&PipelineLayoutDescriptor {
            label: Some("glyph-atlas-unpremul-pl"),
            bind_group_layouts: &[Some(&unpremul_bgl)],
            immediate_size: 0,
        });
        let unpremul_pipeline = device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
            label: Some("glyph-atlas-unpremul-pipeline"),
            layout: Some(&unpremul_pl),
            module: &unpremul_shader,
            entry_point: Some("unpremul_to_sharp"),
            compilation_options: Default::default(),
            cache: None,
        });
        Self {
            tex,
            packer: ShelfPacker::new(ATLAS_SIZE),
            entries: HashMap::new(),
            pipeline,
            frame_buf,
            frame_bytes: Vec::new(),
            bind_group,
            quad_buf,
            inst_cap: MAX_INSTANCES,
            total_uploads: 0,
            full_frames: 0,
            refills: 0,
            strip,
            premul_tex,
            premul_view,
            group_tex,
            group_view,
            premul_size: (width, height),
            unpremul_pipeline,
            unpremul_bgl,
            unpremul_groups: [None, None],
            group_pipeline,
            group_bgl,
            group_bind_groups,
        }
    }

    fn ensure_glyph(
        &mut self,
        queue: &Queue,
        glyph: &AtlasGlyph,
    ) -> Result<(Option<AtlasEntry>, bool), FallbackReason> {
        let key = GlyphKey {
            blob_id: glyph.font.data.id(),
            font_index: glyph.font.index,
            font_size_bits: glyph.font_size.to_bits(),
            glyph_id: glyph.glyph_id,
            coords: glyph.coords.clone(),
        };
        if let Some(&entry) = self.entries.get(&key) {
            return Ok((Some(entry), false));
        }
        let Some(bmp) = rasterize_glyph(
            glyph.font.data.as_ref(),
            glyph.font.index,
            glyph.font_size,
            &glyph.coords,
            glyph.glyph_id,
        )?
        else {
            return Ok((None, false));
        };
        let alloc_w = bmp.width + ATLAS_PAD * 2;
        let alloc_h = bmp.height + ATLAS_PAD * 2;
        let Some((ax, ay)) = self.packer.allocate(alloc_w, alloc_h) else {
            return Err(FallbackReason::AtlasOverflow);
        };
        let ox = ax + ATLAS_PAD;
        let oy = ay + ATLAS_PAD;
        // Write 1px zero border + glyph bitmap so bilinear filtering never bleeds neighbors.
        let mut padded = vec![0u8; (alloc_w * alloc_h) as usize];
        for r in 0..bmp.height {
            let src_start = (r * bmp.width) as usize;
            let dst_start = ((r + ATLAS_PAD) * alloc_w + ATLAS_PAD) as usize;
            padded[dst_start..dst_start + bmp.width as usize]
                .copy_from_slice(&bmp.data[src_start..src_start + bmp.width as usize]);
        }
        queue.write_texture(
            TexelCopyTextureInfo {
                texture: &self.tex,
                mip_level: 0,
                origin: Origin3d { x: ax, y: ay, z: 0 },
                aspect: TextureAspect::All,
            },
            &padded,
            TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(alloc_w),
                rows_per_image: Some(alloc_h),
            },
            Extent3d {
                width: alloc_w,
                height: alloc_h,
                depth_or_array_layers: 1,
            },
        );
        self.total_uploads += 1;
        let entry = AtlasEntry {
            uv_origin: [ox as f32, oy as f32],
            uv_size: [bmp.width as f32, bmp.height as f32],
            bearing_x: bmp.bearing_x as f32,
            bearing_y: bmp.bearing_y as f32,
            width: bmp.width as f32,
            height: bmp.height as f32,
        };
        self.entries.insert(key, entry);
        Ok((Some(entry), true))
    }

    pub(crate) fn prepare_instances(
        &mut self,
        queue: &Queue,
        frame: &AtlasFrame,
    ) -> Result<PreparedAtlas, FallbackReason> {
        let first = self.try_prepare_instances(queue, frame);
        if !matches!(first, Err(FallbackReason::AtlasOverflow)) {
            return first;
        }
        // Glyphs from earlier rows, sizes and songs filled the texture. Keep only
        // this frame's. A frame too large on its own must not refill every frame.
        if self.full_frames > 0 {
            self.full_frames -= 1;
            return first;
        }
        self.entries.clear();
        self.packer = ShelfPacker::new(ATLAS_SIZE);
        self.refills = self.refills.wrapping_add(1);
        let retry = self.try_prepare_instances(queue, frame);
        if retry.is_err() {
            self.full_frames = 240;
        }
        retry
    }

    fn try_prepare_instances(
        &mut self,
        queue: &Queue,
        frame: &AtlasFrame,
    ) -> Result<PreparedAtlas, FallbackReason> {
        let prep_start = Instant::now();
        if let Some(reason) = frame.fallback_reason {
            return Err(reason);
        }
        if frame.dots.len() + frame.glyphs.len() > self.inst_cap {
            return Err(FallbackReason::InstanceOverflow);
        }
        for grp in &frame.groups {
            if !valid_rect(grp.bounds)
                || !grp.alpha.is_finite()
                || !(0.0..=1.0).contains(&grp.alpha)
                || !grp.transform.iter().all(|v| v.is_finite())
            {
                return Err(FallbackReason::UnsupportedClip);
            }
        }
        let mut instances: Vec<_> = frame.dots.iter().map(dot_instance).collect();
        instances.reserve(frame.glyphs.len());
        let mut runs: Vec<(u32, std::ops::Range<u32>)> = Vec::new();
        if !instances.is_empty() {
            runs.push((0, 0..instances.len() as u32));
        }
        let mut uploads = 0usize;
        for g in &frame.glyphs {
            if let Some(r) = g.clip_rect
                && !valid_rect(r)
            {
                return Err(FallbackReason::UnsupportedClip);
            }
            if g.group_id > 0 && (g.group_id as usize) > frame.groups.len() {
                return Err(FallbackReason::UnsupportedContent);
            }
            let (entry, uploaded) = self.ensure_glyph(queue, g)?;
            if uploaded {
                uploads += 1;
            }
            let Some(e) = entry else {
                continue;
            };
            let t = g.transform;
            let clip_rect = g.clip_rect.unwrap_or([0.0, 0.0, 0.0, 0.0]);
            let idx = instances.len() as u32;
            instances.push(GlyphInstance {
                dst_origin: [g.x + e.bearing_x, g.y - e.bearing_y],
                dst_size: [e.width, e.height],
                uv_origin: e.uv_origin,
                uv_size: e.uv_size,
                xform_0: [t[0], t[2], t[4]],
                xform_1: [t[1], t[3], t[5]],
                grad_params: [g.grad_x0, g.grad_x1, g.bright_alpha, g.dark_alpha],
                glow_params: [
                    g.glow_bright_near,
                    g.glow_bright_far,
                    g.glow_dark_near,
                    g.glow_dark_far,
                ],
                clip_rect,
                mode: g.mode.as_f32(),
            });
            if let Some((last_gid, range)) = runs.last_mut()
                && *last_gid == g.group_id
            {
                range.end = idx + 1;
            } else {
                runs.push((g.group_id, idx..idx + 1));
            }
        }
        if runs.len() > MAX_RUNS {
            return Err(FallbackReason::InstanceOverflow);
        }
        if touches(&frame.dots, &instances[frame.dots.len()..]) {
            return Err(FallbackReason::UnsupportedContent);
        }
        let prep_ms = prep_start.elapsed().as_secs_f64() * 1000.0;
        Ok(PreparedAtlas {
            instances,
            runs,
            groups: frame.groups.clone(),
            uploads,
            prep_ms,
            refills: self.refills,
        })
    }

    /// Paints `dirty`, or everything, with one isolation pass and one composite
    /// pass for every run of groups whose pixels stay apart. Each group is
    /// scissored to its own ink on the way back.
    #[allow(
        clippy::too_many_arguments,
        reason = "Explicit atlas pass encoding inputs"
    )]
    pub(crate) fn encode_instances(
        &mut self,
        device: &Device,
        queue: &Queue,
        encoder: &mut CommandEncoder,
        target_view: &TextureView,
        width: u32,
        height: u32,
        instances: &[GlyphInstance],
        runs: &[(u32, std::ops::Range<u32>)],
        groups: &[AtlasGroup],
        dirty: Option<[u32; 4]>,
    ) -> usize {
        if self.premul_size != (width, height) {
            let (tex, view) = create_premul_texture(device, width, height);
            let (gtex, gview) = create_premul_texture(device, width, height);
            self.premul_tex = tex;
            self.premul_view = view;
            self.group_tex = gtex;
            self.group_view = gview;
            self.premul_size = (width, height);
            self.strip = [
                create_premul_texture(device, width, STRIP_ROWS),
                create_premul_texture(device, width, STRIP_ROWS),
            ];
            self.group_bind_groups = [&self.group_view, &self.strip[1].1]
                .map(|view| group_bind_group(device, &self.group_bgl, &self.frame_buf, view));
            self.unpremul_groups = [None, None];
        }
        let globals: [f32; 8] = [
            width as f32,
            height as f32,
            ATLAS_SIZE as f32,
            ATLAS_SIZE as f32,
            0.0,
            0.0,
            0.0,
            0.0,
        ];
        let area = dirty.unwrap_or([0, 0, width, height]);
        // A small change is painted into a strip and copied to its place, so the
        // full-size layers are neither loaded nor stored.
        let (premul_view, group_view) = match dirty {
            Some(_) => (&self.strip[0].1, &self.strip[1].1),
            None => (&self.premul_view, &self.group_view),
        };
        let kind = usize::from(dirty.is_some());
        let top = area[1];
        let rects: Vec<_> = runs
            .iter()
            .map(|(_, r)| {
                ink_rect(&instances[r.start as usize..r.end as usize], width, height)
                    .and_then(|r| overlap(r, area))
                    .map(|r| [r[0], r[1] - top, r[2], r[3] - top])
            })
            .collect();
        let composites: Vec<_> = runs
            .iter()
            .zip(&rects)
            .map(|((gid, _), rect)| {
                (*rect)?;
                groups.get((*gid as usize).checked_sub(1)?)
            })
            .collect();
        let instances_at = RUNS_AT + runs.len() as u64 * RUN_BLOCK;
        let bytes = &mut self.frame_bytes;
        bytes.clear();
        bytes.resize(instances_at as usize, 0);
        let mut put = |at: u64, v: &[u8]| bytes[at as usize..][..v.len()].copy_from_slice(v);
        put(0, f32s_as_bytes(&globals));
        put(AREA_AT, &region_bytes(area));
        for (at, grp) in (RUNS_AT..)
            .step_by(RUN_BLOCK as usize)
            .zip(&composites)
            .filter_map(|(at, grp)| Some((at, (*grp)?)))
        {
            let uniform: [f32; 16] = [
                width as f32,
                height as f32,
                grp.alpha,
                0.0,
                grp.bounds[0],
                grp.bounds[1],
                grp.bounds[2],
                grp.bounds[3],
                grp.transform[0],
                grp.transform[2],
                grp.transform[4],
                0.0,
                grp.transform[1],
                grp.transform[3],
                grp.transform[5],
                0.0,
            ];
            put(at, f32s_as_bytes(&uniform));
        }
        bytes.extend_from_slice(instances_as_bytes(instances));
        queue.write_buffer(&self.frame_buf, 0, bytes);
        let draw = |rp: &mut wgpu::RenderPass<'_>, range: &std::ops::Range<u32>| {
            rp.set_pipeline(&self.pipeline);
            rp.set_bind_group(0, &self.bind_group, &[]);
            rp.set_vertex_buffer(0, self.quad_buf.slice(..));
            rp.set_vertex_buffer(1, self.frame_buf.slice(instances_at..));
            rp.draw(0..6, range.clone());
        };
        let mut draw_count = 0;
        let mut first = 0;
        let mut load = LoadOp::Clear(Color::TRANSPARENT);
        // The first composite pass also clears, so an empty frame still needs it.
        while first < runs.len() || matches!(load, LoadOp::Clear(_)) {
            let mut held: Vec<[u32; 4]> = Vec::new();
            let mut end = first;
            while end < runs.len() {
                if runs[end].0 != 0
                    && let Some(r) = rects[end]
                {
                    if held.iter().any(|&h| overlap(r, h).is_some()) {
                        break;
                    }
                    held.push(r);
                }
                end += 1;
            }
            let pass = |view, load| RenderPassColorAttachment {
                view,
                depth_slice: None,
                resolve_target: None,
                ops: Operations {
                    load,
                    store: StoreOp::Store,
                },
            };
            if !held.is_empty() {
                let mut rp = encoder.begin_render_pass(&RenderPassDescriptor {
                    label: Some("glyph-atlas-group-fill"),
                    color_attachments: &[Some(pass(group_view, LoadOp::Clear(Color::TRANSPARENT)))],
                    ..Default::default()
                });
                rp.set_viewport(0.0, -(top as f32), width as f32, height as f32, 0.0, 1.0);
                for i in (first..end).filter(|&i| runs[i].0 != 0 && rects[i].is_some()) {
                    draw(&mut rp, &runs[i].1);
                    draw_count += 1;
                }
            }
            let mut rp = encoder.begin_render_pass(&RenderPassDescriptor {
                label: Some("glyph-atlas-composite"),
                color_attachments: &[Some(pass(premul_view, load))],
                ..Default::default()
            });
            rp.set_viewport(0.0, -(top as f32), width as f32, height as f32, 0.0, 1.0);
            for i in first..end {
                let Some(r) = rects[i] else { continue };
                if composites[i].is_some() {
                    rp.set_scissor_rect(r[0], r[1], r[2] - r[0], r[3] - r[1]);
                    rp.set_pipeline(&self.group_pipeline);
                    let at = RUNS_AT + i as u64 * RUN_BLOCK;
                    rp.set_bind_group(0, &self.group_bind_groups[kind], &[at as u32]);
                    rp.draw(0..6, 0..1);
                } else {
                    rp.set_scissor_rect(r[0], r[1], r[2] - r[0], r[3] - r[1]);
                    draw(&mut rp, &runs[i].1);
                }
                draw_count += 1;
            }
            load = LoadOp::Load;
            first = end;
        }
        // A resize can hand over another target.
        if self.unpremul_groups[kind]
            .as_ref()
            .is_none_or(|(target, _)| target != target_view)
        {
            let group = self.unpremul_group(device, target_view, premul_view);
            self.unpremul_groups[kind] = Some((target_view.clone(), group));
        }
        let mut cp = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
            label: Some("glyph-atlas-unpremul-pass"),
            timestamp_writes: None,
        });
        cp.set_pipeline(&self.unpremul_pipeline);
        cp.set_bind_group(
            0,
            self.unpremul_groups[kind].as_ref().map(|(_, group)| group),
            &[],
        );
        cp.dispatch_workgroups(
            (area[2] - area[0]).div_ceil(8),
            (area[3] - area[1]).div_ceil(8),
            1,
        );
        draw_count
    }

    fn unpremul_group(
        &self,
        device: &Device,
        target_view: &TextureView,
        premul_view: &TextureView,
    ) -> BindGroup {
        device.create_bind_group(&BindGroupDescriptor {
            label: Some("glyph-atlas-unpremul-bg"),
            layout: &self.unpremul_bgl,
            entries: &[
                BindGroupEntry {
                    binding: 0,
                    resource: BindingResource::TextureView(premul_view),
                },
                BindGroupEntry {
                    binding: 1,
                    resource: BindingResource::TextureView(target_view),
                },
                BindGroupEntry {
                    binding: 2,
                    resource: BindingResource::Buffer(BufferBinding {
                        buffer: &self.frame_buf,
                        offset: AREA_AT,
                        size: BufferSize::new(16),
                    }),
                },
            ],
        })
    }

    pub(crate) fn total_uploads(&self) -> usize {
        self.total_uploads
    }

    pub(crate) fn cached_glyph_count(&self) -> usize {
        self.entries.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shelf_packer_enforces_bounds_and_overflow() {
        let mut p = ShelfPacker::new(64);
        assert_eq!(p.allocate(0, 10), None);
        assert_eq!(p.allocate(65, 10), None);
        assert_eq!(p.allocate(40, 32), Some((0, 0)));
        assert_eq!(p.allocate(40, 32), Some((0, 32)));
        assert_eq!(p.allocate(40, 32), None);
    }

    #[test]
    fn invalid_font_data_triggers_safe_fallback() {
        let err = rasterize_glyph(b"not-a-font", 0, 48.0, &[], 1);
        assert!(matches!(err, Err(FallbackReason::InvalidFont)));
    }

    #[test]
    fn analytical_rasterizer_produces_coverage_for_sf_pro() {
        let data = include_bytes!("../../../ExpoLyrics/assets/fonts/InterDisplay-Regular.otf");
        let font = FontRef::from_index(data, 0).expect("Inter Display loads");
        let gid = font.charmap().map('A').expect("glyph A").to_u32();
        let bmp = rasterize_glyph(data, 0, 72.0, &[], gid)
            .expect("rasterize succeeds")
            .expect("non-empty bitmap for 'A'");
        assert!(bmp.width > 10 && bmp.height > 10);
        let max_cov = bmp.data.iter().copied().max().unwrap_or(0);
        let nonzero = bmp.data.iter().filter(|&&b| b > 0).count();
        assert_eq!(max_cov, 255, "interior of 'A' must reach full coverage");
        assert!(nonzero > 100, "glyph 'A' must have substantial coverage");
    }

    #[test]
    fn screen_overlap_counter_detects_overlapping_quads() {
        let mk = |tx: f32| GlyphInstance {
            dst_origin: [0.0, 0.0],
            dst_size: [40.0, 40.0],
            uv_origin: [0.0, 0.0],
            uv_size: [40.0, 40.0],
            xform_0: [1.0, 0.0, tx],
            xform_1: [0.0, 1.0, 0.0],
            grad_params: [0.0, 40.0, 1.0, 1.0],
            glow_params: [0.0; 4],
            clip_rect: [0.0; 4],
            mode: 1.0,
        };
        assert_eq!(count_screen_overlaps(&[mk(0.0), mk(50.0)]), 0);
        assert_eq!(count_screen_overlaps(&[mk(0.0), mk(20.0), mk(30.0)]), 3);
    }

    #[test]
    fn a_repaint_covers_exactly_what_changed() {
        let mk = |tx: f32, ty: f32| GlyphInstance {
            dst_origin: [0.0, 0.0],
            dst_size: [40.0, 40.0],
            uv_origin: [0.0, 0.0],
            uv_size: [40.0, 40.0],
            xform_0: [1.0, 0.0, tx],
            xform_1: [0.0, 1.0, ty],
            grad_params: [0.0, 40.0, 1.0, 1.0],
            glow_params: [0.0; 4],
            clip_rect: [0.0; 4],
            mode: 1.0,
        };
        let group = AtlasGroup {
            alpha: 0.5,
            bounds: [0.0, 0.0, 1000.0, 1000.0],
            transform: [1.0, 0.0, 0.0, 1.0, 0.0, 0.0],
        };
        let frame = |edit: fn(&mut PreparedAtlas)| {
            let mut frame = PreparedAtlas {
                instances: vec![mk(10.0, 10.0), mk(60.0, 10.0), mk(10.0, 700.0)],
                runs: vec![(0, 0..2), (1, 2..3)],
                groups: vec![group],
                uploads: 0,
                prep_ms: 0.0,
                refills: 0,
            };
            edit(&mut frame);
            frame
        };
        let area = |edit| match change(&frame(|_| {}), &frame(edit), 1000, 2000) {
            Change::Nothing => None,
            Change::Area(area) => Some(area),
            Change::Everything => Some([0, 0, 1000, 2000]),
        };
        assert_eq!(area(|_| {}), None);
        // A lit glyph repaints itself, a moved one also repaints where it was.
        assert_eq!(
            area(|f| f.instances[1].grad_params[2] = 0.5),
            Some([60, 10, 100, 50])
        );
        assert_eq!(
            area(|f| f.instances[1].xform_0[2] = 80.0),
            Some([60, 10, 120, 50])
        );
        assert_eq!(area(|f| f.groups[0].alpha = 0.6), Some([10, 700, 50, 740]));
        // Changes too far apart for the strip, or another set of glyphs, repaint it all.
        let all = Some([0, 0, 1000, 2000]);
        assert_eq!(
            area(|f| f.instances.iter_mut().for_each(|i| i.mode = 2.0)),
            all
        );
        assert_eq!(area(|f| f.instances.truncate(2)), all);
        assert_eq!(area(|f| f.refills = 1), all);
    }

    #[test]
    fn truncated_glyph_id_fails_closed() {
        let data = include_bytes!("../../../ExpoLyrics/assets/fonts/InterDisplay-Regular.otf");
        let err = rasterize_glyph(data, 0, 48.0, &[], u32::from(u16::MAX) + 1);
        assert!(matches!(err, Err(FallbackReason::MissingGlyph)));
    }

    #[test]
    fn missing_glyph_id_zero_fails_closed() {
        let data = include_bytes!("../../../ExpoLyrics/assets/fonts/InterDisplay-Regular.otf");
        let err = rasterize_glyph(data, 0, 48.0, &[], 0);
        assert!(matches!(err, Err(FallbackReason::MissingGlyph)));
    }

    #[test]
    fn valid_rect_rejects_empty_inverted_and_non_finite() {
        assert!(valid_rect([0.0, 0.0, 10.0, 10.0]));
        assert!(!valid_rect([10.0, 0.0, 10.0, 10.0]));
        assert!(!valid_rect([10.0, 0.0, 5.0, 10.0]));
        assert!(!valid_rect([0.0, 10.0, 10.0, 10.0]));
        assert!(!valid_rect([0.0, f32::NAN, 10.0, 10.0]));
        assert!(!valid_rect([f32::INFINITY, 0.0, 10.0, 10.0]));
    }

    #[test]
    fn atlas_frame_preserves_first_fallback_reason() {
        let mut f = AtlasFrame::default();
        f.mark_fallback(FallbackReason::ColorGlyph);
        f.mark_fallback(FallbackReason::AtlasOverflow);
        assert_eq!(f.fallback_reason, Some(FallbackReason::ColorGlyph));
    }
}
