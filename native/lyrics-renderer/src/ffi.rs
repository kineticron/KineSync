//! C ABI. All calls are serialized by the native owner; registry also rejects stale handles.
//! Panics are caught before crossing C. Pointer buffers must be valid for their supplied length.
use crate::{
    Line,
    gpu::{ContentFrame, ContentUpdate, SurfaceRenderer},
    live::{Timeline, TrackPacket, frame_clock},
    motion::{AMLL_RETURN_MAX_STEP_MS, FollowScroll, ReturnFrame},
    scene::{ReturnTarget, ReturnTiming, SavedManualAnchor, TrackScene},
};
#[cfg(any(test, feature = "dev-render-metrics"))]
use std::cell::RefCell;
use std::{
    collections::HashMap,
    ffi::{c_char, c_void},
    panic::{AssertUnwindSafe, catch_unwind},
    sync::{Mutex, OnceLock},
    time::Instant,
};

#[cfg(any(test, feature = "dev-render-metrics"))]
thread_local! { static ERROR: RefCell<String> = const { RefCell::new(String::new()) }; }
fn error(message: impl ToString) {
    #[cfg(any(test, feature = "dev-render-metrics"))]
    ERROR.with(|e| *e.borrow_mut() = message.to_string());
    #[cfg(not(any(test, feature = "dev-render-metrics")))]
    let _ = message;
}
fn boundary<T>(fallback: T, body: impl FnOnce() -> T) -> T {
    match catch_unwind(AssertUnwindSafe(body)) {
        Ok(value) => value,
        Err(_) => {
            error("Rust panic contained; renderer must be recreated");
            fallback
        }
    }
}
#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct Metrics {
    pub frames: u64,
    pub generation: u64,
    pub position_ms: f64,
    pub cpu_scene_ms: f64,
    pub cpu_encode_ms: f64,
    pub gpu_interval_ms: f64,
    pub wait_ms: f64,
    pub cpu_blit_ms: f64,
    pub layout_ms: f64,
    pub width: u32,
    pub height: u32,
    pub capabilities: u32,
    pub animating: u32,
    pub acquire_ms: f64,
    pub blit_submit_ms: f64,
    pub poll_ms: f64,
    pub present_call_ms: f64,
    pub completed: u64,
    pub outstanding: u64,
    pub gpu_busy: u64,
    pub target_native_ms: f64,
    pub next_cue_native_ms: f64,
    pub visible_changes: u32,
}
struct Engine {
    timeline: Timeline,
    lines: Vec<Line>,
    fonts: crate::typography::Fonts,
    settings: Option<crate::typography::Settings>,
    credits: Option<crate::live::Credits>,
    empty: Option<crate::live::EmptyState>,
    empty_scene: Option<vello::Scene>,
    overlay: vello::Scene,
    atlas_frame: crate::glyph_atlas::AtlasFrame,
    layout: Option<TrackScene>,
    layout_key: String,
    track_id: String,
    render_epoch: Option<u64>,
    reduce_motion: bool,
    content_update: ContentUpdate,
    crossfading: bool,
    saved_manual_anchor: Option<SavedManualAnchor>,
    restore_manual_after_empty: bool,
    layout_cache: crate::scene::LayoutCache,
    #[cfg(not(test))]
    surface: SurfaceRenderer,
    #[cfg(test)]
    surface: TestSurface,
    scene: vello::Scene,
    scale: f32,
    metrics: Metrics,
    scroll: FollowScroll,
    tuning: crate::dev_tuning::DevRenderTuning,
    tuning_sequence: u64,
    tuning_handoff: bool,
    appearance: crate::appearance::AppearanceState,
    /// Skia `following`: manual touch owns the viewport until explicitly resumed.
    following: bool,
    /// Inactive-line blur strength. Manual ownership makes every line sharp.
    /// Re-engaging follow eases this back to one so blur cannot snap on.
    blur: BlurRamp,
}

// Host tests can register real engines for CPU-only ABI calls without a native window.
#[cfg(test)]
struct TestSurface(
    Option<SurfaceRenderer>,
    Option<crate::gpu::OffscreenContent>,
);

#[cfg(test)]
impl TestSurface {
    fn new(surface: Option<SurfaceRenderer>) -> Self {
        Self(surface, None)
    }

    fn resize_with_transition(
        &mut self,
        width: u32,
        height: u32,
        scale: f32,
        carry_transition: bool,
    ) -> Result<(), Box<dyn std::error::Error>> {
        if let Some(offscreen) = &mut self.1 {
            return offscreen.resize(width, height, scale, carry_transition);
        }
        self.0.as_mut().map_or(Ok(()), |surface| {
            surface.resize_with_transition(width, height, scale, carry_transition)
        })
    }

    pub(crate) fn set_next_frame_reuse_allowed(&mut self, allowed: bool) {
        if let Some(surface) = &mut self.0 {
            surface.set_next_frame_reuse_allowed(allowed);
        }
    }
}

#[cfg(test)]
impl std::ops::Deref for TestSurface {
    type Target = SurfaceRenderer;

    fn deref(&self) -> &Self::Target {
        self.0.as_ref().expect("test engine has no native surface")
    }
}

#[cfg(test)]
impl std::ops::DerefMut for TestSurface {
    fn deref_mut(&mut self) -> &mut Self::Target {
        self.0.as_mut().expect("test engine has no native surface")
    }
}

/// Blur restoration is deliberately one-way and time based. Manual ownership
/// takes effect on the next frame, while a re-engaged follow ramps over a short
/// interval that keeps the default blur continuous.
const BLUR_RESTORE_MS: f64 = 220.0;

#[derive(Clone, Copy, Debug)]
struct BlurRamp {
    value: f32,
    from: f32,
    start_ms: f64,
    target: f32,
    /// The next actual render frame anchors the tween. A command path can run
    /// long after the last rendered frame, so using its timestamp here would
    /// skip the whole ramp after an idle manual view.
    pending_start: bool,
}

impl Default for BlurRamp {
    fn default() -> Self {
        Self {
            value: 1.0,
            from: 1.0,
            start_ms: 0.0,
            target: 1.0,
            pending_start: false,
        }
    }
}

impl BlurRamp {
    /// A new song never inherits the previous song's sharp manual viewport.
    fn reset(&mut self) {
        *self = Self::default();
    }

    /// Manual drag, inertia or an explicit follow cancel removes blur now.
    fn sharp(&mut self) {
        self.value = 0.0;
        self.from = 0.0;
        self.start_ms = 0.0;
        self.target = 0.0;
        self.pending_start = false;
    }

    /// Start or continue a smooth return to the default blur. Calling this
    /// again during the same ramp must not restart it. The first render after
    /// this call keeps the sharp frame and anchors the 220 ms tween to its own
    /// clock rather than to a stale command timestamp.
    fn restore(&mut self) {
        if self.target < 1.0 {
            self.from = self.value;
            self.start_ms = 0.0;
            self.target = 1.0;
            self.pending_start = true;
        }
    }

    /// Returns true while a restore still needs another frame. The native
    /// owners keep scheduling on this even when playback and scrolling pause.
    fn advance(&mut self, now_ms: f64) -> bool {
        if self.target <= 0.0 {
            self.value = 0.0;
            self.pending_start = false;
            return false;
        }
        if self.value >= 1.0 {
            self.value = 1.0;
            self.pending_start = false;
            return false;
        }
        if self.pending_start {
            self.start_ms = now_ms.max(0.0);
            self.pending_start = false;
            return true;
        }
        let progress = ((now_ms - self.start_ms) / BLUR_RESTORE_MS).clamp(0.0, 1.0);
        let eased = progress * progress * (3.0 - 2.0 * progress);
        self.value = (f64::from(self.from) + (1.0 - f64::from(self.from)) * eased) as f32;
        if progress >= 1.0 {
            self.value = 1.0;
            false
        } else {
            true
        }
    }
}
static ENGINES: OnceLock<Mutex<HashMap<u64, Engine>>> = OnceLock::new();
#[cfg(any(target_os = "ios", target_os = "android"))]
static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
fn engines() -> &'static Mutex<HashMap<u64, Engine>> {
    ENGINES.get_or_init(Mutex::default)
}
fn with(handle: u64, body: impl FnOnce(&mut Engine) -> Result<i32, String>) -> i32 {
    boundary(-1, || {
        let mut registry = engines().lock().unwrap_or_else(|e| e.into_inner());
        let Some(engine) = registry.get_mut(&handle) else {
            error("Unknown or disposed renderer handle");
            return -1;
        };
        match catch_unwind(AssertUnwindSafe(|| body(engine))) {
            Ok(Ok(status)) => status,
            Ok(Err(message)) => {
                error(message);
                -1
            }
            Err(_) => {
                registry.remove(&handle);
                error("Rust panic contained; handle retired");
                -1
            }
        }
    })
}
fn dimensions(width: u32, height: u32, scale: f32) -> Result<(), String> {
    if width == 0
        || height == 0
        || width > 8192
        || height > 8192
        || !scale.is_finite()
        || !(0.5..=4.0).contains(&scale)
    {
        Err("Invalid surface dimensions or scale".into())
    } else {
        Ok(())
    }
}
#[unsafe(no_mangle)]
pub extern "C" fn kr_abi_version() -> u32 {
    11
}
/// # Safety
/// `layer` is a CAMetalLayer on iOS or ANativeWindow on Android.
/// The native owner retains it until kr_destroy completes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn kr_create(layer: *mut c_void, width: u32, height: u32, scale: f32) -> u64 {
    boundary(0, || {
        if let Err(message) = dimensions(width, height, scale) {
            error(message);
            return 0;
        }
        if layer.is_null() {
            error("Null native surface");
            return 0;
        }
        #[cfg(any(target_os = "ios", target_os = "android"))]
        {
            let result = (|| -> Result<Engine, Box<dyn std::error::Error>> {
                #[cfg(target_os = "ios")]
                let backends = wgpu::Backends::METAL;
                #[cfg(target_os = "android")]
                let backends = wgpu::Backends::VULKAN;
                let instance = wgpu::Instance::new(wgpu::InstanceDescriptor {
                    backends,
                    ..wgpu::InstanceDescriptor::new_without_display_handle()
                });
                // SAFETY: caller retains the layer, serial owner drops surface before releasing it.
                #[cfg(target_os = "ios")]
                let surface = unsafe {
                    instance
                        .create_surface_unsafe(wgpu::SurfaceTargetUnsafe::CoreAnimationLayer(layer))
                }?;
                // SAFETY: JNI owns an acquired ANativeWindow until after kr_destroy.
                #[cfg(target_os = "android")]
                let surface = unsafe {
                    use wgpu::rwh::{
                        AndroidDisplayHandle, AndroidNdkWindowHandle, RawDisplayHandle,
                        RawWindowHandle,
                    };
                    let window = std::ptr::NonNull::new(layer).ok_or("Null ANativeWindow")?;
                    instance.create_surface_unsafe(wgpu::SurfaceTargetUnsafe::RawHandle {
                        raw_display_handle: Some(RawDisplayHandle::Android(
                            AndroidDisplayHandle::new(),
                        )),
                        raw_window_handle: RawWindowHandle::AndroidNdk(
                            AndroidNdkWindowHandle::new(window),
                        ),
                    })
                }?;
                let surface = pollster::block_on(SurfaceRenderer::new(
                    instance, surface, width, height, scale,
                ))?;
                Ok(Engine {
                    tuning: Default::default(),
                    tuning_sequence: 0,
                    tuning_handoff: false,
                    scroll: FollowScroll::default(),
                    appearance: crate::appearance::AppearanceState::default(),
                    following: true,
                    blur: BlurRamp::default(),
                    timeline: Timeline::default(),
                    lines: Vec::new(),
                    fonts: crate::typography::Fonts::default(),
                    settings: None,
                    credits: None,
                    empty: None,
                    empty_scene: None,
                    overlay: vello::Scene::new(),
                    atlas_frame: crate::glyph_atlas::AtlasFrame::default(),
                    layout: None,
                    layout_key: String::new(),
                    track_id: String::new(),
                    render_epoch: None,
                    reduce_motion: false,
                    content_update: ContentUpdate::Clear,
                    crossfading: false,
                    saved_manual_anchor: None,
                    restore_manual_after_empty: false,
                    layout_cache: crate::scene::LayoutCache::default(),
                    scene: vello::Scene::new(),
                    scale,
                    metrics: Metrics {
                        #[cfg(any(test, feature = "dev-render-metrics"))]
                        capabilities: surface.capabilities(),
                        width,
                        height,
                        gpu_interval_ms: -1.0,
                        ..Metrics::default()
                    },
                    #[cfg(not(test))]
                    surface,
                    #[cfg(test)]
                    surface: TestSurface::new(Some(surface)),
                })
            })();
            match result {
                Ok(engine) => {
                    let id = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    engines()
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .insert(id, engine);
                    id
                }
                Err(message) => {
                    error(message);
                    0
                }
            }
        }
        #[cfg(not(any(target_os = "ios", target_os = "android")))]
        {
            error("Rust native surfaces require an iOS or Android build");
            0
        }
    })
}
/// # Safety
/// Both font buffers must remain readable for this call. Rust copies and owns them.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn kr_set_fonts(
    handle: u64,
    regular: *const u8,
    regular_len: usize,
    bold: *const u8,
    bold_len: usize,
) -> i32 {
    with(handle, |engine| {
        if regular.is_null()
            || bold.is_null()
            || regular_len == 0
            || bold_len == 0
            || regular_len > 16_000_000
            || bold_len > 16_000_000
            || !engine.lines.is_empty()
        {
            return Err("Invalid font buffers or fonts changed after track preparation".into());
        }
        // SAFETY: caller provides live Data buffers, bounded above before reading.
        let (regular, bold) = unsafe {
            (
                std::slice::from_raw_parts(regular, regular_len),
                std::slice::from_raw_parts(bold, bold_len),
            )
        };
        engine.fonts.register(regular, bold)?;
        Ok(0)
    })
}
/// Returns required UTF8 buffer capacity including NUL. No partial output is written.
/// # Safety
/// When non-null, out must be writable for capacity bytes; nil/0 queries the size.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn kr_copy_layout_json(handle: u64, out: *mut u8, capacity: usize) -> usize {
    #[cfg(not(any(test, feature = "dev-render-metrics")))]
    {
        let _ = (handle, out, capacity);
        0
    }
    #[cfg(any(test, feature = "dev-render-metrics"))]
    {
        boundary(0, || {
            let mut registry = engines().lock().unwrap_or_else(|e| e.into_inner());
            let Some(engine) = registry.get_mut(&handle) else {
                error("Unknown renderer handle");
                return 0;
            };
            let Some(layout) = &mut engine.layout else {
                error("No prepared layout");
                return 0;
            };
            // SAFETY: the caller supplies the output buffer described by this ABI.
            match unsafe { copy_layout_receipt(layout, out, capacity) } {
                Ok(needed) => needed,
                Err(message) => {
                    error(message);
                    0
                }
            }
        })
    }
}
// SAFETY: a non-null output must be writable for capacity bytes.
#[cfg(any(test, feature = "dev-render-metrics"))]
unsafe fn copy_layout_receipt(
    layout: &mut TrackScene,
    out: *mut u8,
    capacity: usize,
) -> Result<usize, String> {
    let json = layout
        .layout_json()
        .map_err(|e| format!("Layout diagnostics failed: {e}"))?;
    let needed = json.len() + 1;
    if !out.is_null() && capacity >= needed {
        // SAFETY: the advertised capacity covers the bytes and NUL terminator.
        unsafe {
            std::ptr::copy_nonoverlapping(json.as_ptr(), out, json.len());
            *out.add(json.len()) = 0;
        }
    }
    Ok(needed)
}
/// # Safety
/// `bytes` must reference `length` readable bytes for this call. No buffer is retained.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn kr_set_track(handle: u64, bytes: *const u8, length: usize) -> i32 {
    with(handle, |engine| {
        if bytes.is_null() || length > 2_000_000 {
            return Err("Invalid track buffer".into());
        }
        // SAFETY: native caller supplies a live Data buffer for the duration of the call.
        let packet = TrackPacket::parse(unsafe { std::slice::from_raw_parts(bytes, length) })?;
        if packet.generation <= engine.timeline.generation {
            return Ok(1);
        }
        let generation = packet.generation;
        let track_id = packet.track_id.clone();
        let render_epoch = packet.render_epoch;
        let reduce_motion = packet.reduce_motion;
        let track_changed = track_id != engine.track_id || render_epoch != engine.render_epoch;
        let credits = packet.credits.clone();
        let settings = packet
            .settings
            .clone()
            .ok_or("ABI6 requires explicit style settings")?;
        if packet.lines.iter().any(|line| {
            line.paint
                .as_ref()
                .into_iter()
                .chain(line.backgrounds.iter())
                .any(|p| p.words.iter().any(|w| w.appearance.is_none()))
        }) {
            return Err("ABI8 requires prepared voice metadata".into());
        }
        let empty = packet.empty.clone();
        let lines = packet.into_lines();
        if let Some(empty) = empty {
            let content_changed = track_changed || engine.empty.as_ref() != Some(&empty);
            if !content_changed {
                engine.revise_content(generation, render_epoch, reduce_motion, false, false);
                return Ok(0);
            }
            engine.empty_scene = Some(crate::credits::empty_scene(
                &empty,
                engine.metrics.width,
                engine.metrics.height,
                engine.scale,
                &mut engine.fonts,
            ));
            engine.empty = Some(empty);
            if !track_changed
                && !engine.following
                && !engine.restore_manual_after_empty
                && let Some(layout) = &engine.layout
            {
                engine.saved_manual_anchor =
                    Some(layout.save_manual_anchor(engine.scroll.position()));
            }
            engine.layout = None;
            engine.restore_manual_after_empty = false;
            engine.lines.clear();
            engine.layout_key.clear();
            engine.track_id = track_id;
            engine.settings = Some(settings);
            engine.credits = None;
            if track_changed {
                reset_track_scroll(&mut engine.scroll, &mut engine.following, true);
                engine.blur.reset();
            }
            engine.appearance.reset();
            engine.metrics.next_cue_native_ms = -1.0;
            engine.revise_content(generation, render_epoch, reduce_motion, track_changed, true);
            return Ok(0);
        }
        #[cfg(any(test, feature = "dev-render-metrics"))]
        let started = Instant::now();
        let geometry = engine.geometry_tuning(settings.style);
        let key = layout_key(
            &track_id,
            &lines,
            &settings,
            engine.metrics.width,
            engine.metrics.height,
            engine.scale,
            credits.as_ref(),
            geometry,
        )?;
        if !track_changed && engine.layout.is_some() && engine.layout_key == key {
            engine.revise_content(generation, render_epoch, reduce_motion, false, false);
            return Ok(0);
        }
        let mut layout = if let Some(cached) = engine.layout_cache.take(&key) {
            cached
        } else {
            TrackScene::with_fonts_geometry(
                lines.clone(),
                engine.metrics.width,
                engine.metrics.height,
                engine.scale,
                Some(&settings),
                credits.as_ref(),
                &mut engine.fonts,
                geometry,
            )
            .map_err(|e| e.to_string())?
        };
        if track_changed {
            reset_track_scroll(&mut engine.scroll, &mut engine.following, true);
            engine.blur.reset();
        }
        let restore_manual = !track_changed
            && !engine.following
            && (engine.empty.is_some() || engine.restore_manual_after_empty);
        let deferred_snap = restore_manual && engine.scroll.explicit_snap_pending();
        replace_track_scroll(
            &mut engine.scroll,
            engine.layout.as_ref(),
            &mut layout,
            !track_changed && !restore_manual,
            engine.following,
            engine.metrics.position_ms,
        )?;
        if deferred_snap {
            engine.scroll.snap_next();
        }
        engine.restore_manual_after_empty = restore_manual;
        engine.empty = None;
        engine.empty_scene = None;
        #[cfg(any(test, feature = "dev-render-metrics"))]
        {
            engine.metrics.layout_ms = started.elapsed().as_secs_f64() * 1000.0;
        }
        engine.lines = lines;
        engine.track_id = track_id;
        engine.settings = Some(settings);
        engine.credits = credits;
        if let Some(old) = engine.layout.take() {
            engine
                .layout_cache
                .insert(std::mem::take(&mut engine.layout_key), old);
        }
        engine.layout_key = key;
        engine.layout = Some(layout);
        engine.appearance.reset();
        engine.revise_content(generation, render_epoch, reduce_motion, track_changed, true);
        Ok(0)
    })
}

/// Preserve a live return or map the visible viewport into a replacement.
pub(crate) fn replace_track_scroll(
    scroll: &mut FollowScroll,
    previous: Option<&TrackScene>,
    next: &mut TrackScene,
    same_track: bool,
    following: bool,
    time: f64,
) -> Result<(), String> {
    // Cached variants must not retain an anchor from an earlier activation.
    next.clear_manual_anchor();
    let pending_snap = same_track && scroll.explicit_snap_pending();
    let previous = previous.filter(|_| same_track);
    let same_rows = previous.is_some_and(|old| {
        old.lines().len() == next.lines().len()
            && old.lines().iter().zip(next.lines()).all(|(a, b)| {
                a.text == b.text
                    && a.start == b.start
                    && a.end == b.end
                    && a.background_end == b.background_end
            })
    });
    if let Some(old) = previous
        && same_rows
        && following
        && scroll.returning()
        && old.style() == next.style()
    {
        remap_return_layout(scroll, old, next, time)?;
        scroll.configure(
            next.style().expect("return has an AMLL style"),
            f64::from(next.scale),
            next.lines().len(),
        );
        return Ok(());
    }
    let position = if let Some(old) = previous {
        if following {
            next.remap_replacement_follow(old, scroll.position(), time, same_rows)
                .map_err(|e| e.to_string())?
        } else {
            let offset = if same_rows {
                next.remap_manual_scroll(old, scroll.position(), time)
            } else {
                next.remap_replacement_manual(old, scroll.position(), time)
            };
            Some(offset.map_err(|e| e.to_string())?)
        }
    } else if same_track && !following {
        next.prepare(time).map_err(|e| e.to_string())?;
        Some(next.scroll_target(time))
    } else {
        None
    };
    scroll.configure(
        next.style().unwrap_or(crate::typography::Style::Spicy),
        f64::from(next.scale),
        next.lines().len(),
    );
    scroll.reset();
    if let Some(position) = position {
        if following {
            scroll.restore_follow_position(position);
        } else {
            scroll.restore_manual(position, next.max_scroll(), f64::from(next.height));
        }
    }
    if pending_snap {
        scroll.snap_next();
    }
    Ok(())
}

pub(crate) fn resize_track_scroll(
    scroll: &mut FollowScroll,
    previous: &TrackScene,
    next: &mut TrackScene,
    following: bool,
    time: f64,
    ratio: f64,
) -> Result<(), String> {
    next.clear_manual_anchor();
    let manual = if following {
        None
    } else {
        Some(
            next.remap_manual_scroll(previous, scroll.position(), time)
                .map_err(|e| e.to_string())?,
        )
    };
    if scroll.returning() {
        remap_return_layout(scroll, previous, next, time)?;
    } else {
        scroll.remap(
            previous.scroll_target(time),
            next.scroll_target(time),
            ratio,
        );
    }
    scroll.configure(
        next.style().unwrap_or(crate::typography::Style::Spicy),
        f64::from(next.scale),
        next.lines().len(),
    );
    if let Some(position) = manual {
        scroll.relocate_manual(position, next.max_scroll(), f64::from(next.height));
    }
    Ok(())
}

/// The lyric origin is independent of the viewport's alignment anchor.
/// Capture it and the pixel tangent before changing geometry.
struct ReturnAnchor {
    row: usize,
    screen_y: f64,
    velocity: f64,
    offset: f64,
    coordinate: f64,
    slope: f64,
}

impl ReturnAnchor {
    fn capture(layout: &TrackScene, scroll: &FollowScroll, time: f64) -> Self {
        let offset = scroll.position();
        let row = layout.return_anchor_row(offset);
        let (coordinate, slope) = layout.return_coordinate(offset);
        Self {
            row,
            screen_y: layout.painted_row_top(time, row) - offset,
            velocity: scroll.return_tangent() * slope,
            offset,
            coordinate,
            slope,
        }
    }

    fn offset(&self, layout: &TrackScene, time: f64) -> f64 {
        layout.painted_row_top(time, self.row) - self.screen_y
    }

    fn apply(&self, layout: &TrackScene, scroll: &mut FollowScroll, time: f64) {
        let offset = self.offset(layout, time);
        let (coordinate, slope) = layout.return_coordinate(offset);
        scroll.relocate_return(offset, f64::from(layout.height));
        if (offset - self.offset).abs() > 1e-8
            || (coordinate - self.coordinate).abs() > 1e-8
            || (slope - self.slope).abs() > 1e-8
        {
            scroll.rebase_return(coordinate, self.velocity / slope, slope);
        }
    }
}

fn remap_return_layout(
    scroll: &mut FollowScroll,
    previous: &TrackScene,
    next: &mut TrackScene,
    time: f64,
) -> Result<(), String> {
    let anchor = ReturnAnchor::capture(previous, scroll, time);
    next.prepare_return_resize(time, anchor.row, anchor.screen_y)
        .map_err(|e| e.to_string())?;
    anchor.apply(next, scroll, time);
    Ok(())
}

/// A new song starts a fresh follow owner. Same-track packet revisions for
/// translation, credits or layout keep the user's manual ownership.
fn reset_track_scroll(scroll: &mut FollowScroll, following: &mut bool, track_changed: bool) {
    scroll.reset();
    if track_changed {
        scroll.resume_follow();
        *following = true;
    }
}

// Internal monotonic input clock. No cross-language clock or ABI change.
fn gesture_clock_ms() -> f64 {
    static START: OnceLock<Instant> = OnceLock::new();
    START.get_or_init(Instant::now).elapsed().as_secs_f64() * 1000.0
}
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments, reason = "Narrow numeric C ABI")]
pub extern "C" fn kr_set_anchor(
    handle: u64,
    generation: u64,
    sequence: u64,
    position_ms: f64,
    sampled_native_ms: f64,
    now_native_ms: f64,
    playing: bool,
    rate: f64,
    snap: bool,
) -> i32 {
    with(handle, |engine| {
        let accepted = engine.timeline.anchor(
            generation,
            sequence,
            position_ms,
            sampled_native_ms,
            now_native_ms,
            playing,
            rate,
        )?;
        if accepted && snap {
            // Explicit seeks/track discontinuities teleport instead of
            // traversing every intervening line.
            engine.scroll.snap_next();
            engine.appearance.reset();
        }
        Ok(if accepted { 0 } else { 1 })
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn kr_resize(handle: u64, width: u32, height: u32, scale: f32) -> i32 {
    with(handle, |engine| {
        dimensions(width, height, scale)?;
        if (width, height, scale) == (engine.metrics.width, engine.metrics.height, engine.scale) {
            return Ok(0);
        }
        #[cfg(any(test, feature = "dev-render-metrics"))]
        let started = Instant::now();
        let position = engine.metrics.position_ms;
        let geometry = engine
            .settings
            .as_ref()
            .map_or_else(Default::default, |settings| {
                engine.geometry_tuning(settings.style)
            });
        let key = engine
            .settings
            .as_ref()
            .map(|settings| {
                layout_key(
                    &engine.track_id,
                    &engine.lines,
                    settings,
                    width,
                    height,
                    scale,
                    engine.credits.as_ref(),
                    geometry,
                )
            })
            .transpose()?
            .unwrap_or_default();
        let mut layout = if engine.lines.is_empty() {
            None
        } else if let Some(cached) = engine.layout_cache.take(&key) {
            Some(cached)
        } else {
            Some(
                TrackScene::with_fonts_geometry(
                    engine.lines.clone(),
                    width,
                    height,
                    scale,
                    engine.settings.as_ref(),
                    engine.credits.as_ref(),
                    &mut engine.fonts,
                    geometry,
                )
                .map_err(|e| e.to_string())?,
            )
        };
        let carry_transition = engine.carry_tuning_transition();
        engine
            .surface
            .resize_with_transition(width, height, scale, carry_transition)
            .map_err(|e| e.to_string())?;
        engine.content_update = if carry_transition {
            ContentUpdate::Fade
        } else {
            ContentUpdate::Clear
        };
        engine.crossfading = false;
        if let (Some(previous), Some(layout)) = (engine.layout.as_ref(), &mut layout) {
            resize_track_scroll(
                &mut engine.scroll,
                previous,
                layout,
                engine.following,
                position,
                f64::from(scale / engine.scale),
            )?;
        }
        if let Some(old) = engine.layout.take() {
            engine
                .layout_cache
                .insert(std::mem::take(&mut engine.layout_key), old);
        }
        engine.layout_key = key;
        engine.layout = layout;
        engine.appearance.reset();
        if let Some(empty) = &engine.empty {
            engine.empty_scene = Some(crate::credits::empty_scene(
                empty,
                width,
                height,
                scale,
                &mut engine.fonts,
            ));
        }
        engine.scale = scale;
        engine.metrics.width = width;
        engine.metrics.height = height;
        #[cfg(any(test, feature = "dev-render-metrics"))]
        {
            engine.metrics.layout_ms = started.elapsed().as_secs_f64() * 1000.0;
        }
        Ok(0)
    })
}
/// Skia auto-follow ownership. Disabling freezes the viewport at its current
/// visual offset; enabling lets the next frame ease toward the authoritative one.
#[unsafe(no_mangle)]
pub extern "C" fn kr_set_following(handle: u64, following: bool) -> i32 {
    with(handle, |engine| {
        // A footer tap can take manual ownership without a drag or fling.
        // Retain the current offset within the live scene's scroll bounds.
        if engine.following
            && !following
            && let Some(layout) = &engine.layout
        {
            engine
                .scroll
                .set_manual_bounds(layout.max_scroll(), f64::from(layout.height));
        }
        engine.following = following;
        if following {
            engine.saved_manual_anchor = None;
            engine.restore_manual_after_empty = false;
            engine.scroll.resume_follow();
            if let Some(layout) = &mut engine.layout {
                layout.clear_manual_anchor();
            }
            engine.blur.restore();
        } else {
            engine.blur.sharp();
        }
        Ok(0)
    })
}
/// Manual drag delta in logical points. Also takes follow ownership like Skia's
/// `onTouchStart`/`onScrollBeginDrag` path.
#[unsafe(no_mangle)]
pub extern "C" fn kr_scroll_by(handle: u64, dy: f64) -> i32 {
    with(handle, |engine| {
        if !dy.is_finite() {
            return Err("Invalid scroll delta".into());
        }
        let position_ms = if engine.restore_manual_after_empty {
            let position = engine.timeline.position_at_input();
            engine.restore_pending_manual(position)?;
            position
        } else {
            engine.metrics.position_ms
        };
        let max_offset = engine.layout.as_ref().map_or(0.0, TrackScene::max_scroll);
        if let Some(layout) = &mut engine.layout {
            layout.clear_manual_anchor();
        }
        let scale = f64::from(engine.scale.max(0.001));
        let viewport = f64::from(engine.metrics.height);
        let target = release_target(
            engine.layout.as_ref(),
            engine.timeline.anchored,
            engine.metrics.generation,
            engine.timeline.generation,
            position_ms,
        );
        engine
            .scroll
            .note_manual_input(dy * scale, target, gesture_clock_ms());
        engine.scroll.drag(dy * scale, max_offset, viewport);
        engine.following = false;
        engine.blur.sharp();
        Ok(0)
    })
}
/// Release recapture needs an anchored timeline whose generation matches the
/// prepared layout. Without both, the current offset is not an active target.
fn release_target(
    layout: Option<&TrackScene>,
    anchored: bool,
    layout_generation: u64,
    timeline_generation: u64,
    position_ms: f64,
) -> Option<f64> {
    if !anchored || layout_generation != timeline_generation {
        return None;
    }
    layout.map(|layout| layout.scroll_target(position_ms))
}

/// Manual fling velocity in logical points per millisecond. Negative values
/// move content up (finger swiped up); the native model owns deceleration.
/// `native_ms` is the release monotonic clock, so an anchor accepted after the
/// last rendered frame still classifies the current song time. Returns 1 when
/// the release re-engaged auto-follow, 0 when it stayed manual.
#[unsafe(no_mangle)]
pub extern "C" fn kr_fling(handle: u64, velocity: f64, native_ms: f64) -> i32 {
    with(handle, |engine| {
        if !velocity.is_finite() || !native_ms.is_finite() || native_ms < 0.0 {
            return Err("Invalid fling release".into());
        }
        if engine.restore_manual_after_empty {
            engine.restore_pending_manual(engine.timeline.position(native_ms))?;
        }
        let max_offset = engine.layout.as_ref().map_or(0.0, TrackScene::max_scroll);
        if let Some(layout) = &mut engine.layout {
            layout.clear_manual_anchor();
        }
        let scale = f64::from(engine.scale.max(0.001));
        let viewport = f64::from(engine.metrics.height);
        // A release close to the active line hands ownership back to follow.
        // A far release keeps manual ownership, and an active drag never
        // reaches this path because `kr_scroll_by` only freezes follow.
        let target = release_target(
            engine.layout.as_ref(),
            engine.timeline.anchored,
            engine.metrics.generation,
            engine.timeline.generation,
            engine.timeline.position(native_ms),
        );
        let resume = engine.scroll.release(
            velocity * scale,
            max_offset,
            viewport,
            target,
            gesture_clock_ms(),
        );
        engine.following = resume;
        if resume {
            engine.scroll.resume_follow();
            engine.blur.restore();
        } else {
            engine.blur.sharp();
        }
        Ok(if resume { 1 } else { 0 })
    })
}
/// Logical surface point to row index or ABI10 footer target from the shared layout.
#[unsafe(no_mangle)]
pub extern "C" fn kr_hit_test(handle: u64, x: f64, y: f64) -> i32 {
    if !x.is_finite() || !y.is_finite() {
        error("Invalid hit-test point");
        return -1;
    }
    with(handle, |engine| {
        // During the handoff the visible row can still be from the outgoing
        // layout. Only the fully incoming frame owns tap and footer targets.
        if engine.hit_waits_for_present() {
            // Negotiated transition packets opt in to a temporary unavailable
            // hit. Native owners translate it before resolving the Expo call.
            return Ok(if engine.render_epoch.is_some() {
                -5
            } else {
                -1
            });
        }
        let Some(layout) = engine.layout.as_ref() else {
            return Ok(-1);
        };
        let footer = layout.footer_hit(
            x * f64::from(engine.scale),
            y * f64::from(engine.scale),
            engine.scroll.position(),
            engine.metrics.position_ms,
        );
        if footer != -1 {
            return Ok(footer);
        }
        Ok(layout
            .hit_test(
                y * f64::from(engine.scale),
                engine.scroll.position(),
                engine.scroll.row_adjustments(),
                engine.metrics.position_ms,
            )
            .map_or(-1, |index| index as i32))
    })
}
struct PreparedDrawable<T> {
    drawable: T,
    native_ms: f64,
    #[cfg(any(test, feature = "dev-render-metrics"))]
    preparation_ms: f64,
    return_frame: Option<ReturnFrame>,
}

pub(crate) fn preview_return(
    layout: &TrackScene,
    scroll: &FollowScroll,
    destination: ReturnTarget,
    motion_ms: f64,
) -> Option<ReturnFrame> {
    let target = layout.resolve_return_target(destination);
    let (coordinate, _) = layout.return_coordinate(target);
    let (position, height) = layout.return_coordinate(scroll.position());
    let mut frame = scroll.preview_return_in(
        coordinate,
        position,
        target - scroll.position(),
        height,
        motion_ms,
    )?;
    frame.position = layout.return_offset(frame.position);
    Some(frame)
}

fn prepare_return_frame(
    layout: &mut TrackScene,
    scroll: &mut FollowScroll,
    timing: ReturnTiming,
    destination: ReturnTarget,
    motion_ms: f64,
) -> Result<(bool, Option<ReturnFrame>), String> {
    let displayed = scroll.position();
    let time = timing.target.time;
    let anchor = ReturnAnchor::capture(layout, scroll, time);
    let preview = preview_return(layout, scroll, destination, motion_ms);
    let playback = layout
        .prepare_return_playback(timing, displayed, preview.map_or(displayed, |p| p.position))
        .map_err(|e| e.to_string())?;
    let endpoint = if destination.time != time {
        layout
            .prepare_return_endpoint(
                destination,
                timing,
                displayed,
                preview.map_or(displayed, |p| p.position),
                &playback,
            )
            .map_err(|e| e.to_string())?
    } else {
        0..0
    };
    anchor.apply(layout, scroll, time);

    for _ in 0..2 {
        let Some(next) = preview_return(layout, scroll, destination, motion_ms) else {
            return Ok((true, None));
        };
        if layout.return_viewport_ready(timing, next.position) {
            return Ok((true, Some(next)));
        }
        layout
            .prepare_return_viewport(
                timing,
                scroll.position(),
                next.position,
                &playback,
                endpoint.clone(),
            )
            .map_err(|e| e.to_string())?;
        anchor.apply(layout, scroll, time);
    }
    let next = preview_return(layout, scroll, destination, motion_ms);
    let covered = next.is_none_or(|frame| layout.return_viewport_ready(timing, frame.position));
    Ok((covered, next))
}

/// Never shape with a drawable held. A stall crossing a geometry boundary
/// retires that drawable before retrying. Rebase a manual offset as soon as
/// geometry changes, even if acquisition fails. No animation is sampled here.
fn prepare_drawable<T>(
    layout: &mut TrackScene,
    timeline: &Timeline,
    mut scroll: Option<(&mut FollowScroll, bool)>,
    max_return_step_ms: f64,
    mut clock: impl FnMut() -> f64,
    mut acquire: impl FnMut() -> Result<Option<T>, String>,
) -> Result<Option<PreparedDrawable<T>>, String> {
    #[cfg(any(test, feature = "dev-render-metrics"))]
    let mut preparation_ms = 0.0;
    for _ in 0..2 {
        let prepared_ms = clock();
        let position = timeline.position(prepared_ms);
        #[cfg(any(test, feature = "dev-render-metrics"))]
        let started = Instant::now();
        let timing = match &scroll {
            Some((scroll, true)) if scroll.may_prepare_return() => {
                Some(layout.return_timing(position))
            }
            _ => None,
        };
        let (covered, return_frame) = match (&mut scroll, timing) {
            (Some((scroll, true)), Some(timing)) => {
                let delay_ms = scroll.return_delay(prepared_ms, max_return_step_ms);
                // Only the motion deadline moves after a stall. Playback
                // corrections before the original cue deadline still apply.
                // Once it passes, new cues belong to ordinary follow.
                let arrival = scroll.return_cue_deadline().map(|deadline| {
                    if prepared_ms < deadline {
                        timeline.position(deadline)
                    } else {
                        scroll
                            .return_deadline_playback()
                            .unwrap_or_else(|| timeline.position(deadline))
                    }
                });
                let destination = arrival
                    .filter(|arrive| *arrive != position)
                    .map_or(timing.target, |arrive| layout.return_target_at(arrive));
                let (covered, mut frame) = prepare_return_frame(
                    layout,
                    scroll,
                    timing,
                    destination,
                    prepared_ms - delay_ms,
                )?;
                if let Some(frame) = &mut frame {
                    frame.delay_by(delay_ms);
                    frame.project_deadline(|deadline| {
                        arrival.unwrap_or_else(|| timeline.position(deadline))
                    });
                }
                (covered, frame)
            }
            (Some((scroll, false)), _) => {
                let offset = layout
                    .prepare_manual_frame(position, scroll.position())
                    .map_err(|e| e.to_string())?;
                scroll.relocate_manual(offset, layout.max_scroll(), f64::from(layout.height));
                (true, None)
            }
            _ => {
                layout.prepare(position).map_err(|e| e.to_string())?;
                (true, None)
            }
        };
        #[cfg(any(test, feature = "dev-render-metrics"))]
        {
            preparation_ms += started.elapsed().as_secs_f64() * 1000.0;
        }
        if !covered {
            continue;
        }
        let key = timing.map_or_else(|| layout.preparation_key(position), |timing| timing.key);
        let Some(drawable) = acquire()? else {
            return Ok(None);
        };
        let acquired_ms = clock();
        if return_frame.is_some() {
            // Draw exactly the prepared pose and playback instant. Even if
            // acquisition crossed a cue, both still describe covered geometry.
            return Ok(Some(PreparedDrawable {
                drawable,
                native_ms: prepared_ms,
                #[cfg(any(test, feature = "dev-render-metrics"))]
                preparation_ms,
                return_frame,
            }));
        }
        let acquired_position = timeline.position(acquired_ms);
        let acquired_timing = timing.map(|timing| {
            if acquired_position == position {
                timing
            } else {
                layout.return_timing(acquired_position)
            }
        });
        let acquired_key = if acquired_position == position {
            key
        } else {
            acquired_timing.map_or_else(
                || layout.preparation_key(acquired_position),
                |timing| timing.key,
            )
        };
        if acquired_key == key {
            let begins_return = match (&scroll, acquired_timing) {
                (Some((scroll, true)), Some(timing)) => {
                    preview_return(layout, scroll, timing.target, acquired_ms).is_some()
                }
                _ => false,
            };
            let native_ms = if begins_return {
                prepared_ms
            } else {
                acquired_ms
            };
            return Ok(Some(PreparedDrawable {
                drawable,
                native_ms,
                #[cfg(any(test, feature = "dev-render-metrics"))]
                preparation_ms,
                return_frame,
            }));
        }
        drop(drawable);
    }
    // No drawable for a fully prepared current frame. The native owner's
    // existing bounded unavailable-drawable retry supplies another fresh clock.
    Ok(None)
}

#[cfg(test)]
pub(crate) fn manual_frame_for_test(
    layout: &mut TrackScene,
    scroll: &mut FollowScroll,
    time: f64,
    native_ms: f64,
) -> f64 {
    let mut timeline = Timeline::default();
    timeline.replace(1);
    timeline
        .anchor(1, 1, time, native_ms, native_ms, false, 1.0)
        .unwrap();
    prepare_drawable(
        layout,
        &timeline,
        Some((&mut *scroll, false)),
        f64::INFINITY,
        || native_ms,
        || Ok(Some(())),
    )
    .unwrap()
    .unwrap();
    scroll.sample(
        &layout.scroll_command(time, scroll.position()),
        native_ms,
        false,
    )
}

#[cfg(test)]
pub(crate) fn return_frame_for_test(
    layout: &mut TrackScene,
    scroll: &mut FollowScroll,
    time: f64,
    clock: impl FnMut() -> f64,
    acquire: impl FnMut() -> Result<Option<()>, String>,
) -> Option<(f64, f64, f64)> {
    let mut timeline = Timeline::default();
    timeline.replace(1);
    timeline.anchor(1, 1, time, 0.0, 0.0, false, 1.0).unwrap();
    return_frame_with_timeline_for_test(layout, scroll, &timeline, clock, acquire)
}

#[cfg(test)]
pub(crate) fn return_frame_with_timeline_for_test(
    layout: &mut TrackScene,
    scroll: &mut FollowScroll,
    timeline: &Timeline,
    clock: impl FnMut() -> f64,
    acquire: impl FnMut() -> Result<Option<()>, String>,
) -> Option<(f64, f64, f64)> {
    // Geometry tests sample specific points on the curve, independently of
    // live submission cadence.
    let prepared = prepare_drawable(
        layout,
        timeline,
        Some((&mut *scroll, true)),
        f64::INFINITY,
        clock,
        acquire,
    )
    .unwrap()?;
    let offset = apply_prepared_scroll(
        layout,
        scroll,
        prepared.return_frame,
        timeline.position(prepared.native_ms),
        prepared.native_ms,
        true,
    );
    Some((offset, prepared.preparation_ms, prepared.native_ms))
}

fn apply_prepared_scroll(
    layout: &TrackScene,
    scroll: &mut FollowScroll,
    frame: Option<ReturnFrame>,
    position: f64,
    native_ms: f64,
    following: bool,
) -> f64 {
    if let Some(frame) = frame {
        scroll.commit_return(frame, native_ms);
        if scroll.returning() {
            return scroll.position();
        }
        // Start ordinary follow at zero elapsed time on the covered pose.
        // This frame still paints the landing while the spring schedules its
        // first movement for the next display sample.
    }
    let command = layout.scroll_command(position, scroll.position());
    if following {
        scroll.sample_ordinary_follow(&command, native_ms)
    } else {
        scroll.sample(&command, native_ms, false)
    }
}

#[cfg(test)]
pub(crate) fn compose_live_frame(
    layout: &TrackScene,
    scroll: &FollowScroll,
    appearance: &mut crate::appearance::AppearanceState,
    (scene, overlay): (&mut vello::Scene, &mut vello::Scene),
    time: f64,
    native_ms: f64,
    (playing, rate): (bool, f64),
) -> ((f32, f32), crate::scheduling::FrameSchedule) {
    compose_live_pose(
        layout,
        (
            scroll.position(),
            scroll.row_adjustments(),
            scroll.animating(),
        ),
        appearance,
        (scene, overlay),
        time,
        native_ms,
        (playing, rate),
    )
}

pub(crate) fn frame_reuse_permitted(
    schedule_continuous: bool,
    blur_animating: bool,
    crossfading: bool,
    tuning_handoff: bool,
    content_update: ContentUpdate,
) -> bool {
    !(schedule_continuous
        || blur_animating
        || crossfading
        || tuning_handoff
        || content_update != ContentUpdate::Keep)
}

#[cfg(any(test, feature = "dev-render-metrics"))]
pub(crate) fn compose_live_pose(
    layout: &TrackScene,
    pose: (f64, &[f64], bool),
    appearance: &mut crate::appearance::AppearanceState,
    scenes: (&mut vello::Scene, &mut vello::Scene),
    time: f64,
    native_ms: f64,
    clock: (bool, f64),
) -> ((f32, f32), crate::scheduling::FrameSchedule) {
    let mut atlas_frame = crate::glyph_atlas::AtlasFrame::default();
    compose_live_pose_atlas(
        layout,
        pose,
        appearance,
        scenes,
        &mut atlas_frame,
        time,
        native_ms,
        clock,
    )
}

#[allow(
    clippy::too_many_arguments,
    reason = "Shared live scheduling, scene, overlay, and atlas pose emission"
)]
pub(crate) fn compose_live_pose_atlas(
    layout: &TrackScene,
    (offset, adjust, scroll_animating): (f64, &[f64], bool),
    appearance: &mut crate::appearance::AppearanceState,
    (scene, overlay): (&mut vello::Scene, &mut vello::Scene),
    atlas_frame: &mut crate::glyph_atlas::AtlasFrame,
    time: f64,
    native_ms: f64,
    (playing, rate): (bool, f64),
) -> ((f32, f32), crate::scheduling::FrameSchedule) {
    let effect = crate::appearance::LIVE_EFFECT;
    appearance.prepare(layout, time, native_ms);
    appearance.advance(layout, time, native_ms, playing, effect);
    let (band, atlas) =
        layout.frame_appearance_atlas(time, offset, adjust, appearance, scene, effect);
    *atlas_frame = atlas;
    layout.frame_overlay(time, offset, overlay);
    let schedule = layout.frame_schedule(
        time,
        offset,
        adjust,
        appearance,
        scroll_animating,
        playing && rate > 0.0,
    );
    (band, schedule)
}

#[allow(
    clippy::too_many_arguments,
    reason = "The key describes an explicit layout allocation"
)]
fn layout_key(
    track_id: &str,
    lines: &[Line],
    settings: &crate::typography::Settings,
    width: u32,
    height: u32,
    scale: f32,
    credits: Option<&crate::live::Credits>,
    geometry: crate::typography::GeometryTuning,
) -> Result<String, String> {
    let key = crate::scene::LayoutCache::key_with_credits(
        track_id, lines, settings, width, height, scale, credits,
    )
    .map_err(|error| error.to_string())?;
    if geometry != Default::default() {
        use sha2::Digest;
        let effective = serde_json::to_vec(&geometry).map_err(|error| error.to_string())?;
        return Ok(format!("{key}:{:x}", sha2::Sha256::digest(effective)));
    }
    Ok(key)
}

enum TuningPose {
    Follow(f64),
    Return(ReturnAnchor),
    Manual { position: f64, target_delta: f64 },
}

impl TuningPose {
    fn prepare(
        engine: &Engine,
        old: &TrackScene,
        next: &mut TrackScene,
        time: f64,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        next.clear_manual_anchor();
        if engine.following && engine.scroll.returning() {
            let anchor = ReturnAnchor::capture(old, &engine.scroll, time);
            next.prepare_return_resize(time, anchor.row, anchor.screen_y)?;
            return Ok(Self::Return(anchor));
        }
        if engine.following {
            next.prepare(time)?;
            let position = engine.scroll.position();
            let row = old.return_anchor_row(position);
            let mut offset =
                next.painted_row_top(time, row) - (old.painted_row_top(time, row) - position);
            next.prepare_viewport(offset)?;
            offset = next.painted_row_top(time, row) - (old.painted_row_top(time, row) - position);
            return Ok(Self::Follow(offset - position));
        }
        let position = engine.scroll.position();
        let rubber_band = position - position.clamp(0.0, old.max_scroll());
        let mapped = next.remap_manual_scroll(old, position, time)?;
        if rubber_band != 0.0 || engine.scroll.manual_in_motion() {
            // Use the relative anchor once, then let drag, inertia or rebound own it.
            next.clear_manual_anchor();
        }
        Ok(Self::Manual {
            position: mapped + rubber_band,
            target_delta: next.scroll_target(time) - old.scroll_target(time),
        })
    }

    fn apply(self, scroll: &mut FollowScroll, layout: &TrackScene, time: f64) {
        match self {
            Self::Follow(delta) => scroll.relocate_tuned_follow(delta),
            Self::Return(anchor) => anchor.apply(layout, scroll, time),
            Self::Manual {
                position,
                target_delta,
            } => {
                scroll.relocate_tuned_manual(
                    position,
                    layout.max_scroll(),
                    f64::from(layout.height),
                    target_delta,
                );
            }
        }
    }
}

impl Engine {
    fn geometry_tuning(
        &self,
        style: crate::typography::Style,
    ) -> crate::typography::GeometryTuning {
        self.tuning.geometry(style)
    }

    fn carry_tuning_transition(&self) -> bool {
        self.tuning_handoff && !self.reduce_motion && self.content_update != ContentUpdate::Clear
    }

    fn hit_waits_for_present(&self) -> bool {
        if self.tuning_handoff {
            return true;
        }
        self.crossfading || self.content_update == ContentUpdate::Fade
    }

    fn apply_tuning(
        &mut self,
        revision: crate::dev_tuning::Revision,
        native_ms: f64,
    ) -> Result<i32, String> {
        if revision.sequence <= self.tuning_sequence {
            return Ok(1);
        }
        let tuning = revision.parameters;
        if let (Some(settings), Some(old)) = (self.settings.as_ref(), self.layout.as_ref()) {
            let geometry = tuning.geometry(settings.style);
            if geometry != self.geometry_tuning(settings.style) {
                #[cfg(not(test))]
                if !self.reduce_motion
                    && !self
                        .surface
                        .tuning_transition_ready(self.metrics.frames != 0)?
                {
                    return Ok(2);
                }
                #[cfg(test)]
                if let Some(surface) = &self.surface.0
                    && !self.reduce_motion
                    && !surface.tuning_transition_ready(self.metrics.frames != 0)?
                {
                    return Ok(2);
                }
                if !self.reduce_motion
                    && self.metrics.frames != 0
                    && self.content_update == ContentUpdate::Clear
                {
                    return Ok(2);
                }
                let key = layout_key(
                    &self.track_id,
                    &self.lines,
                    settings,
                    self.metrics.width,
                    self.metrics.height,
                    self.scale,
                    self.credits.as_ref(),
                    geometry,
                )?;
                let (cache_index, mut candidate) = match self.layout_cache.take_tuning(&key) {
                    Some((index, cached)) => (Some(index), cached),
                    None => (
                        None,
                        TrackScene::with_fonts_geometry(
                            self.lines.clone(),
                            self.metrics.width,
                            self.metrics.height,
                            self.scale,
                            Some(settings),
                            self.credits.as_ref(),
                            &mut self.fonts.clone(),
                            geometry,
                        )
                        .map_err(|error| error.to_string())?,
                    ),
                };
                let time = self.timeline.position(native_ms);
                let pose = match TuningPose::prepare(self, old, &mut candidate, time) {
                    Ok(pose) => pose,
                    Err(error) => {
                        if let Some(index) = cache_index {
                            self.layout_cache.restore_tuning(index, key, candidate);
                        }
                        return Err(error.to_string());
                    }
                };
                pose.apply(&mut self.scroll, &candidate, time);
                let old = self.layout.replace(candidate).expect("existing geometry");
                self.layout_cache
                    .insert(std::mem::replace(&mut self.layout_key, key), old);
                self.tuning_handoff = self.metrics.frames != 0;
                if !self.reduce_motion && self.content_update != ContentUpdate::Clear {
                    self.content_update = ContentUpdate::Fade;
                }
            }
        }
        self.appearance.retime(
            tuning.timing,
            self.settings
                .as_ref()
                .is_some_and(|settings| settings.style == crate::typography::Style::Spicy),
            native_ms,
        );
        #[cfg(not(test))]
        self.surface.set_tuning(tuning);
        #[cfg(test)]
        if let Some(surface) = &mut self.surface.0 {
            surface.set_tuning(tuning);
        }
        self.tuning = tuning;
        self.tuning_sequence = revision.sequence;
        Ok(0)
    }

    fn restore_pending_manual(&mut self, time: f64) -> Result<(), String> {
        if let Some(layout) = &mut self.layout {
            let offset = layout
                .restore_manual_anchor(self.saved_manual_anchor.as_ref(), time)
                .map_err(|error| error.to_string())?;
            self.scroll
                .restore_manual(offset, layout.max_scroll(), f64::from(layout.height));
            self.saved_manual_anchor = None;
            self.restore_manual_after_empty = false;
        }
        Ok(())
    }

    fn revise_content(
        &mut self,
        generation: u64,
        render_epoch: Option<u64>,
        reduce_motion: bool,
        track_changed: bool,
        content_changed: bool,
    ) {
        if track_changed || render_epoch.is_none() || (reduce_motion && !self.reduce_motion) {
            self.content_update = ContentUpdate::Clear;
        } else if content_changed && !reduce_motion && self.content_update != ContentUpdate::Clear {
            self.content_update = ContentUpdate::Fade;
        }
        if track_changed {
            self.saved_manual_anchor = None;
            self.restore_manual_after_empty = false;
        }
        self.render_epoch = render_epoch;
        self.reduce_motion = reduce_motion;
        self.timeline
            .revise(generation, !track_changed && render_epoch.is_some());
        self.metrics.generation = generation;
    }

    fn finish_content_frame(&mut self, blending: bool) {
        self.content_update = ContentUpdate::Keep;
        self.crossfading = blending;
        self.tuning_handoff &= blending;
    }

    fn submit_prepared_frame<T, R>(
        &mut self,
        prepared: PreparedDrawable<T>,
        resume_step_ms: f64,
        submit: impl FnOnce(&mut Self, T, (f32, f32), f32) -> Result<R, String>,
    ) -> Result<R, String> {
        #[cfg(any(test, feature = "dev-render-metrics"))]
        let started = Instant::now();
        let native_ms = prepared.native_ms;
        let position = self.timeline.position(native_ms);
        let layout = self.layout.as_ref().expect("prepared frame has a layout");
        if resume_step_ms > 0.0 {
            self.appearance.resume(native_ms, resume_step_ms);
        }
        let pose = if let Some(frame) = prepared.return_frame {
            // Paint the candidate without consuming it. The terminal pose has
            // zero cascade displacement and may wake ordinary follow.
            let animating = frame.continuing()
                || (layout.scroll_target(position) - frame.position).abs()
                    >= crate::motion::AMLL_SETTLE_POSITION;
            (frame.position, &[][..], animating)
        } else {
            if resume_step_ms > 0.0 {
                self.scroll.resume(native_ms, resume_step_ms);
            }
            apply_prepared_scroll(
                layout,
                &mut self.scroll,
                None,
                position,
                native_ms,
                self.following,
            );
            (
                self.scroll.position(),
                self.scroll.row_adjustments(),
                self.scroll.animating(),
            )
        };
        let blur_animating = self.blur.advance(native_ms);
        let (band, schedule) = compose_live_pose_atlas(
            layout,
            pose,
            &mut self.appearance,
            (&mut self.scene, &mut self.overlay),
            &mut self.atlas_frame,
            position,
            native_ms,
            (self.timeline.playing, self.timeline.rate),
        );
        #[cfg(any(test, feature = "dev-render-metrics"))]
        {
            self.metrics.cpu_scene_ms =
                prepared.preparation_ms + started.elapsed().as_secs_f64() * 1000.0;
        }
        let blur = self.blur.value;
        let allow_reuse = frame_reuse_permitted(
            schedule.continuous,
            blur_animating,
            self.crossfading,
            self.tuning_handoff,
            self.content_update,
        );
        self.surface.set_next_frame_reuse_allowed(allow_reuse);
        let result = submit(self, prepared.drawable, band, blur)?;
        if let Some(frame) = prepared.return_frame {
            apply_prepared_scroll(
                self.layout.as_ref().expect("submitted frame has a layout"),
                &mut self.scroll,
                Some(frame),
                position,
                native_ms,
                self.following,
            );
        }
        self.metrics.animating = u32::from(schedule.continuous || blur_animating);
        #[cfg(any(test, feature = "dev-render-metrics"))]
        {
            self.metrics.target_native_ms = native_ms;
            self.metrics.visible_changes = u32::from(schedule.visible_changes);
        }
        self.metrics.next_cue_native_ms = crate::scheduling::native_cue(
            position,
            native_ms,
            self.timeline.rate,
            schedule.next_cue,
        );
        self.metrics.position_ms = position;
        Ok(result)
    }
}

/// A missing layout after an anchor is transient readiness, not missing input.
/// Report it like an unavailable drawable so the native owner retries instead
/// of parking the display loop until an unrelated handshake arrives.
fn missing_layout_status(anchored: bool) -> i32 {
    if anchored { 2 } else { 1 }
}

/// Returns 0 after present call, 1 awaiting input, 2 no drawable, 3 GPU capacity, -1 failure.
#[unsafe(no_mangle)]
pub extern "C" fn kr_render(
    handle: u64,
    native_ms: f64,
    sampled_native_ms: f64,
    resume_step_ms: f64,
) -> i32 {
    render(
        handle,
        native_ms,
        sampled_native_ms,
        resume_step_ms,
        #[cfg(feature = "dev-frame-trace")]
        None,
    )
}

fn render(
    handle: u64,
    native_ms: f64,
    sampled_native_ms: f64,
    resume_step_ms: f64,
    #[cfg(feature = "dev-frame-trace")] request: Option<crate::frame_trace::Request>,
) -> i32 {
    let draw = |engine: &mut Engine| {
        let frame_started = Instant::now();
        if !native_ms.is_finite()
            || native_ms < 0.0
            || !sampled_native_ms.is_finite()
            || sampled_native_ms < 0.0
            || !resume_step_ms.is_finite()
            || !(0.0..=1000.0).contains(&resume_step_ms)
        {
            return Err("Invalid native frame clock".into());
        }
        if let Some(scene) = &engine.empty_scene {
            if !engine.surface.ready().map_err(|e| e.to_string())? {
                return Ok(3);
            }
            let Some(frame) = engine.surface.acquire().map_err(|e| e.to_string())? else {
                return Ok(2);
            };
            let native_ms = frame_clock(
                native_ms,
                sampled_native_ms,
                frame_started.elapsed().as_secs_f64() * 1000.0,
            );
            let content = ContentFrame {
                update: engine.content_update,
                native_ms,
            };
            let _frame_stats = engine
                .surface
                .render_content(scene, (0.0, engine.metrics.height as f32), frame, content)
                .map_err(|e| e.to_string())?;
            engine.finish_content_frame(engine.surface.blending_content());
            #[cfg(any(test, feature = "dev-render-metrics"))]
            {
                let (stats, present) = _frame_stats;
                engine.metrics.frames += 1;
                engine.metrics.cpu_encode_ms = stats.cpu_encode_ms;
                engine.metrics.cpu_blit_ms = present;
            }
            engine.metrics.target_native_ms = native_ms;
            if engine.timeline.anchored {
                engine.metrics.position_ms = engine.timeline.position(native_ms);
            }
            engine.metrics.animating = u32::from(engine.crossfading);
            engine.metrics.visible_changes = engine.metrics.animating;
            engine.metrics.next_cue_native_ms = -1.0;
            return Ok(0);
        }
        if engine.layout.is_none() {
            return Ok(missing_layout_status(engine.timeline.anchored));
        }
        if !engine.timeline.anchored {
            return Ok(1);
        }
        let ready = engine.surface.ready().map_err(|e| e.to_string())?;
        #[cfg(any(test, feature = "dev-render-metrics"))]
        {
            engine.metrics.poll_ms = engine.surface.timing.poll_ms;
            engine.metrics.completed = engine.surface.completed();
            engine.metrics.outstanding = engine.surface.outstanding();
        }
        if !ready {
            #[cfg(any(test, feature = "dev-render-metrics"))]
            {
                engine.metrics.gpu_busy += 1;
            }
            return Ok(3);
        }
        let mut acquired_for_restore = None;
        if engine.restore_manual_after_empty {
            let Some(drawable) = engine.surface.acquire().map_err(|e| e.to_string())? else {
                return Ok(2);
            };
            let time = engine.timeline.position(frame_clock(
                native_ms,
                sampled_native_ms,
                frame_started.elapsed().as_secs_f64() * 1000.0,
            ));
            engine.restore_pending_manual(time)?;
            acquired_for_restore = Some(drawable);
        }
        let layout = engine.layout.as_mut().expect("timed frame has a layout");
        let Some(prepared) = prepare_drawable(
            layout,
            &engine.timeline,
            Some((&mut engine.scroll, engine.following)),
            AMLL_RETURN_MAX_STEP_MS,
            || {
                frame_clock(
                    native_ms,
                    sampled_native_ms,
                    frame_started.elapsed().as_secs_f64() * 1000.0,
                )
            },
            || {
                if let Some(drawable) = acquired_for_restore.take() {
                    Ok(Some(drawable))
                } else {
                    engine.surface.acquire().map_err(|e| e.to_string())
                }
            },
        )?
        else {
            return Ok(2);
        };
        let content = ContentFrame {
            update: engine.content_update,
            native_ms: prepared.native_ms,
        };
        let _frame_stats = engine.submit_prepared_frame(
            prepared,
            resume_step_ms,
            |engine, frame, band, blur| {
                engine
                    .surface
                    .render_overlay_scaled_atlas(
                        &engine.scene,
                        &engine.atlas_frame,
                        &engine.overlay,
                        band,
                        frame,
                        crate::appearance::LIVE_EFFECT.glow(),
                        blur,
                        content,
                    )
                    .map_err(|e| e.to_string())
            },
        )?;
        engine.finish_content_frame(engine.surface.blending_content());
        engine.metrics.animating |= u32::from(engine.crossfading);
        engine.metrics.visible_changes |= u32::from(engine.crossfading);
        #[cfg(any(test, feature = "dev-render-metrics"))]
        {
            let (stats, present) = _frame_stats;
            engine.metrics.frames += 1;
            engine.metrics.cpu_encode_ms = stats.cpu_encode_ms;
            engine.metrics.gpu_interval_ms = stats.gpu_interval_ms.unwrap_or(-1.0);
            engine.metrics.wait_ms = stats.wait_readback_ms;
            engine.metrics.cpu_blit_ms = present;
            engine.metrics.acquire_ms = engine.surface.timing.acquire_ms;
            engine.metrics.blit_submit_ms = engine.surface.timing.submit_ms;
            engine.metrics.present_call_ms = engine.surface.timing.present_call_ms;
            engine.metrics.completed = engine.surface.completed();
            engine.metrics.outstanding = engine.surface.outstanding();
        }
        Ok(0)
    };
    with(handle, |engine| {
        #[cfg(feature = "dev-frame-trace")]
        if let Some(request) = request {
            engine.surface.begin_frame_trace(request);
        }
        let result = draw(engine);
        #[cfg(feature = "dev-frame-trace")]
        if request.is_some() {
            engine
                .surface
                .finish_frame_trace(result.as_ref().copied().unwrap_or(-1));
        }
        result
    })
}

// Checked in the static archive before linking, where unused symbols can be stripped.
#[cfg(feature = "dev-render-metrics")]
#[unsafe(no_mangle)]
pub extern "C" fn kr_render_metrics_build_marker() {}

#[unsafe(no_mangle)]
pub extern "C" fn kr_dev_tuning_available() -> bool {
    true
}

/// # Safety
/// Bytes must reference length readable bytes for this call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn kr_apply_dev_tuning(
    handle: u64,
    sequence: u64,
    native_ms: f64,
    bytes: *const u8,
    length: usize,
) -> i32 {
    if bytes.is_null()
        || length > crate::dev_tuning::MAX_BYTES
        || !native_ms.is_finite()
        || native_ms < 0.0
    {
        error("Invalid tuning buffer or clock");
        return -1;
    }
    // SAFETY: caller provides a live buffer with the bounded length.
    let revision = match crate::dev_tuning::Revision::parse(unsafe {
        std::slice::from_raw_parts(bytes, length)
    }) {
        Ok(revision) if revision.sequence == sequence => revision,
        Ok(_) => {
            error("Tuning sequence disagrees with the envelope");
            return -1;
        }
        Err(message) => {
            error(message);
            return -1;
        }
    };
    with(handle, |engine| engine.apply_tuning(revision, native_ms))
}

#[unsafe(no_mangle)]
pub extern "C" fn kr_frame_trace_available() -> bool {
    cfg!(feature = "dev-frame-trace")
}

// Checked in the static archive during sealing and cache validation.
#[cfg(feature = "dev-frame-trace")]
#[unsafe(no_mangle)]
pub extern "C" fn kr_frame_trace_build_marker() {}

#[unsafe(no_mangle)]
pub extern "C" fn kr_frame_trace_set(
    handle: u64,
    token: u64,
    generation: u64,
    surface: u64,
    started_ms: f64,
) -> i32 {
    #[cfg(feature = "dev-frame-trace")]
    {
        if !started_ms.is_finite() || started_ms < 0.0 {
            return -1;
        }
        with(handle, |engine| {
            engine
                .surface
                .set_frame_trace((token != 0).then_some(crate::frame_trace::Capture {
                    token,
                    generation,
                    surface,
                    started_ms,
                }));
            Ok(0)
        })
    }
    #[cfg(not(feature = "dev-frame-trace"))]
    {
        let _ = (handle, token, generation, surface, started_ms);
        1
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn kr_frame_trace_render(
    handle: u64,
    target_ms: f64,
    worker_ms: f64,
    resume_step_ms: f64,
    id: u64,
    segment: u64,
) -> i32 {
    #[cfg(feature = "dev-frame-trace")]
    {
        render(
            handle,
            target_ms,
            worker_ms,
            resume_step_ms,
            (worker_ms.is_finite() && worker_ms >= 0.0).then(|| crate::frame_trace::Request {
                id,
                segment,
                worker_ms,
                started: Instant::now(),
            }),
        )
    }
    #[cfg(not(feature = "dev-frame-trace"))]
    {
        let _ = (handle, target_ms, worker_ms, resume_step_ms, id, segment);
        1
    }
}

/// # Safety
/// For a nonzero capacity, `out` must designate a writable, nonoverlapping
/// caller buffer of that size. The buffer is never retained.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn kr_frame_trace_copy_json(
    handle: u64,
    cutoff_ms: f64,
    worker_ms: f64,
    segment: u64,
    export: bool,
    out: *mut u8,
    capacity: usize,
) -> i32 {
    #[cfg(feature = "dev-frame-trace")]
    {
        if out.is_null()
            || capacity == 0
            || capacity > crate::frame_trace::MAX_EXPORT_BYTES
            || !cutoff_ms.is_finite()
            || !worker_ms.is_finite()
            || cutoff_ms < 0.0
            || worker_ms < cutoff_ms
        {
            return -1;
        }
        with(handle, |engine| {
            let data = engine
                .surface
                .trace_snapshot(cutoff_ms, worker_ms, segment, export)
                .map_err(|error| error.to_string())?;
            if data.len() > capacity {
                return Err("Frame trace output buffer too small".into());
            }
            // SAFETY: the caller owns a writable buffer and we checked capacity.
            unsafe { std::ptr::copy_nonoverlapping(data.as_ptr(), out, data.len()) };
            Ok(data.len() as i32)
        })
    }
    #[cfg(not(feature = "dev-frame-trace"))]
    {
        let _ = (handle, cutoff_ms, worker_ms, segment, export, out, capacity);
        0
    }
}
/// # Safety
/// `out` points to a writable Metrics value.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn kr_metrics(handle: u64, out: *mut Metrics) -> i32 {
    with(handle, |engine| {
        if out.is_null() {
            return Err("Null metrics pointer".into());
        }
        // SAFETY: caller owns this output buffer.
        unsafe {
            out.write(engine.metrics);
        }
        Ok(0)
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn kr_destroy(handle: u64) -> i32 {
    boundary(-1, || {
        engines()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&handle);
        0
    })
}
/// # Safety
/// `out` references `capacity` writable bytes. Output is always NUL-terminated if capacity > 0.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn kr_copy_error(out: *mut c_char, capacity: usize) {
    boundary((), || {
        if out.is_null() || capacity == 0 {
            return;
        }
        #[cfg(any(test, feature = "dev-render-metrics"))]
        ERROR.with(|message| {
            let message = message.borrow();
            let count = message.len().min(capacity - 1);
            // SAFETY: caller provides the writable buffer.
            unsafe {
                std::ptr::copy_nonoverlapping(message.as_ptr(), out.cast(), count);
                out.add(count).write(0);
            }
        });
        #[cfg(not(any(test, feature = "dev-render-metrics")))]
        // SAFETY: the caller supplies at least one writable byte.
        unsafe {
            out.write(0);
        }
    });
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credits_switch_ffi_follow_disable_keeps_the_maker_viewport() {
        use crate::{credits_switch_tests::track, typography::Style};

        const HANDLE: u64 = u64::MAX - 1;
        let (width, height, scale) = (900, 1329, 1.5);
        let time = 51_600.0;
        let mut layout = track(Style::Spicy, width, height, scale);
        layout.prepare(time).unwrap();
        let mut timeline = Timeline::default();
        assert!(timeline.replace(1));
        assert!(
            timeline
                .anchor(1, 1, time, 1000.0, 1000.0, false, 1.0)
                .unwrap()
        );
        let mut scroll = FollowScroll::default();
        scroll.configure(Style::Spicy, f64::from(scale), layout.lines().len());
        let command = layout.scroll_command(time, 0.0);
        let before_tap = scroll.sample(&command, 1000.0, true);
        assert!(before_tap > 0.0 && before_tap <= layout.max_scroll());
        let engine = Engine {
            tuning: Default::default(),
            tuning_sequence: 0,
            tuning_handoff: false,
            timeline,
            lines: layout.lines().to_vec(),
            fonts: crate::typography::Fonts::default(),
            settings: None,
            credits: None,
            empty: None,
            empty_scene: None,
            overlay: vello::Scene::new(),
            atlas_frame: crate::glyph_atlas::AtlasFrame::default(),
            layout: Some(layout),
            layout_key: String::new(),
            track_id: "fx-track-credits".into(),
            render_epoch: None,
            reduce_motion: false,
            content_update: ContentUpdate::Keep,
            crossfading: false,
            saved_manual_anchor: None,
            restore_manual_after_empty: false,
            layout_cache: crate::scene::LayoutCache::default(),
            surface: TestSurface::new(None),
            scene: vello::Scene::new(),
            scale,
            metrics: Metrics {
                width,
                height,
                position_ms: time,
                generation: 1,
                ..Metrics::default()
            },
            scroll,
            appearance: crate::appearance::AppearanceState::default(),
            following: true,
            blur: BlurRamp::default(),
        };
        let previous = engines().lock().unwrap().insert(HANDLE, engine);
        assert!(previous.is_none());

        let status = kr_set_following(HANDLE, false);
        let sampled = with(HANDLE, |engine| {
            assert!(!engine.following);
            let layout = engine.layout.as_ref().unwrap();
            for frame in 0..10 {
                let native_ms = 1016.0 + f64::from(frame) * 16.0;
                let command = layout.scroll_command(
                    engine.timeline.position(native_ms),
                    engine.scroll.position(),
                );
                let offset = engine.scroll.sample(&command, native_ms, engine.following);
                assert_eq!(offset, before_tap);
                assert!(!engine.scroll.animating());
            }
            Ok(0)
        });
        assert_eq!(kr_destroy(HANDLE), 0);
        assert_eq!(status, 0);
        assert_eq!(sampled, 0);
    }

    struct FarAmllReturn(u64);

    impl Drop for FarAmllReturn {
        fn drop(&mut self) {
            kr_destroy(self.0);
        }
    }

    #[derive(Debug)]
    struct ReturnPose {
        offset: f64,
        row_coordinate: f64,
        anchor_y: f64,
        target_offset: f64,
        target_coordinate: f64,
        playback_ms: f64,
        returning: bool,
        animating: bool,
    }

    impl FarAmllReturn {
        const VIEWPORT: u32 = 640;

        fn new(manual_row: usize, active_row: usize) -> Self {
            Self::with_cues(manual_row, active_row, |row| {
                let start = f64::from(row) * 1000.0;
                (start, start + 1000.0)
            })
        }

        fn with_cues(
            manual_row: usize,
            active_row: usize,
            cue: impl Fn(i32) -> (f64, f64),
        ) -> Self {
            use crate::typography::{
                Fonts, PaintVoice, PaintWord, Settings, Style, WordAppearance,
            };

            static NEXT_HANDLE: std::sync::atomic::AtomicU64 =
                std::sync::atomic::AtomicU64::new(u64::MAX - 2);

            let lines: Vec<_> = (0..224)
                .map(|row| {
                    let text = String::from("La");
                    let (start, end) = cue(row);
                    Line {
                        text: text.clone(),
                        start,
                        end,
                        background_end: end,
                        atoms: vec![crate::Atom {
                            bytes: 0..text.len(),
                            start,
                            end,
                        }],
                        paint: Some(PaintVoice {
                            translation: None,
                            start,
                            end,
                            text: text.clone(),
                            words: vec![PaintWord {
                                appearance: Some(WordAppearance {
                                    emphasized: false,
                                    origin: 0.5,
                                    rtl: false,
                                    last: true,
                                    emphasis: None,
                                }),
                                text,
                                offset: 0,
                                start,
                                end,
                                joined: false,
                                gap_after: false,
                                group: None,
                                graphemes: vec![String::from("L"), String::from("a")],
                            }],
                            cjk_breaks: vec![],
                            opposite: false,
                            duet: false,
                        }),
                        backgrounds: vec![],
                    }
                })
                .collect();
            let width = 390;
            let height = Self::VIEWPORT;
            let scale = 1.0;
            let time = lines[active_row].start + 500.0;
            let settings = Settings {
                style: Style::Amll,
                font_scale: 1.0,
                landscape: false,
            };
            let mut fonts = Fonts::default();
            fonts
                .register(
                    include_bytes!("../../../ExpoLyrics/assets/fonts/SF-Pro-Display-Regular.otf"),
                    include_bytes!("../../../ExpoLyrics/assets/fonts/SF-Pro-Display-Bold.otf"),
                )
                .unwrap();
            let layout =
                TrackScene::with_fonts(lines, width, height, scale, Some(&settings), &mut fonts)
                    .unwrap();
            let mut scroll = FollowScroll::default();
            scroll.configure(Style::Amll, f64::from(scale), layout.lines().len());
            let mut timeline = Timeline::default();
            assert!(timeline.replace(1));
            let engine = Engine {
                tuning: Default::default(),
                tuning_sequence: 0,
                tuning_handoff: false,
                timeline,
                lines: layout.lines().to_vec(),
                fonts,
                settings: Some(settings),
                credits: None,
                empty: None,
                empty_scene: None,
                overlay: vello::Scene::new(),
                atlas_frame: crate::glyph_atlas::AtlasFrame::default(),
                layout: Some(layout),
                layout_key: String::new(),
                track_id: "far-amll-return".into(),
                render_epoch: None,
                reduce_motion: false,
                content_update: ContentUpdate::Keep,
                crossfading: false,
                saved_manual_anchor: None,
                restore_manual_after_empty: false,
                layout_cache: crate::scene::LayoutCache::default(),
                surface: TestSurface::new(None),
                scene: vello::Scene::new(),
                scale,
                metrics: Metrics {
                    width,
                    height,
                    generation: 1,
                    ..Metrics::default()
                },
                scroll,
                appearance: crate::appearance::AppearanceState::default(),
                following: true,
                blur: BlurRamp::default(),
            };
            let handle = NEXT_HANDLE.fetch_sub(1, std::sync::atomic::Ordering::Relaxed);
            assert!(engines().lock().unwrap().insert(handle, engine).is_none());
            let fixture = Self(handle);

            assert_eq!(
                kr_set_anchor(handle, 1, 1, time, 0.0, 0.0, false, 1.0, true),
                0
            );
            let initial = fixture.frame(0.0, 0.0, true, manual_row).unwrap();
            let mut delta = 0.0;
            assert_eq!(
                with(handle, |engine| {
                    let layout = engine.layout.as_ref().unwrap();
                    delta = layout.row_top(manual_row) - initial.offset;
                    if delta.abs() >= 8.0 * f64::from(height) {
                        assert!(!layout.geometry_ready((manual_row + active_row) / 2));
                    }
                    Ok(0)
                }),
                0
            );
            assert_eq!(kr_set_following(handle, false), 0);
            assert_eq!(kr_scroll_by(handle, delta), 0);
            assert_eq!(kr_fling(handle, 0.0, 20.0), 0);
            fixture
        }

        fn frame(
            &self,
            native_ms: f64,
            acquire_ms: f64,
            drawable_available: bool,
            anchor_row: usize,
        ) -> Option<ReturnPose> {
            self.attempt_frame(native_ms, acquire_ms, drawable_available, anchor_row, false)
        }

        fn attempt_frame(
            &self,
            native_ms: f64,
            acquire_ms: f64,
            drawable_available: bool,
            anchor_row: usize,
            fail_submission: bool,
        ) -> Option<ReturnPose> {
            let mut pose = None;
            let mut acquired = false;
            let status = with(self.0, |engine| {
                let layout = engine.layout.as_mut().unwrap();
                // Substitute the host clock and drawable at the same boundary
                // as kr_render. Ownership comes from the actual ABI commands.
                let clock = std::cell::Cell::new(native_ms);
                let Some(prepared) = prepare_drawable(
                    layout,
                    &engine.timeline,
                    Some((&mut engine.scroll, engine.following)),
                    AMLL_RETURN_MAX_STEP_MS,
                    || clock.get(),
                    || {
                        acquired = true;
                        clock.set(native_ms + acquire_ms);
                        Ok(drawable_available.then_some(()))
                    },
                )?
                else {
                    return Ok(2);
                };
                let before_submission = (engine.scroll.position(), engine.scroll.return_deadline());
                let submitted = engine.submit_prepared_frame(prepared, 0.0, |_, (), _, _| {
                    if fail_submission {
                        Err("test submission failed".into())
                    } else {
                        Ok(())
                    }
                });
                if fail_submission {
                    assert_eq!(
                        (engine.scroll.position(), engine.scroll.return_deadline()),
                        before_submission
                    );
                    // Use a distinct status so an assertion panic cannot be
                    // mistaken for the injected render error.
                    assert_eq!(submitted.unwrap_err(), "test submission failed");
                    return Ok(3);
                }
                submitted?;
                let layout = engine.layout.as_ref().unwrap();
                let time = engine.metrics.position_ms;
                let offset = engine.scroll.position();
                let target_offset = layout.scroll_target(time);
                pose = Some(ReturnPose {
                    offset,
                    row_coordinate: layout.return_coordinate(offset).0,
                    anchor_y: layout.painted_row_top(time, anchor_row) - offset,
                    target_offset,
                    target_coordinate: layout.return_coordinate(target_offset).0,
                    playback_ms: time,
                    returning: engine.scroll.returning(),
                    animating: engine.scroll.animating(),
                });
                Ok(0)
            });
            assert!(
                acquired,
                "frame did not reach drawable acquisition at {native_ms} ms"
            );
            let expected = if !drawable_available {
                2
            } else if fail_submission {
                3
            } else {
                0
            };
            assert_eq!(status, expected);
            pose
        }
    }

    #[derive(Clone, Copy, Debug)]
    enum ReturnInterruption {
        FailedFirstDrawable,
        SlowFirstAcquisition,
        SkippedFramesAfterStart,
        SteadyAcquisition,
    }

    fn assert_far_amll_command_trajectory(interruption: ReturnInterruption) {
        for hz in [60, 120] {
            for (manual_row, active_row) in [(32, 192), (192, 32)] {
                let case = format!("{interruption:?} at {hz} Hz, {manual_row}->{active_row}");
                let fixture = FarAmllReturn::new(manual_row, active_row);
                let step_ms = 1000.0 / f64::from(hz);
                let steady_acquire_ms =
                    if matches!(interruption, ReturnInterruption::SteadyAcquisition) {
                        480.0 / f64::from(hz)
                    } else {
                        0.0
                    };
                let manual = fixture.frame(40.0, 0.0, true, manual_row).unwrap();
                assert!(
                    (manual.offset - manual.target_offset).abs()
                        >= 8.0 * f64::from(FarAmllReturn::VIEWPORT)
                );
                assert!((manual.row_coordinate - manual.target_coordinate).abs() > 100.0);
                assert_eq!(kr_set_following(fixture.0, true), 0);

                let (start_ms, acquire_ms, gap_ms) = match interruption {
                    ReturnInterruption::FailedFirstDrawable => {
                        assert!(fixture.frame(100.0, 30.0, false, manual_row).is_none());
                        (500.0, 0.0, 0.0)
                    }
                    ReturnInterruption::SlowFirstAcquisition => (100.0, 450.0, 0.0),
                    ReturnInterruption::SkippedFramesAfterStart => (100.0, 0.0, 450.0),
                    ReturnInterruption::SteadyAcquisition => (100.0, 0.0, 0.0),
                };
                let first = fixture
                    .frame(start_ms, acquire_ms + steady_acquire_ms, true, manual_row)
                    .unwrap();
                assert!(first.animating, "return did not schedule motion: {case}");
                assert!(
                    (first.row_coordinate - manual.row_coordinate).abs() < 1e-6
                        && (first.anchor_y - manual.anchor_y).abs() < 1e-6,
                    "first submitted frame moved from the manual pose: {case}"
                );
                if gap_ms > 0.0 {
                    assert!(
                        fixture
                            .frame(start_ms + step_ms, 0.0, false, manual_row)
                            .is_none()
                    );
                }

                let distance = first.target_coordinate - first.row_coordinate;
                let direction = distance.signum();
                // Allow headroom above the peak of the uninterrupted 700 ms
                // curve, while forbidding a multi-frame jump after a stall.
                let max_step = 2.0 * distance.abs() * step_ms / 700.0;
                let mut previous = first.row_coordinate;
                let mut travel = 0.0;
                let mut crossed_middle = false;
                let mut settled = false;
                let mut now = start_ms + acquire_ms + gap_ms;
                let mut landed_ms = 0.0;
                let frames = if steady_acquire_ms > 0.0 { 2 * hz } else { hz };
                for frame in 1..=frames {
                    now += step_ms;
                    let mut limit = max_step;
                    if matches!(interruption, ReturnInterruption::SkippedFramesAfterStart)
                        && matches!(frame, 16 | 26)
                    {
                        if frame == 16 {
                            assert!(
                                fixture
                                    .attempt_frame(now, 100.0, true, manual_row, true)
                                    .is_none()
                            );
                        }
                        now += 350.0;
                        // Recovery can use one 60 Hz step even on a 120 Hz display.
                        limit *= f64::from(hz) / 60.0;
                    }
                    let pose = fixture
                        .frame(now, steady_acquire_ms, true, manual_row)
                        .unwrap();
                    let advance = direction * (pose.row_coordinate - previous);
                    assert!(
                        (-1e-6..=limit).contains(&advance),
                        "submitted frame {frame} skipped {advance:.2} rows (limit {limit:.2}): {case}"
                    );
                    travel += advance;
                    crossed_middle |= (0.4..=0.6).contains(&(travel / distance.abs()));
                    previous = pose.row_coordinate;
                    if !pose.animating {
                        assert!((previous - pose.target_coordinate).abs() < 1e-6, "{case}");
                        settled = true;
                        landed_ms = now;
                        break;
                    }
                }
                assert!(
                    settled && crossed_middle,
                    "return skipped the middle or failed to settle: {case}"
                );
                assert!(
                    (travel - distance.abs()).abs() < 1e-6,
                    "incomplete travel: {case}"
                );
                if matches!(
                    interruption,
                    ReturnInterruption::FailedFirstDrawable | ReturnInterruption::SteadyAcquisition
                ) {
                    assert!(
                        ((700.0 - 1e-6)..=(700.0 + step_ms + 1e-6))
                            .contains(&(landed_ms - start_ms)),
                        "uninterrupted travel finished at {} ms: {case}",
                        landed_ms - start_ms
                    );
                }
            }
        }
    }

    #[test]
    fn far_amll_follow_command_keeps_original_pose_after_failed_first_drawable() {
        assert_far_amll_command_trajectory(ReturnInterruption::FailedFirstDrawable);
    }

    #[test]
    fn far_amll_follow_command_does_not_spend_travel_during_first_acquisition() {
        assert_far_amll_command_trajectory(ReturnInterruption::SlowFirstAcquisition);
    }

    #[test]
    fn far_amll_follow_command_does_not_skip_travel_after_missed_frames() {
        assert_far_amll_command_trajectory(ReturnInterruption::SkippedFramesAfterStart);
    }

    #[test]
    fn far_amll_follow_command_keeps_duration_with_steady_acquisition() {
        assert_far_amll_command_trajectory(ReturnInterruption::SteadyAcquisition);
    }

    #[test]
    fn far_amll_follow_command_follows_a_playing_cue_across_a_stall() {
        let manual_row = 32;
        let fixture = FarAmllReturn::new(manual_row, 192);
        let manual = fixture.frame(40.0, 0.0, true, manual_row).unwrap();
        assert_eq!(
            kr_set_anchor(fixture.0, 1, 2, 192_500.0, 100.0, 100.0, true, 1.0, false),
            0
        );
        assert_eq!(kr_set_following(fixture.0, true), 0);
        let first = fixture.frame(100.0, 0.0, true, manual_row).unwrap();
        assert_eq!(first.playback_ms, 192_500.0);
        assert!((first.anchor_y - manual.anchor_y).abs() < 1e-6);

        let resumed = fixture.frame(750.0, 0.0, true, manual_row).unwrap();
        assert_eq!(resumed.playback_ms, 193_150.0);
        assert!(resumed.target_coordinate > first.target_coordinate);
        let max_step =
            2.0 * (resumed.target_coordinate - first.row_coordinate) * AMLL_RETURN_MAX_STEP_MS
                / 700.0;
        assert!((0.0..=max_step).contains(&(resumed.row_coordinate - first.row_coordinate)));

        let mut previous = resumed.row_coordinate;
        for frame in 1..=43 {
            let now = 750.0 + f64::from(frame) * AMLL_RETURN_MAX_STEP_MS;
            let pose = fixture.frame(now, 0.0, true, manual_row).unwrap();
            assert!((-1e-6..=max_step).contains(&(pose.row_coordinate - previous)));
            previous = pose.row_coordinate;
            if !pose.animating {
                assert_eq!(pose.target_coordinate, resumed.target_coordinate);
                assert!((pose.row_coordinate - pose.target_coordinate).abs() < 1e-6);
                return;
            }
        }
        panic!("return did not land on the cue reached during the stall");
    }

    #[test]
    fn far_amll_follow_command_bounds_late_retarget_across_dense_playing_cues() {
        let manual_row = 32;
        let active_row = 192;
        let fixture = FarAmllReturn::with_cues(manual_row, active_row, |row| match row {
            0..=191 => (f64::from(row) * 1000.0, f64::from(row + 1) * 1000.0),
            192 => (192_000.0, 192_800.0),
            193..=202 => {
                let start = 192_800.0 + f64::from(row - 193) * 40.0;
                (start, start + 40.0)
            }
            _ => {
                let start = 193_200.0 + f64::from(row - 203) * 1000.0;
                (start, start + 1000.0)
            }
        });
        let manual = fixture.frame(40.0, 0.0, true, manual_row).unwrap();
        assert_eq!(
            kr_set_anchor(fixture.0, 1, 2, 192_050.0, 100.0, 100.0, true, 1.0, false),
            0
        );
        assert_eq!(kr_set_following(fixture.0, true), 0);
        let first = fixture.frame(100.0, 0.0, true, manual_row).unwrap();
        assert!((first.anchor_y - manual.anchor_y).abs() < 1e-6);
        for frame in 1..=40 {
            let now = 100.0 + f64::from(frame) * AMLL_RETURN_MAX_STEP_MS;
            fixture.frame(now, 0.0, true, active_row).unwrap();
        }
        // The original return has 25 ms left. Playback crosses about ten cues
        // during the stall, and recovery can advance the curve by one step.
        let before = fixture.frame(775.0, 0.0, true, active_row).unwrap();
        assert!(before.animating);
        let max_travel =
            2.0 * (before.target_offset - first.offset).abs() * AMLL_RETURN_MAX_STEP_MS / 700.0;
        let resumed = fixture.frame(1225.0, 0.0, true, active_row).unwrap();
        assert_eq!(resumed.playback_ms, 193_175.0);
        assert!(resumed.target_coordinate - before.target_coordinate >= 9.0);
        assert!((-1e-6..=max_travel).contains(&(before.anchor_y - resumed.anchor_y)));
        assert!(resumed.returning);

        let resumed_target = resumed.target_coordinate;
        let mut pose = resumed;
        let mut landed_at_original_cue = false;
        let mut paused_playback_ms = None;
        // The ordinary spring must settle its velocity and its delayed rows.
        // Allow up to 2.5 s of 60 Hz samples after the stall for that handoff.
        for frame in 1..=150 {
            let now = 1225.0 + f64::from(frame) * AMLL_RETURN_MAX_STEP_MS;
            let previous = pose.anchor_y;
            pose = fixture.frame(now, 0.0, true, active_row).unwrap();
            let travel = previous - pose.anchor_y;
            assert!(
                (-1e-6..=max_travel).contains(&travel),
                "frame {frame} after the stall traveled {travel:.1} px (limit {max_travel:.1})"
            );
            if !pose.returning && !landed_at_original_cue {
                assert!((pose.row_coordinate - before.target_coordinate).abs() < 1e-6);
                landed_at_original_cue = true;
            }
            if let Some(playback_ms) = paused_playback_ms {
                assert_eq!(pose.playback_ms, playback_ms);
            } else if pose.playback_ms >= 193_200.0 {
                assert!(pose.target_coordinate > resumed_target);
                assert_eq!(
                    kr_set_anchor(
                        fixture.0,
                        1,
                        3,
                        pose.playback_ms,
                        now,
                        now,
                        false,
                        1.0,
                        false
                    ),
                    0
                );
                paused_playback_ms = Some(pose.playback_ms);
            }
            if !pose.animating {
                assert!(landed_at_original_cue);
                assert!(paused_playback_ms.is_some());
                assert!(pose.target_coordinate > resumed_target);
                assert!((pose.offset - pose.target_offset).abs() < 1e-6);
                return;
            }
        }
        panic!(
            "return did not settle after 2.5 s: {pose:?}, paused at {paused_playback_ms:?}, \
             landed at original cue: {landed_at_original_cue}"
        );
    }

    #[test]
    fn far_amll_follow_command_cancels_return_on_manual_takeover() {
        let manual_row = 32;
        let fixture = FarAmllReturn::new(manual_row, 192);
        let manual = fixture.frame(40.0, 0.0, true, manual_row).unwrap();
        assert_eq!(kr_set_following(fixture.0, true), 0);
        fixture.frame(100.0, 0.0, true, manual_row).unwrap();
        let moving = fixture.frame(116.0, 0.0, true, manual_row).unwrap();
        assert!(moving.row_coordinate > manual.row_coordinate);

        assert_eq!(kr_set_following(fixture.0, false), 0);
        let held = fixture.frame(600.0, 0.0, true, manual_row).unwrap();
        assert!((held.anchor_y - moving.anchor_y).abs() < 1e-6);
        assert!(!held.animating);
        assert_eq!(kr_scroll_by(fixture.0, -40.0), 0);
        assert_eq!(kr_fling(fixture.0, 0.0, 610.0), 0);
        let dragged = fixture.frame(616.0, 0.0, true, manual_row).unwrap();
        assert!((dragged.anchor_y - held.anchor_y - 40.0).abs() < 1e-6);

        assert_eq!(kr_set_following(fixture.0, true), 0);
        let restarted = fixture.frame(1200.0, 0.0, true, manual_row).unwrap();
        assert!((restarted.anchor_y - dragged.anchor_y).abs() < 1e-6);
        assert!(restarted.animating);
    }

    #[test]
    fn near_amll_follow_command_keeps_the_ordinary_spring() {
        let manual_row = 35;
        let fixture = FarAmllReturn::new(manual_row, 32);
        let manual = fixture.frame(40.0, 0.0, true, manual_row).unwrap();
        assert!((manual.offset - manual.target_offset).abs() < f64::from(FarAmllReturn::VIEWPORT));
        assert_eq!(kr_set_following(fixture.0, true), 0);
        let first = fixture.frame(100.0, 450.0, true, manual_row).unwrap();
        assert!((first.anchor_y - manual.anchor_y).abs() < 1e-6);
        let next = fixture.frame(566.0, 0.0, true, manual_row).unwrap();
        let step = 0.016;
        let omega = crate::motion::amll_omega(1000.0, false);
        let expected = first.target_offset
            + (first.offset - first.target_offset) * (1.0 + omega * step) * (-omega * step).exp();
        assert!((next.offset - expected).abs() < 1e-6);
    }

    #[test]
    fn tuning_is_available_and_rejects_invalid_input() {
        assert!(kr_dev_tuning_available());
        let invalid = b"{}";
        assert_eq!(
            unsafe { kr_apply_dev_tuning(0, 1, 0.0, invalid.as_ptr(), invalid.len()) },
            -1
        );
    }

    #[test]
    fn dev_tuning_geometry_transaction_preserves_track_manual_anchor_and_cache() {
        use crate::dev_tuning::tests::message;
        use serde_json::json;
        let fixture = FarAmllReturn::new(150, 14);
        let handle = fixture.0;
        let now = 25.0;
        let apply = |sequence, parameters| {
            let bytes = message(sequence, parameters);
            // SAFETY: the message is live for the duration of this call.
            unsafe { kr_apply_dev_tuning(handle, sequence, now, bytes.as_ptr(), bytes.len()) }
        };
        let state = |engine: &Engine| {
            let layout = engine.layout.as_ref().unwrap();
            let time = engine.timeline.position(now);
            (
                layout.return_anchor_row(engine.scroll.position()),
                layout.window(time).active(),
                engine.timeline.generation,
                engine.timeline.sequence,
                engine.timeline.position(now),
                engine.following,
            )
        };
        let mut original = None;
        let mut default_key = String::new();
        let mut default_count = 0;
        assert_eq!(
            with(handle, |engine| {
                engine.render_epoch = Some(6);
                let layout = engine.layout.as_ref().unwrap();
                default_key = layout_key(
                    &engine.track_id,
                    &engine.lines,
                    engine.settings.as_ref().unwrap(),
                    layout.width,
                    layout.height,
                    layout.scale,
                    None,
                    Default::default(),
                )?;
                engine.layout_key = default_key.clone();
                original = Some(state(engine));
                default_count = layout.plain_preparations;
                Ok(0)
            }),
            0
        );
        assert_eq!(
            apply(
                1,
                json!({"amll":{"text_scale":1.3,"leading_scale":1.15,"row_min_scale":1.1}})
            ),
            0
        );
        let (mut tuned_key, mut hit_y) = (String::new(), 0.0);
        assert_eq!(
            with(handle, |engine| {
                let layout = engine.layout.as_ref().unwrap();
                assert_eq!(Some(state(engine)), original);
                assert_eq!(engine.track_id, "far-amll-return");
                assert_eq!(engine.render_epoch, Some(6));
                assert_eq!(layout.font_size, f64::from(36.0_f32 * 1.3));
                assert!(engine.content_update == ContentUpdate::Fade);
                assert_ne!(engine.layout_key, default_key);
                assert!(layout.geometry_ready(150));
                assert!(layout.cached[150].height > 118.0);
                tuned_key = engine.layout_key.clone();
                hit_y =
                    layout.scroll_anchor() + layout.row_top(150) - engine.scroll.position() + 10.0;
                Ok(0)
            }),
            0
        );
        assert_eq!(kr_hit_test(handle, 100.0, hit_y), -5);
        assert_eq!(
            with(handle, |engine| {
                engine.content_update = ContentUpdate::Keep;
                Ok(0)
            }),
            0
        );
        assert_eq!(kr_hit_test(handle, 100.0, hit_y), 150);

        assert_eq!(apply(1, json!({})), 1);
        assert_eq!(apply(2, json!({"effects":{"sigma_scale":8.0}})), -1);
        // Force a genuine candidate constructor failure. The existing layout
        // keeps its own fonts and remains paintable.
        let mut fonts = None;
        assert_eq!(
            with(handle, |engine| {
                fonts = Some(std::mem::take(&mut engine.fonts));
                Ok(0)
            }),
            0
        );
        assert_eq!(apply(2, json!({"amll":{"text_scale":1.6}})), -1);
        assert_eq!(
            with(handle, |engine| {
                engine.fonts = fonts.take().unwrap();
                assert_eq!(engine.tuning_sequence, 1);
                assert_eq!(engine.layout_key, tuned_key);
                assert_eq!(Some(state(engine)), original);
                assert!(engine.content_update == ContentUpdate::Keep);
                Ok(0)
            }),
            0
        );

        assert_eq!(kr_resize(handle, 640, 390, 1.0), 0);
        assert_eq!(kr_resize(handle, 390, 640, 1.0), 0);
        assert_eq!(
            with(handle, |engine| {
                assert_eq!(engine.layout_key, tuned_key);
                assert_eq!(Some(state(engine)), original);
                engine.content_update = ContentUpdate::Keep;
                Ok(0)
            }),
            0
        );
        assert_eq!(apply(2, json!({})), 0);
        assert_eq!(
            with(handle, |engine| {
                assert_eq!(engine.layout_key, default_key);
                let layout = engine.layout.as_ref().unwrap();
                assert_eq!(layout.font_size, 36.0);
                assert!(layout.plain_preparations >= default_count && default_count > 0);
                assert_eq!(Some(state(engine)), original);
                Ok(0)
            }),
            0
        );
    }

    #[test]
    fn dev_tuning_does_not_cancel_fling_or_reanchor_after_each_sample() {
        use crate::dev_tuning::tests::message;
        let fixture = FarAmllReturn::new(150, 14);
        assert_eq!(kr_scroll_by(fixture.0, 5.0), 0);
        assert_eq!(kr_fling(fixture.0, 1.0, 60.0), 0);
        let before = fixture.frame(76.0, 0.0, true, 150).unwrap();
        let packet = message(1, serde_json::json!({"amll":{"text_scale":1.25}}));
        // SAFETY: packet is live for the duration of the call.
        assert_eq!(
            unsafe { kr_apply_dev_tuning(fixture.0, 1, 77.0, packet.as_ptr(), packet.len()) },
            0
        );
        let first = fixture.frame(92.0, 0.0, true, 150).unwrap();
        let second = fixture.frame(108.0, 0.0, true, 150).unwrap();
        assert!(before.animating && first.animating && second.animating);
        assert_eq!(first.playback_ms, before.playback_ms);
        assert!(second.offset > first.offset, "{first:?} -> {second:?}");
        assert!((first.offset - second.offset).abs() < 30.0);
    }

    #[test]
    fn dev_tuning_keeps_a_return_deadline_and_effect_only_revisions_keep_layout() {
        use crate::dev_tuning::tests::message;
        use serde_json::json;
        let fixture = FarAmllReturn::new(32, 192);
        let handle = fixture.0;
        assert_eq!(kr_set_following(handle, true), 0);
        fixture.frame(100.0, 0.0, true, 32).unwrap();
        let prior = fixture.frame(116.0, 0.0, true, 32).unwrap();
        assert!(prior.returning);
        let now = 120.0;
        let mut before = None;
        assert_eq!(
            with(handle, |engine| {
                let layout = engine.layout.as_ref().unwrap();
                let anchor = ReturnAnchor::capture(layout, &engine.scroll, prior.playback_ms);
                before = Some((anchor.row, anchor.screen_y, engine.scroll.return_deadline()));
                Ok(0)
            }),
            0
        );
        let apply = |sequence, parameters| {
            let bytes = message(sequence, parameters);
            // SAFETY: bytes is live for the duration of the call.
            unsafe { kr_apply_dev_tuning(handle, sequence, now, bytes.as_ptr(), bytes.len()) }
        };
        assert_eq!(apply(1, json!({"amll":{"text_scale":1.2}})), 0);
        let mut address = 0;
        let mut key = String::new();
        assert_eq!(
            with(handle, |engine| {
                let layout = engine.layout.as_ref().unwrap();
                let (row, y, deadline) = before.unwrap();
                assert!(
                    (layout.painted_row_top(prior.playback_ms, row) - engine.scroll.position() - y)
                        .abs()
                        < 1e-6
                );
                assert_eq!(engine.scroll.return_deadline(), deadline);
                assert!(engine.following && engine.scroll.returning());
                address = std::ptr::from_ref(layout) as usize;
                key = engine.layout_key.clone();
                Ok(0)
            }),
            0
        );
        assert_eq!(
            apply(
                2,
                json!({
                    "amll":{"text_scale":1.2},
                    "timing":{"amll_float_min_ms":700.0},
                    "colors":{"foreground":[0.1,0.8,0.4]},
                    "effects":{"blur_strength":0.6},
                })
            ),
            0
        );
        assert_eq!(
            with(handle, |engine| {
                assert_eq!(
                    std::ptr::from_ref(engine.layout.as_ref().unwrap()) as usize,
                    address
                );
                assert_eq!(engine.layout_key, key);
                assert_eq!(engine.appearance.timing.amll_float_min_ms, 700.0);
                assert_eq!(engine.scroll.return_deadline(), before.unwrap().2);
                assert_eq!(engine.timeline.position(now), prior.playback_ms);
                Ok(0)
            }),
            0
        );
    }

    #[test]
    #[ignore = "requires a working Vulkan adapter for the resize and hit receipt proof"]
    fn dev_tuning_resize_keeps_the_presented_outgoing_and_guards_hits_through_retries() {
        use crate::dev_tuning::tests::message;
        use crate::gpu::OffscreenContent;
        use vello::peniko::Color;

        let fixture = FarAmllReturn::new(150, 14);
        let handle = fixture.0;
        assert_eq!(
            with(handle, |engine| {
                engine.render_epoch = Some(6);
                engine.surface.1 = Some(OffscreenContent::new(
                    engine.metrics.width,
                    engine.metrics.height,
                ));
                Ok(0)
            }),
            0
        );

        let present = |time, drawable_available: bool, color| {
            let mut pixel = None;
            let status = with(handle, |engine| {
                let Some(prepared) = prepare_drawable(
                    engine.layout.as_mut().unwrap(),
                    &engine.timeline,
                    Some((&mut engine.scroll, engine.following)),
                    AMLL_RETURN_MAX_STEP_MS,
                    || time,
                    || Ok(drawable_available.then_some(())),
                )?
                else {
                    return Ok(2);
                };
                let content = ContentFrame {
                    update: engine.content_update,
                    native_ms: prepared.native_ms,
                };
                let (readback, blending) =
                    engine.submit_prepared_frame(prepared, 0.0, |engine, (), _, _| {
                        Ok(engine.surface.1.as_mut().unwrap().present(content, color))
                    })?;
                engine.finish_content_frame(blending);
                engine.metrics.frames += 1;
                pixel = Some(readback);
                Ok(0)
            });
            assert_eq!(status, if drawable_available { 0 } else { 2 });
            pixel
        };

        let red = Color::from_rgba8(255, 0, 0, 128);
        let green = Color::from_rgba8(0, 255, 0, 128);
        let outgoing = present(40.0, true, red).unwrap();
        assert_eq!(outgoing, [128, 0, 0, 128]);
        let packet = message(1, serde_json::json!({"amll":{"text_scale":1.2}}));
        // SAFETY: the message is live for the duration of this call.
        assert_eq!(
            unsafe { kr_apply_dev_tuning(handle, 1, 60.0, packet.as_ptr(), packet.len()) },
            0
        );

        assert_eq!(kr_resize(handle, 640, 390, 1.0), 0);
        assert_eq!(kr_hit_test(handle, 100.0, 100.0), -5);
        assert_eq!(present(80.0, false, green), None);
        assert_eq!(kr_hit_test(handle, 100.0, 100.0), -5);
        assert_eq!(present(300.0, true, green), Some(outgoing));
        assert_eq!(kr_hit_test(handle, 100.0, 100.0), -5);

        let mixed = present(390.0, true, green).unwrap();
        assert!(
            mixed[0] > 60 && mixed[1] > 60 && mixed[2] == 0 && mixed[3] == 128,
            "{mixed:?}"
        );
        assert_eq!(kr_resize(handle, 440, 620, 1.0), 0);
        assert_eq!(present(450.0, false, green), None);
        assert_eq!(kr_hit_test(handle, 100.0, 100.0), -5);
        assert_eq!(present(700.0, true, green), Some(mixed));
        assert_eq!(kr_hit_test(handle, 100.0, 100.0), -5);
        assert_eq!(present(880.0, true, green), Some([0, 128, 0, 128]));

        let mut y = 0.0;
        assert_eq!(
            with(handle, |engine| {
                let layout = engine.layout.as_ref().unwrap();
                y = layout.scroll_anchor() + layout.row_top(150) - engine.scroll.position() + 10.0;
                Ok(0)
            }),
            0
        );
        assert_eq!(kr_hit_test(handle, 100.0, y), 150);
    }

    #[test]
    fn abi_v11_metrics_layout_matches_header() {
        assert_eq!(kr_abi_version(), 11);
        assert_eq!(std::mem::size_of::<Metrics>(), 168);
        assert_eq!(std::mem::offset_of!(Metrics, capabilities), 80);
        assert_eq!(std::mem::offset_of!(Metrics, animating), 84);
        assert_eq!(std::mem::offset_of!(Metrics, acquire_ms), 88);
        assert_eq!(std::mem::offset_of!(Metrics, completed), 120);
        assert_eq!(std::mem::offset_of!(Metrics, next_cue_native_ms), 152);
        assert_eq!(std::mem::offset_of!(Metrics, visible_changes), 160);
    }

    #[test]
    fn frame_trace_ffi_reports_feature_and_preserves_rejected_output() {
        assert_eq!(
            kr_frame_trace_available(),
            cfg!(feature = "dev-frame-trace")
        );
        let mut bytes = [0xab_u8; 32];
        let off = if kr_frame_trace_available() { -1 } else { 0 };
        // SAFETY: bytes is a valid writable buffer of the declared capacity.
        assert_eq!(
            unsafe {
                kr_frame_trace_copy_json(
                    0,
                    f64::NAN,
                    100.0,
                    0,
                    true,
                    bytes.as_mut_ptr(),
                    bytes.len(),
                )
            },
            off
        );
        // SAFETY: handle 0 is unknown and the caller buffer is valid.
        assert_eq!(
            unsafe {
                kr_frame_trace_copy_json(0, 100.0, 100.0, 0, true, bytes.as_mut_ptr(), bytes.len())
            },
            off
        );
        assert_eq!(bytes, [0xab; 32]);
        if !kr_frame_trace_available() {
            assert_eq!(kr_frame_trace_set(0, 1, 1, 0, 0.0), 1);
            assert_eq!(kr_frame_trace_render(0, 10.0, 10.0, 0.0, 1, 0), 1);
        }
    }

    fn preparation_fonts() -> crate::typography::Fonts {
        let mut fonts = crate::typography::Fonts::default();
        fonts
            .register(
                include_bytes!("../../../ExpoLyrics/assets/fonts/SF-Pro-Display-Regular.otf"),
                include_bytes!("../../../ExpoLyrics/assets/fonts/SF-Pro-Display-Bold.otf"),
            )
            .unwrap();
        fonts
    }

    fn preparation_track() -> TrackScene {
        let data: serde_json::Value =
            serde_json::from_str(include_str!("../test/background-voices.json")).unwrap();
        let packet =
            TrackPacket::parse(&serde_json::to_vec(&data["cases"][0]["packet"]).unwrap()).unwrap();
        let settings = packet.settings.clone().unwrap();
        TrackScene::with_fonts(
            packet.into_lines(),
            390,
            640,
            1.0,
            Some(&settings),
            &mut preparation_fonts(),
        )
        .unwrap()
    }

    #[test]
    fn translated_track_returns_through_intermediate_offsets_at_both_cadences() {
        use crate::typography::{PaintVoice, PaintWord, Settings, Style};

        const VIEWPORT: u32 = 640;
        const ROWS: u32 = 48;
        const TIME: f64 = 500.0;
        let text = "Return";
        let lines: Vec<_> = (0..ROWS)
            .map(|row| {
                let start = f64::from(row) * 1000.0;
                let end = start + 1000.0;
                Line {
                    text: text.into(),
                    start,
                    end,
                    background_end: end,
                    atoms: vec![crate::Atom {
                        bytes: 0..text.len(),
                        start,
                        end,
                    }],
                    paint: Some(PaintVoice {
                        translation: Some("Una línea traducida".into()),
                        start,
                        end,
                        text: text.into(),
                        words: vec![PaintWord {
                            appearance: None,
                            text: text.into(),
                            offset: 0,
                            start,
                            end,
                            joined: false,
                            gap_after: false,
                            group: None,
                            graphemes: text.chars().map(|letter| letter.to_string()).collect(),
                        }],
                        cjk_breaks: Vec::new(),
                        opposite: false,
                        duet: false,
                    }),
                    backgrounds: Vec::new(),
                }
            })
            .collect();
        let viewport = f64::from(VIEWPORT);
        let mut fonts = preparation_fonts();
        for style in [Style::Amll, Style::Spicy] {
            let settings = Settings {
                style,
                font_scale: 1.0,
                landscape: false,
            };
            for hz in [60, 120] {
                let mut layout = TrackScene::with_fonts(
                    lines.clone(),
                    390,
                    VIEWPORT,
                    1.0,
                    Some(&settings),
                    &mut fonts,
                )
                .unwrap();
                layout.prepare(TIME).unwrap();
                let mut scroll = FollowScroll::default();
                scroll.configure(style, 1.0, layout.lines().len());
                let command = layout.scroll_command(TIME, 0.0);
                scroll.sample(&command, 0.0, true);
                scroll.drag(
                    layout.row_top(24) - scroll.position(),
                    layout.max_scroll(),
                    viewport,
                );
                let start = manual_frame_for_test(&mut layout, &mut scroll, TIME, 16.0);
                let target = layout.scroll_target(TIME);
                assert!((start - target).abs() > viewport, "{style:?} at {hz} Hz");
                assert!(!scroll.release(0.0, layout.max_scroll(), viewport, Some(target), 16.0));
                scroll.resume_follow();

                let start_row = layout.return_coordinate(start).0;
                let target_row = layout.return_coordinate(target).0;
                let mut intermediate_frames = 0;
                for tick in 0..=hz {
                    let native_ms = 100.0 + f64::from(tick) * 1000.0 / f64::from(hz);
                    let (offset, _, _) = return_frame_for_test(
                        &mut layout,
                        &mut scroll,
                        TIME,
                        || native_ms,
                        || Ok(Some(())),
                    )
                    .expect("return pose must be drawable");
                    let row = layout.return_coordinate(offset).0;
                    if tick == 0 {
                        assert!(
                            (row - start_row).abs() < 1e-7,
                            "{style:?} at {hz} Hz: first frame"
                        );
                    }
                    let fraction = (row - target_row) / (start_row - target_row);
                    if (0.25..0.75).contains(&fraction) {
                        intermediate_frames += 1;
                    }
                    if !scroll.animating() {
                        break;
                    }
                }
                assert!(
                    intermediate_frames >= 2,
                    "{style:?} at {hz} Hz: skipped intermediate offsets"
                );
                assert!(
                    !scroll.animating(),
                    "{style:?} at {hz} Hz: return never settled"
                );
                assert!((scroll.position() - layout.scroll_target(TIME)).abs() < 1e-7);
            }
        }
    }

    #[test]
    fn acquisition_stall_retires_drawable_before_preparing_the_new_window() {
        use std::{cell::Cell, rc::Rc};
        struct Drawable(Rc<Cell<usize>>);
        impl Drop for Drawable {
            fn drop(&mut self) {
                self.0.set(self.0.get() - 1);
            }
        }
        let mut layout = preparation_track();
        let before = layout.lines()[0].start + 1.0;
        let after = layout.lines()[1].background_end + 2000.0;
        assert_ne!(
            layout.preparation_key(before),
            layout.preparation_key(after)
        );
        let mut timeline = Timeline::default();
        timeline.replace(1);
        timeline.anchor(1, 1, 0.0, 0.0, 0.0, true, 1.0).unwrap();
        let mut times = [before, after, after, after].into_iter();
        let held = Rc::new(Cell::new(0));
        let mut acquisitions = 0;
        let prepared = prepare_drawable(
            &mut layout,
            &timeline,
            None,
            f64::INFINITY,
            || times.next().unwrap(),
            || {
                assert_eq!(
                    held.get(),
                    0,
                    "previous drawable must be released before retry"
                );
                acquisitions += 1;
                held.set(held.get() + 1);
                Ok(Some(Drawable(held.clone())))
            },
        )
        .unwrap()
        .unwrap();
        assert_eq!(acquisitions, 2);
        assert_eq!(prepared.native_ms, after);
        assert_eq!(held.get(), 1);
        let mut expected = preparation_track();
        expected.prepare(before).unwrap();
        expected.prepare(after).unwrap();
        assert_eq!(
            layout.layout_json().unwrap(),
            expected.layout_json().unwrap()
        );
        drop(prepared);
        assert_eq!(held.get(), 0);
    }

    #[test]
    fn unavailable_drawable_prepares_without_sampling_animation_and_pause_holds_time() {
        let mut layout = preparation_track();
        let position = layout.lines()[0].start + 1.0;
        let mut timeline = Timeline::default();
        timeline.replace(1);
        timeline
            .anchor(1, 1, position, 0.0, 0.0, false, 1.0)
            .unwrap();
        let mut scroll = FollowScroll::default();
        let result = prepare_drawable::<()>(
            &mut layout,
            &timeline,
            Some((&mut scroll, false)),
            f64::INFINITY,
            || 100_000.0,
            || Ok(None),
        )
        .unwrap();
        assert!(result.is_none());
        assert!(layout.geometry_ready(0));
        assert_eq!(timeline.position(100_000.0), position);
        let prepared = prepare_drawable(
            &mut layout,
            &timeline,
            Some((&mut scroll, false)),
            f64::INFINITY,
            || 200_000.0,
            || Ok(Some(())),
        )
        .unwrap()
        .unwrap();
        assert_eq!(prepared.native_ms, 200_000.0);
        assert_eq!(timeline.position(prepared.native_ms), position);
    }

    #[test]
    fn layout_copy_size_query_short_buffer_and_cached_copy() {
        let mut lines = crate::fixture().unwrap();
        lines.truncate(1);
        let mut layout = TrackScene::from_lines(lines, 390, 640, 1.0).unwrap();
        assert!(layout.diagnostics.iter().all(serde_json::Value::is_null));
        // SAFETY: null output is a size query with no buffer access.
        let capacity =
            unsafe { copy_layout_receipt(&mut layout, std::ptr::null_mut(), 0) }.unwrap();
        let mut short = vec![0xa5; capacity - 1];
        // SAFETY: the short buffer has the advertised capacity.
        assert_eq!(
            unsafe { copy_layout_receipt(&mut layout, short.as_mut_ptr(), short.len()) }.unwrap(),
            capacity
        );
        assert!(
            short.iter().all(|b| *b == 0xa5),
            "short copy must not write partial JSON"
        );
        let mut bytes = vec![0xa5; capacity + 2];
        let allocations = crate::allocation_probe::measure(|| {
            // SAFETY: the output buffer exceeds the advertised capacity.
            assert_eq!(
                unsafe { copy_layout_receipt(&mut layout, bytes.as_mut_ptr(), capacity) }.unwrap(),
                capacity
            );
        });
        assert_eq!(
            allocations, 0,
            "size query and copy must reuse the serialized snapshot"
        );
        assert_eq!(bytes[capacity - 1], 0);
        assert_eq!(&bytes[capacity..], &[0xa5, 0xa5]);
        let receipt: serde_json::Value = serde_json::from_slice(&bytes[..capacity - 1]).unwrap();
        assert_eq!(receipt.as_array().unwrap().len(), 1);
        assert_eq!(receipt[0]["text"], layout.lines()[0].text);
    }
    #[test]
    fn new_track_resets_manual_follow_ownership_and_snaps_to_its_target() {
        use crate::typography::Style;
        let mut scroll = FollowScroll::default();
        scroll.configure(Style::Spicy, 3.0, 8);
        let old = crate::motion::Command {
            offset: 500.0,
            interval: 800.0,
            interlude: false,
            first_visible: 0,
            index: 1,
            visible: 0..8,
            scale: 3.0,
            style: Style::Spicy,
        };
        scroll.sample(&old, 0.0, true);
        scroll.note_manual_input(180.0, Some(old.offset), 0.0);
        scroll.drag(180.0, 2_000.0, 800.0);
        let mut following = false;
        reset_track_scroll(&mut scroll, &mut following, true);
        assert!(following, "a new song must not inherit manual ownership");
        let fresh = crate::motion::Command {
            offset: 900.0,
            ..old
        };
        assert_eq!(scroll.sample(&fresh, 2_000.0, true), 900.0);
        assert!(!scroll.animating());
        // The fresh song must not inherit the previous song's grace deadline.
        scroll.note_manual_input(-20.0, Some(880.0), 100.0);
        scroll.drag(-20.0, 2_000.0, 800.0);
        assert!(scroll.release(0.0, 2_000.0, 800.0, Some(880.0), 100.0));
    }

    #[test]
    fn same_track_revision_keeps_manual_follow_ownership() {
        use crate::typography::Style;
        let mut scroll = FollowScroll::default();
        scroll.configure(Style::Amll, 3.0, 8);
        let mut following = false;
        reset_track_scroll(&mut scroll, &mut following, false);
        assert!(
            !following,
            "translation, credits and layout revisions must keep manual ownership"
        );
    }

    #[test]
    fn empty_content_handoff_finishes_on_reduce_motion_and_never_crosses_playback_instances() {
        let fixture = FarAmllReturn::new(2, 5);
        let handle = fixture.0;
        let mut track_id = String::new();
        let mut position = 0.0;
        assert_eq!(
            with(handle, |engine| {
                engine.render_epoch = Some(10);
                engine.content_update = ContentUpdate::Keep;
                track_id.clone_from(&engine.track_id);
                position = engine.timeline.position;
                Ok(0)
            }),
            0
        );
        let submit = |generation, epoch, reduce_motion, title| {
            let json = serde_json::to_vec(&serde_json::json!({
                "schema": 6, "generation": generation, "track_id": track_id,
                "render_epoch": epoch, "reduce_motion": reduce_motion, "lines": [],
                "empty": { "title": title, "subtitle": "" },
                "settings": { "style": "amll", "font_scale": 1.0, "landscape": false }
            }))
            .unwrap();
            // SAFETY: the encoded packet is alive for the call.
            unsafe { kr_set_track(handle, json.as_ptr(), json.len()) }
        };
        assert_eq!(submit(2, 10, false, "Instrumental"), 0);
        assert_eq!(submit(3, 10, false, "No timed lyrics"), 0);
        assert_eq!(submit(2, 10, false, "Stale packet"), 1);
        assert_eq!(kr_hit_test(handle, 0.0, 0.0), -5);
        assert_eq!(
            with(handle, |engine| {
                assert!(engine.content_update == ContentUpdate::Fade);
                assert_eq!(engine.empty.as_ref().unwrap().title, "No timed lyrics");
                assert!(engine.timeline.anchored);
                assert_eq!(engine.timeline.position(5000.0), position);
                Ok(0)
            }),
            0
        );
        assert_eq!(submit(4, 10, true, "No timed lyrics"), 0);
        assert_eq!(
            with(handle, |engine| {
                assert!(engine.content_update == ContentUpdate::Clear);
                assert!(engine.timeline.anchored);
                assert_eq!(engine.timeline.position(5000.0), position);
                Ok(0)
            }),
            0
        );
        assert_eq!(submit(5, 11, false, "No timed lyrics"), 0);
        assert_eq!(kr_hit_test(handle, 0.0, 0.0), -1);
        assert_eq!(
            with(handle, |engine| {
                assert!(engine.content_update == ContentUpdate::Clear);
                assert!(!engine.timeline.anchored);
                assert!(engine.following);
                assert!(engine.saved_manual_anchor.is_none());
                Ok(0)
            }),
            0
        );
    }

    #[test]
    fn manual_input_consumes_the_pending_viewport_before_the_first_frame() {
        for drag in [true, false] {
            let fixture = FarAmllReturn::new(2, 10);
            let handle = fixture.0;
            let mut expected = 0.0;
            assert_eq!(
                with(handle, |engine| {
                    let layout = engine.layout.as_mut().unwrap();
                    let offset = engine.scroll.position();
                    let saved = layout.save_manual_anchor(offset);
                    expected = layout
                        .restore_manual_anchor(Some(&saved), engine.timeline.position)
                        .unwrap();
                    assert!(expected > 0.0);
                    engine.scroll.restore_manual(
                        0.0,
                        layout.max_scroll(),
                        f64::from(layout.height),
                    );
                    engine.saved_manual_anchor = Some(saved);
                    engine.restore_manual_after_empty = true;
                    Ok(0)
                }),
                0
            );
            if drag {
                assert_eq!(kr_scroll_by(handle, 5.0), 0);
                expected += 5.0;
            } else {
                assert_eq!(kr_fling(handle, 0.0, 0.0), 0);
            }
            assert_eq!(
                with(handle, |engine| {
                    assert!(!engine.restore_manual_after_empty);
                    assert!(engine.saved_manual_anchor.is_none());
                    assert!((engine.scroll.position() - expected).abs() < 1e-8);
                    Ok(0)
                }),
                0
            );
        }
    }

    #[test]
    fn manual_scroll_sharpens_and_follow_reengage_restores_blur_smoothly() {
        let mut blur = BlurRamp::default();
        assert_eq!(blur.value, 1.0);
        // Drag entry and inertia both keep every line sharp.
        blur.sharp();
        assert_eq!(blur.value, 0.0);
        assert!(!blur.advance(1_000.0));
        // A near-active release starts a tween rather than snapping blur on.
        // The first render remains sharp and anchors the tween.
        blur.restore();
        assert!(blur.advance(1_000.0));
        assert_eq!(blur.value, 0.0);
        let quarter = {
            blur.advance(1_055.0);
            blur.value
        };
        assert!(quarter > 0.0 && quarter < 1.0, "quarter value {quarter}");
        let half = {
            blur.advance(1_110.0);
            blur.value
        };
        assert!(half > quarter && half < 1.0, "half value {half}");
        assert!(blur.advance(1_219.0));
        assert!(!blur.advance(1_220.0));
        assert_eq!(blur.value, 1.0);
        // Repeated follow reconciliation during the ramp must not restart it.
        blur.sharp();
        blur.restore();
        blur.restore();
        assert!(blur.advance(2_000.0));
        blur.advance(2_110.0);
        assert!(blur.value > 0.0);
    }

    #[test]
    fn cancel_and_track_change_do_not_leave_stale_manual_blur() {
        let mut blur = BlurRamp::default();
        blur.sharp();
        blur.restore();
        assert!(blur.advance(4_000.0));
        blur.advance(4_100.0);
        assert!(blur.value > 0.0 && blur.value < 1.0);
        // A new drag during restoration cancels it and returns to sharp.
        blur.sharp();
        assert_eq!(blur.value, 0.0);
        assert!(!blur.advance(4_150.0));
        // A new track restores the default blur immediately.
        blur.reset();
        assert_eq!(blur.value, 1.0);
        assert!(!blur.advance(4_200.0));
        // An explicit follow cancel while already sharp stays inert.
        blur.sharp();
        blur.sharp();
        assert_eq!(blur.value, 0.0);
    }

    #[test]
    fn blur_restore_keeps_animating_while_playback_and_scroll_are_paused() {
        let mut blur = BlurRamp::default();
        blur.sharp();
        // The view was manual and paused long after its last frame.
        blur.restore();
        // The first actual frame after the idle gap is still sharp and only
        // anchors the tween, so a stale timestamp cannot skip the ramp.
        assert!(blur.advance(69_000.0));
        assert_eq!(blur.value, 0.0);
        // The render loop must keep requesting frames only because of blur.
        assert!(blur.advance(69_030.0));
        assert!(blur.value > 0.0 && blur.value < 1.0);
        assert!(blur.advance(69_219.0));
        assert!(!blur.advance(69_220.0));
        assert_eq!(blur.value, 1.0);
    }

    #[test]
    fn release_target_requires_ready_layout_anchor_and_matching_generation() {
        let track = preparation_track();
        let position = track.lines()[0].start + 1.0;
        assert!(release_target(None, true, 1, 1, position).is_none());
        assert!(release_target(Some(&track), false, 1, 1, position).is_none());
        assert!(release_target(Some(&track), true, 1, 2, position).is_none());
        assert_eq!(
            release_target(Some(&track), true, 1, 1, position),
            Some(track.scroll_target(position))
        );
    }

    #[test]
    fn release_target_projects_the_current_anchor_and_rejects_an_old_song() {
        let track = preparation_track();
        let mut timeline = Timeline::default();
        assert!(timeline.replace(1));
        assert!(timeline.anchor(1, 1, 1_000.0, 0.0, 0.0, true, 1.0).unwrap());
        let projected = timeline.position(500.0);
        assert_eq!(
            release_target(
                Some(&track),
                timeline.anchored,
                1,
                timeline.generation,
                projected
            ),
            Some(track.scroll_target(projected)),
            "a seek accepted before the next frame uses the projected anchor"
        );
        // A new track before the next frame leaves the timeline unanchored and
        // rejects an anchor from the old song, so release cannot recapture.
        assert!(timeline.replace(2));
        assert!(
            !timeline
                .anchor(1, 2, 9_000.0, 500.0, 500.0, true, 1.0)
                .unwrap()
        );
        assert!(
            release_target(
                Some(&track),
                timeline.anchored,
                2,
                timeline.generation,
                1_500.0
            )
            .is_none()
        );
    }

    #[test]
    fn missing_layout_after_an_anchor_requests_retry_not_a_parked_loop() {
        assert_eq!(missing_layout_status(false), 1);
        assert_eq!(missing_layout_status(true), 2);
    }

    #[test]
    fn panic_containment_and_invalid_handles() {
        assert_eq!(boundary(-7, || panic!("test panic")), -7);
        assert_eq!(kr_render(u64::MAX, 0.0, 0.0, 0.0), -1);
        assert_eq!(kr_destroy(u64::MAX), 0);
        assert_eq!(kr_set_following(u64::MAX, false), -1);
        assert_eq!(kr_scroll_by(u64::MAX, 10.0), -1);
        assert_eq!(kr_hit_test(u64::MAX, 10.0, 10.0), -1);
        let mut message = [0i8; 256];
        // SAFETY: stack output buffer has the advertised capacity.
        unsafe {
            kr_copy_error(message.as_mut_ptr(), message.len());
        }
        assert_ne!(message[0], 0);
    }

    #[test]
    fn frame_reuse_gate_follows_real_compose_live_pose_schedule() {
        use crate::{credits_switch_tests::track, typography::Style};

        let dt_ms = 1000.0 / 120.0;
        for style in [Style::Spicy, Style::Amll] {
            let mut layout = track(style, 900, 1329, 1.5);
            let mut appearance = crate::appearance::AppearanceState::default();
            let mut scroll = FollowScroll::default();
            scroll.configure(style, 1.5, layout.lines().len());
            let mut scene = vello::Scene::new();
            let mut overlay = vello::Scene::new();

            let mut native_ms = 0.0_f64;
            let mut pos_ms = 6_000.0_f64;

            // Warm into active playback (using real credits-switch track timings).
            for _ in 0..120 {
                layout.prepare(pos_ms).expect("prepare warm");
                let cmd = layout.scroll_command(pos_ms, scroll.position());
                scroll.sample(&cmd, native_ms, true);
                let _ = compose_live_pose(
                    &layout,
                    (
                        scroll.position(),
                        scroll.row_adjustments(),
                        scroll.animating(),
                    ),
                    &mut appearance,
                    (&mut scene, &mut overlay),
                    pos_ms,
                    native_ms,
                    (true, 1.0),
                );
                pos_ms += dt_ms;
                native_ms += dt_ms;
            }

            // Active playback MUST deny reuse.
            let (_, active_sched) = compose_live_pose(
                &layout,
                (
                    scroll.position(),
                    scroll.row_adjustments(),
                    scroll.animating(),
                ),
                &mut appearance,
                (&mut scene, &mut overlay),
                pos_ms,
                native_ms,
                (true, 1.0),
            );
            assert!(
                active_sched.continuous,
                "{style:?}: active frame must be continuous"
            );
            assert!(!frame_reuse_permitted(
                active_sched.continuous,
                false,
                false,
                false,
                ContentUpdate::Keep,
            ));

            // Pause and converge using real compose_live_pose scheduling.
            let mut settled_tick = None;
            let mut saw_converging_denied = false;
            for tick in 0..480 {
                native_ms += dt_ms;
                layout.prepare(pos_ms).expect("prepare pause");
                let cmd = layout.scroll_command(pos_ms, scroll.position());
                scroll.sample(&cmd, native_ms, true);
                let (_, sched) = compose_live_pose(
                    &layout,
                    (
                        scroll.position(),
                        scroll.row_adjustments(),
                        scroll.animating(),
                    ),
                    &mut appearance,
                    (&mut scene, &mut overlay),
                    pos_ms,
                    native_ms,
                    (false, 1.0),
                );
                let allowed = frame_reuse_permitted(
                    sched.continuous,
                    false,
                    false,
                    false,
                    ContentUpdate::Keep,
                );
                if sched.continuous {
                    assert!(!allowed);
                    saw_converging_denied = true;
                } else {
                    assert!(allowed, "{style:?}: settled tick {tick} must permit reuse");
                    settled_tick = Some(tick);
                    break;
                }
            }
            assert!(
                saw_converging_denied,
                "{style:?}: expected at least one paused converging tick denied"
            );
            assert!(
                settled_tick.is_some(),
                "{style:?}: expected spring/appearance to settle within 4s"
            );

            // While settled, any invalidation flag must deny reuse.
            assert!(!frame_reuse_permitted(
                false,
                true,
                false,
                false,
                ContentUpdate::Keep
            ));
            assert!(!frame_reuse_permitted(
                false,
                false,
                true,
                false,
                ContentUpdate::Keep
            ));
            assert!(!frame_reuse_permitted(
                false,
                false,
                false,
                true,
                ContentUpdate::Keep
            ));
            assert!(!frame_reuse_permitted(
                false,
                false,
                false,
                false,
                ContentUpdate::Fade
            ));
            assert!(!frame_reuse_permitted(
                false,
                false,
                false,
                false,
                ContentUpdate::Clear
            ));

            // Second settled tick stays permitted.
            native_ms += dt_ms;
            layout.prepare(pos_ms).expect("prepare settled2");
            let cmd = layout.scroll_command(pos_ms, scroll.position());
            scroll.sample(&cmd, native_ms, true);
            let (_, settled2_sched) = compose_live_pose(
                &layout,
                (
                    scroll.position(),
                    scroll.row_adjustments(),
                    scroll.animating(),
                ),
                &mut appearance,
                (&mut scene, &mut overlay),
                pos_ms,
                native_ms,
                (false, 1.0),
            );
            assert!(!settled2_sched.continuous);
            assert!(frame_reuse_permitted(
                settled2_sched.continuous,
                false,
                false,
                false,
                ContentUpdate::Keep,
            ));

            // Manual scroll denies reuse while moving.
            let (_, manual_sched) = compose_live_pose(
                &layout,
                (scroll.position() + 42.0, &[], true),
                &mut appearance,
                (&mut scene, &mut overlay),
                pos_ms,
                native_ms,
                (false, 1.0),
            );
            assert!(manual_sched.continuous);
            assert!(!frame_reuse_permitted(
                manual_sched.continuous,
                false,
                false,
                false,
                ContentUpdate::Keep,
            ));

            // Seek while paused perturbs schedule/scroll and gate matches !continuous.
            let prev_scroll = scroll.position();
            pos_ms = 12_000.0;
            native_ms += dt_ms;
            layout.prepare(pos_ms).expect("prepare seek");
            let cmd = layout.scroll_command(pos_ms, scroll.position());
            scroll.sample(&cmd, native_ms, false);
            let (_, seek_sched) = compose_live_pose(
                &layout,
                (
                    scroll.position(),
                    scroll.row_adjustments(),
                    scroll.animating(),
                ),
                &mut appearance,
                (&mut scene, &mut overlay),
                pos_ms,
                native_ms,
                (false, 1.0),
            );
            assert!(
                seek_sched.continuous
                    || seek_sched.visible_changes
                    || (scroll.position() - prev_scroll).abs() > 0.5,
                "{style:?}: seek must perturb schedule or scroll position"
            );
            assert_eq!(
                frame_reuse_permitted(
                    seek_sched.continuous,
                    false,
                    false,
                    false,
                    ContentUpdate::Keep,
                ),
                !seek_sched.continuous
            );

            // Resume playback immediately denies reuse.
            pos_ms += dt_ms;
            native_ms += dt_ms;
            layout.prepare(pos_ms).expect("prepare resume");
            let cmd = layout.scroll_command(pos_ms, scroll.position());
            scroll.sample(&cmd, native_ms, true);
            let (_, resume_sched) = compose_live_pose(
                &layout,
                (
                    scroll.position(),
                    scroll.row_adjustments(),
                    scroll.animating(),
                ),
                &mut appearance,
                (&mut scene, &mut overlay),
                pos_ms,
                native_ms,
                (true, 1.0),
            );
            assert!(resume_sched.continuous);
            assert!(!frame_reuse_permitted(
                resume_sched.continuous,
                false,
                false,
                false,
                ContentUpdate::Keep,
            ));
        }
    }
}
