//! Vello rasterization, shared GPU blur/composition, optional timestamp brackets.
#[cfg(feature = "dev-frame-trace")]
use crate::frame_trace::{Capture, GPU_SLOTS, GpuSlot, Request, Trace};
use serde::Serialize;
use std::{
    fs::File,
    io::BufWriter,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
        mpsc,
    },
    time::Instant,
};
use vello::{AaConfig, AaSupport, RenderParams, Renderer, RendererOptions, Scene, peniko::Color};
use wgpu::{util::DeviceExt, *};
type Error = Box<dyn std::error::Error>;

// Shared by Spicy and AMLL. Narrow the distance kernels to 40% of the
// original sigma so each separable pass also executes fewer texture taps.
// Emphasized glyph glow shares these bases, so its spread narrows too.
pub(crate) const LYRIC_BLUR_SIGMA_SCALE: f32 = 0.4;
const GAUSSIAN_WEIGHTS: usize = 40;

pub(crate) fn gaussian_radius(sigma: f32) -> Option<usize> {
    let radius = (sigma * 3.0).ceil();
    (sigma.is_finite() && sigma > 0.0 && radius < GAUSSIAN_WEIGHTS as f32)
        .then_some(radius as usize)
}

fn gaussian_uniform(values: [f32; 4]) -> [u8; 16 * (1 + GAUSSIAN_WEIGHTS)] {
    let sigma = values[2];
    let radius = gaussian_radius(sigma).expect("validated Gaussian sigma");
    let mut weights = [0.0f32; GAUSSIAN_WEIGHTS];
    for (i, weight) in weights.iter_mut().enumerate().take(radius + 1) {
        *weight = (-((i * i) as f32) / (2.0 * sigma * sigma)).exp();
    }
    let total = weights[0] + 2.0 * weights[1..=radius].iter().sum::<f32>();
    let mut bytes = [0; 16 * (1 + GAUSSIAN_WEIGHTS)];
    for (slot, value) in bytes[..16].chunks_exact_mut(4).zip(values) {
        slot.copy_from_slice(&value.to_le_bytes());
    }
    for (slot, weight) in bytes[16..].chunks_exact_mut(16).zip(weights) {
        slot[..4].copy_from_slice(&(weight / total).to_le_bytes());
    }
    bytes
}

fn sigma_uniforms(scale: f32, sigma_scale: f32) -> [[f32; 4]; 4] {
    let near = 0.625 * scale * sigma_scale;
    let far = 1.5 * scale * sigma_scale;
    [
        [1.0, 0.0, near, 0.0],
        [0.0, 1.0, near, 0.0],
        [1.0, 0.0, far, 0.0],
        [0.0, 1.0, far, 0.0],
    ]
}

#[derive(Serialize)]
pub struct FrameStats {
    pub cpu_encode_ms: f64,
    pub wait_readback_ms: f64,
    pub gpu_interval_ms: Option<f64>,
}
struct Timestamps {
    queries: QuerySet,
    resolve: Buffer,
    readback: Buffer,
}
// Match composite.wgsl exactly. A skipped tier is never sampled by the
// composite, including the two Gaussian bases used for active glyph glow.
fn required_blur_tiers(
    height: u32,
    protection: (f32, f32),
    scale: f32,
    blur: bool,
    glow: bool,
) -> usize {
    if glow {
        return 2;
    }
    let max_distance = protection
        .0
        .max((height - 1) as f32 - protection.1)
        .max(0.0);
    if !blur || max_distance == 0.0 {
        0
    } else if max_distance <= 160.0 * scale {
        1
    } else {
        2
    }
}

/// Uniform offsets have to be a multiple of this on every device.
const BLOCK: u64 = 256;

struct Filter {
    radius: u32,
    downsample: ComputePipeline,
    downsample_group: BindGroup,
    extent: (u32, u32),
    pipeline: ComputePipeline,
    groups: Vec<BindGroup>,
    composite: ComputePipeline,
    composite_group: BindGroup,
    /// The protected band, then the origin of each changed area, `BLOCK` bytes apart.
    frame: Buffer,
    blur: Buffer,
    strength: [u8; 4],
    tint: Buffer,
    gaussian: Vec<Buffer>,
    // Textures retained for the lifetime of the bind groups, avoiding per-frame allocation.
    _textures: Vec<Texture>,
}

pub struct Gpu {
    device: Device,
    adapter_handle: Adapter,
    queue: Queue,
    renderer: Renderer,
    sharp: Texture,
    sharp_view: TextureView,
    overlay: Texture,
    overlay_view: TextureView,
    overlay_needs_clear: bool,
    target: Texture,
    target_view: TextureView,
    filter: Filter,
    tuning_effects: crate::dev_tuning::Effects,
    theme: Option<[u8; 4]>,
    tuning_colors: crate::dev_tuning::Colors,
    retained: crate::frame_reuse::RetainedFrameState,
    frame_reuse_enabled: bool,
    last_frame_reused: bool,
    last_reuse_check_ms: f64,
    atlas: Option<crate::glyph_atlas::GlyphAtlas>,
    atlas_enabled: bool,
    atlas_init_ms: f64,
    last_used_atlas: bool,
    last_fallback_reason: Option<crate::glyph_atlas::FallbackReason>,
    last_atlas_prep_ms: f64,
    last_atlas_uploads: usize,
    /// The glyphs `sharp` and `target` show, and everything else that shaped them.
    painted: Option<([u32; 6], crate::glyph_atlas::PreparedAtlas)>,
    last_clip_count: usize,
    timestamps: Option<Timestamps>,
    /// A live surface sends each frame together with its copy to the screen.
    hold_commands: bool,
    held: Option<wgpu::CommandBuffer>,
    width: u32,
    height: u32,
    scale: f32,
    error: Arc<Mutex<Option<String>>>,
    pub adapter: String,
    pub capabilities: u32,
}

fn overlay_texture(device: &Device, width: u32, height: u32) -> Texture {
    device.create_texture(&TextureDescriptor {
        label: Some("unfiltered-footer"),
        size: Extent3d {
            width,
            height,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: TextureDimension::D2,
        format: TextureFormat::Rgba8Unorm,
        usage: TextureUsages::STORAGE_BINDING
            | TextureUsages::TEXTURE_BINDING
            | TextureUsages::RENDER_ATTACHMENT,
        view_formats: &[],
    })
}

fn texture(device: &Device, width: u32, height: u32, label: &str) -> Texture {
    texture_format(device, width, height, label, TextureFormat::Rgba8Unorm)
}
fn texture_format(
    device: &Device,
    width: u32,
    height: u32,
    label: &str,
    format: TextureFormat,
) -> Texture {
    device.create_texture(&TextureDescriptor {
        label: Some(label),
        size: Extent3d {
            width,
            height,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: TextureDimension::D2,
        format,
        usage: TextureUsages::STORAGE_BINDING
            | TextureUsages::TEXTURE_BINDING
            | TextureUsages::COPY_SRC,
        view_formats: &[],
    })
}
fn uniform(device: &Device, label: &str, values: [f32; 4]) -> Buffer {
    let bytes: Vec<u8> = values.into_iter().flat_map(f32::to_le_bytes).collect();
    device.create_buffer_init(&util::BufferInitDescriptor {
        label: Some(label),
        contents: &bytes,
        usage: BufferUsages::UNIFORM | BufferUsages::COPY_DST,
    })
}
#[cfg(test)]
const BAKED_COMPOSITE: &str = r#"@group(0) @binding(0) var sharp: texture_2d<f32>;
@group(0) @binding(1) var near: texture_2d<f32>;
@group(0) @binding(2) var far: texture_2d<f32>;
@group(0) @binding(3) var output: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(4) var<uniform> band: vec4<f32>;
@group(0) @binding(5) var overlay: texture_2d<f32>;
@group(0) @binding(6) var<uniform> blur: vec4<f32>;
fn linear(c: vec3<f32>) -> vec3<f32> {
    return select(pow((c + 0.055) / 1.055, vec3<f32>(2.4)), c / 12.92, c <= vec3<f32>(0.04045));
}
fn padded(t: texture_2d<f32>, p: vec2<i32>) -> vec4<f32> {
    if any(p < vec2<i32>(0)) || any(p >= vec2<i32>(textureDimensions(t))) { return vec4<f32>(0.0); }
    return textureLoad(t, p, 0);
}
fn reconstructed(t: texture_2d<f32>, p: vec2<u32>) -> vec4<f32> {
    let q = (vec2<f32>(p) + 0.5) * 0.25 - 0.5;
    let lo = vec2<i32>(floor(q)); let f = fract(q);
    return mix(mix(padded(t, lo), padded(t, lo + vec2<i32>(1,0)), f.x),
               mix(padded(t, lo + vec2<i32>(0,1)), padded(t, lo + vec2<i32>(1,1)), f.x), f.y);
}
@compute @workgroup_size(8, 8)
fn composite(@builtin(global_invocation_id) gid: vec3<u32>) {
    let size = textureDimensions(sharp);
    if any(gid.xy >= size) { return; }
    let d = max(max(band.x - f32(gid.y), f32(gid.y) - band.y), 0.0);
    let flags=u32(band.z);
    // Manual scrolling lowers blur.x to zero while leaving the protected band
    // and the glow path untouched. The two blur bases are still sampled only
    // when strength is positive.
    let strength = clamp(d / (60.0 * band.w), 0.0, 1.0) * f32(flags & 1u) * clamp(blur.x, 0.0, 1.0);
    let far_weight = clamp((d - 160.0 * band.w) / (60.0 * band.w), 0.0, 1.0);
    let c = textureLoad(sharp, gid.xy, 0);
    var color = vec4<f32>(linear(c.rgb) * c.a, c.a);
    if strength > 0.0 {
        var blurred = reconstructed(near, gid.xy);
        if far_weight > 0.0 { blurred = mix(blurred, reconstructed(far, gid.xy), far_weight); }
        color = mix(color, blurred, strength);
    }
    if (flags & 2u) != 0u {
        var alpha=color.r;
        // Actual glyph emission in the existing near/far Gaussian bases. The
        // 24px padded shared protected envelope exceeds the far kernel's 3 sigma.
        if (flags & 4u) != 0u && d <= 24.0 * band.w {
            let glow=clamp(reconstructed(near,gid.xy).g+reconstructed(far,gid.xy).b,0.0,1.0);
            alpha=alpha+glow*(1.0-alpha);
        }
        color=vec4<f32>(alpha);
    }
    // Attribution is ordinary RGBA, outside the lyric emission and blur passes.
    let footer = textureLoad(overlay, gid.xy, 0);
    let foreground = vec4<f32>(linear(footer.rgb) * footer.a, footer.a);
    color = foreground + color * (1.0 - foreground.a);
    let edge = min(f32(gid.y), f32(size.y - 1u - gid.y));
    // Fade alpha AND RGB together: no arbitrary left-edge background sample.
    textureStore(output, gid.xy, color * clamp(edge / 30.0, 0.0, 1.0));
}
"#;

fn composite_source() -> &'static str {
    include_str!("composite.wgsl")
}

fn composite_hw_bilinear_source() -> &'static str {
    include_str!("composite_hw_bilinear.wgsl")
}

/// The same shader, starting at the pixel in the uniform at `binding`, so a
/// dispatch can cover only the changed area.
fn from_origin(source: &str, binding: u32) -> String {
    const HEAD: &str = "@builtin(global_invocation_id) gid: vec3<u32>) {";
    assert_eq!(source.matches(HEAD).count(), 1, "one compute entry point");
    let offset = "@builtin(global_invocation_id) id: vec3<u32>) {\n    let gid = id + origin;";
    let body = source.replace(HEAD, offset);
    format!("{body}\n@group(0) @binding({binding}) var<uniform> origin: vec3<u32>;\n")
}

fn supports_hw_bilinear(adapter: &Adapter) -> bool {
    adapter
        .get_texture_format_features(TextureFormat::Rgba16Float)
        .flags
        .contains(TextureFormatFeatureFlags::FILTERABLE)
}

fn pipeline(device: &Device, label: &str, source: &str, entry: &str) -> ComputePipeline {
    let module = device.create_shader_module(ShaderModuleDescriptor {
        label: Some(label),
        source: ShaderSource::Wgsl(source.into()),
    });
    device.create_compute_pipeline(&ComputePipelineDescriptor {
        label: Some(label),
        layout: None,
        module: &module,
        entry_point: Some(entry),
        compilation_options: Default::default(),
        cache: None,
    })
}
fn view_entry(binding: u32, view: &TextureView) -> BindGroupEntry<'_> {
    BindGroupEntry {
        binding,
        resource: BindingResource::TextureView(view),
    }
}
fn read_buffer(device: &Device, buffer: &Buffer) -> Result<Vec<u8>, Error> {
    let (tx, rx) = mpsc::channel();
    buffer.slice(..).map_async(MapMode::Read, move |result| {
        let _ = tx.send(result);
    });
    device.poll(PollType::wait_indefinitely())?;
    rx.recv()??;
    let data = buffer.slice(..).get_mapped_range()?;
    let bytes = data.to_vec();
    drop(data);
    buffer.unmap();
    Ok(bytes)
}
impl Filter {
    /// Playback keeps one strength, and every upload costs a staging buffer.
    fn set_strength(&mut self, queue: &Queue, strength: [u8; 4]) {
        if self.strength != strength {
            queue.write_buffer(&self.blur, 0, &strength);
            self.strength = strength;
        }
    }
    #[allow(clippy::too_many_arguments)]
    fn new(
        device: &Device,
        sharp: &Texture,
        overlay: &Texture,
        target: &Texture,
        width: u32,
        height: u32,
        scale: f32,
        use_hw_bilinear: bool,
    ) -> Self {
        let pipeline = pipeline(
            device,
            "shared separable blur",
            &from_origin(include_str!("blur.wgsl"), 3),
            "blur",
        );
        let composite = crate::gpu::pipeline(
            device,
            if use_hw_bilinear {
                "protected composite (hw bilinear)"
            } else {
                "protected composite"
            },
            &from_origin(
                if use_hw_bilinear {
                    composite_hw_bilinear_source()
                } else {
                    composite_source()
                },
                9,
            ),
            "composite",
        );
        let downsample = crate::gpu::pipeline(
            device,
            "linear premultiplied box downsample",
            &from_origin(include_str!("downsample.wgsl"), 2),
            "downsample",
        );
        // Keep Vello and protected glyphs full resolution. Only the shared
        // Gaussian bases use quarter-size pixels. Sigma halves relative to the
        // previous half-size buffers, preserving the point-space blur radius.
        let extent = (width.div_ceil(4), height.div_ceil(4));
        let textures: Vec<_> = [
            "quarter-linear-premultiplied",
            "near-horizontal",
            "near-vertical",
            "far-horizontal",
            "far-vertical",
        ]
        .iter()
        .map(|label| {
            texture_format(
                device,
                extent.0,
                extent.1,
                label,
                TextureFormat::Rgba16Float,
            )
        })
        .collect();
        let views: Vec<_> = textures
            .iter()
            .map(|t| t.create_view(&Default::default()))
            .collect();
        let sharp_view = sharp.create_view(&Default::default());
        let target_view = target.create_view(&Default::default());
        let frame = device.create_buffer(&BufferDescriptor {
            label: Some("protected band and changed areas"),
            size: 4 * BLOCK + 16,
            usage: BufferUsages::UNIFORM | BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let block = |binding, i: u64| BindGroupEntry {
            binding,
            resource: BindingResource::Buffer(BufferBinding {
                buffer: &frame,
                offset: i * BLOCK,
                size: BufferSize::new(16),
            }),
        };
        let downsample_group = device.create_bind_group(&BindGroupDescriptor {
            label: Some("downsample inputs"),
            layout: &downsample.get_bind_group_layout(0),
            entries: &[
                view_entry(0, &sharp_view),
                view_entry(1, &views[0]),
                block(2, 1),
            ],
        });
        let radius =
            gaussian_radius(1.5 * scale * LYRIC_BLUR_SIGMA_SCALE).expect("valid sigma") as u32;
        let sigma = sigma_uniforms(scale, LYRIC_BLUR_SIGMA_SCALE);
        let specs = [
            (&views[0], &views[1]),
            (&views[1], &views[2]),
            (&views[0], &views[3]),
            (&views[3], &views[4]),
        ];
        let mut gaussian = Vec::with_capacity(specs.len());
        let groups = specs
            .into_iter()
            .zip(sigma)
            .enumerate()
            .map(|(axis, ((input, output), values))| {
                let usage = BufferUsages::UNIFORM | BufferUsages::COPY_DST;
                let params = device.create_buffer_init(&util::BufferInitDescriptor {
                    label: Some("cached normalized Gaussian weights"),
                    contents: &gaussian_uniform(values),
                    usage,
                });
                let group = device.create_bind_group(&BindGroupDescriptor {
                    label: Some("shared blur"),
                    layout: &pipeline.get_bind_group_layout(0),
                    entries: &[
                        view_entry(0, input),
                        view_entry(1, output),
                        BindGroupEntry {
                            binding: 2,
                            resource: params.as_entire_binding(),
                        },
                        block(3, 2 + axis as u64 % 2),
                    ],
                });
                gaussian.push(params);
                group
            })
            .collect();
        let blur = uniform(device, "inactive line blur strength", [1.0, 0.0, 0.0, 0.0]);
        let tint = device.create_buffer_init(&util::BufferInitDescriptor {
            label: Some("final lyric tint"),
            contents: &[0; 32],
            usage: BufferUsages::UNIFORM | BufferUsages::COPY_DST,
        });
        let overlay_view = overlay.create_view(&Default::default());
        let linear_sampler = use_hw_bilinear.then(|| {
            device.create_sampler(&SamplerDescriptor {
                label: Some("composite linear clamp sampler"),
                address_mode_u: AddressMode::ClampToEdge,
                address_mode_v: AddressMode::ClampToEdge,
                mag_filter: FilterMode::Linear,
                min_filter: FilterMode::Linear,
                ..Default::default()
            })
        });
        let mut comp_entries = vec![
            view_entry(0, &sharp_view),
            view_entry(1, &views[2]),
            view_entry(2, &views[4]),
            view_entry(3, &target_view),
            view_entry(5, &overlay_view),
            BindGroupEntry {
                binding: 6,
                resource: blur.as_entire_binding(),
            },
            BindGroupEntry {
                binding: 7,
                resource: tint.as_entire_binding(),
            },
            block(4, 0),
            block(9, 4),
        ];
        if let Some(sampler) = &linear_sampler {
            comp_entries.push(BindGroupEntry {
                binding: 8,
                resource: BindingResource::Sampler(sampler),
            });
        }
        let composite_group = device.create_bind_group(&BindGroupDescriptor {
            label: Some("composite inputs"),
            layout: &composite.get_bind_group_layout(0),
            entries: &comp_entries,
        });
        Self {
            radius,
            downsample,
            downsample_group,
            extent,
            pipeline,
            groups,
            composite,
            composite_group,
            frame,
            blur,
            strength: 1.0_f32.to_le_bytes(),
            tint,
            gaussian,
            _textures: textures,
        }
    }
    fn encode(
        &self,
        queue: &Queue,
        encoder: &mut CommandEncoder,
        (width, height): (u32, u32),
        tiers: usize,
        band: [f32; 4],
        dirty: Option<[u32; 4]>,
    ) {
        let (qw, qh) = self.extent;
        let mut areas = [
            [0, 0, qw, qh],
            [0, 0, qw, qh],
            [0, 0, qw, qh],
            [0, 0, width, height],
        ];
        if let Some([x0, y0, x1, y1]) = dirty {
            // Each output texel reads rows 4j-2..=4j+5, then the blur spreads by its radius.
            let r = self.radius;
            let q = [
                x0 / 4,
                y0.saturating_sub(5) / 4,
                x1.div_ceil(4).min(qw),
                ((y1 + 1) / 4 + 1).min(qh),
            ];
            let h = [q[0].saturating_sub(r), q[1], (q[2] + r).min(qw), q[3]];
            let v = [h[0], q[1].saturating_sub(r), h[2], (q[3] + r).min(qh)];
            let c = [
                (v[0] * 4).saturating_sub(4),
                (v[1] * 4).saturating_sub(4),
                (v[2] * 4 + 4).min(width),
                (v[3] * 4 + 4).min(height),
            ];
            areas = [q, h, v, c];
        }
        // One upload. Each one costs a staging buffer.
        let mut bytes = [0; 4 * BLOCK as usize + 16];
        bytes[..16].copy_from_slice(&band.map(f32::to_le_bytes).concat());
        for (i, a) in areas.iter().enumerate() {
            let at = (i + 1) * BLOCK as usize;
            bytes[at..at + 16]
                .copy_from_slice(&crate::glyph_atlas::region_bytes([a[0], a[1], 0, 0]));
        }
        queue.write_buffer(&self.frame, 0, &bytes);
        let size = |i: usize| {
            (
                (areas[i][2] - areas[i][0]).div_ceil(8),
                (areas[i][3] - areas[i][1]).div_ceil(8),
            )
        };
        if tiers > 0 {
            let mut pass = encoder.begin_compute_pass(&ComputePassDescriptor {
                label: Some("quarter-resolution 4x4 box"),
                timestamp_writes: None,
            });
            pass.set_pipeline(&self.downsample);
            pass.set_bind_group(0, &self.downsample_group, &[]);
            pass.dispatch_workgroups(size(0).0, size(0).1, 1);
        }
        for (axis, group) in self.groups.iter().enumerate().take(tiers * 2) {
            let mut pass = encoder.begin_compute_pass(&ComputePassDescriptor {
                label: Some("shared blur tier/axis"),
                timestamp_writes: None,
            });
            pass.set_pipeline(&self.pipeline);
            pass.set_bind_group(0, group, &[]);
            pass.dispatch_workgroups(size(1 + axis % 2).0, size(1 + axis % 2).1, 1);
        }
        let mut pass = encoder.begin_compute_pass(&ComputePassDescriptor {
            label: Some("protected composite"),
            timestamp_writes: None,
        });
        pass.set_pipeline(&self.composite);
        pass.set_bind_group(0, &self.composite_group, &[]);
        pass.dispatch_workgroups(size(3).0, size(3).1, 1);
    }
}
impl Gpu {
    pub async fn new(width: u32, height: u32) -> Result<Self, Error> {
        Self::new_scaled(width, height, 1.0).await
    }
    pub async fn new_scaled(width: u32, height: u32, scale: f32) -> Result<Self, Error> {
        if width == 0
            || height == 0
            || width > 8192
            || height > 8192
            || !scale.is_finite()
            || !(0.5..=4.0).contains(&scale)
        {
            return Err("Invalid offscreen extent/scale".into());
        }
        let instance = Instance::new(InstanceDescriptor {
            backends: Backends::VULKAN,
            ..InstanceDescriptor::new_without_display_handle()
        });
        Self::create(&instance, None, width, height, scale).await
    }
    async fn create(
        instance: &Instance,
        surface: Option<&Surface<'_>>,
        width: u32,
        height: u32,
        scale: f32,
    ) -> Result<Self, Error> {
        let adapter = instance
            .request_adapter(&RequestAdapterOptions {
                power_preference: PowerPreference::LowPower,
                force_fallback_adapter: false,
                compatible_surface: surface,
                ..Default::default()
            })
            .await?;
        let adapter_name = format!("{:?}", adapter.get_info());
        println!("Adapter: {adapter_name}");
        let wanted = Features::TIMESTAMP_QUERY | Features::TIMESTAMP_QUERY_INSIDE_ENCODERS;
        let timestamp_supported = adapter.features().contains(wanted);
        // GPU Vello, compute blur, adapter timestamp, adapter encoder timestamp,
        // enabled bracket features. Rendering never depends on timestamp queries.
        let capabilities =
            3 | if adapter.features().contains(Features::TIMESTAMP_QUERY) {
                4
            } else {
                0
            } | if adapter
                .features()
                .contains(Features::TIMESTAMP_QUERY_INSIDE_ENCODERS)
            {
                8
            } else {
                0
            } | if timestamp_supported { 16 } else { 0 };
        let mut required_limits = wgpu::Limits::default();
        required_limits.max_inter_stage_shader_variables = required_limits
            .max_inter_stage_shader_variables
            .min(adapter.limits().max_inter_stage_shader_variables);
        #[cfg(target_os = "android")]
        {
            const REQUIRED_UNIFORM_BINDING_SIZE: u64 = 656;
            let allowed_limits = adapter.limits();
            if allowed_limits.max_uniform_buffer_binding_size < REQUIRED_UNIFORM_BINDING_SIZE {
                return Err(format!(
                    "Android GPU uniform policy unsupported on {adapter_name}: max_uniform_buffer_binding_size requested={} allowed={}",
                    REQUIRED_UNIFORM_BINDING_SIZE, allowed_limits.max_uniform_buffer_binding_size
                )
                .into());
            }
            required_limits.max_uniform_buffer_binding_size = required_limits
                .max_uniform_buffer_binding_size
                .min(allowed_limits.max_uniform_buffer_binding_size);
            let mut failures = Vec::new();
            required_limits.check_limits_with_fail_fn(
                &allowed_limits,
                false,
                |name, requested, allowed| {
                    failures.push(format!("{name} requested={requested} allowed={allowed}"));
                },
            );
            if !failures.is_empty() {
                return Err(format!(
                    "Android GPU limits unsupported on {adapter_name}: {}",
                    failures.join(", ")
                )
                .into());
            }
        }
        let (device, queue) = adapter
            .request_device(&DeviceDescriptor {
                label: Some("lyrics-renderer"),
                required_features: if timestamp_supported {
                    wanted
                } else {
                    Features::empty()
                },
                required_limits,
                #[cfg(target_os = "android")]
                memory_hints: MemoryHints::MemoryUsage,
                ..Default::default()
            })
            .await?;
        let error = Arc::new(Mutex::new(None));
        let errors = error.clone();
        device.on_uncaptured_error(Arc::new(move |message| {
            *errors.lock().unwrap_or_else(|e| e.into_inner()) =
                Some(format!("GPU error: {message}"));
        }));
        let errors = error.clone();
        device.set_device_lost_callback(move |reason, message| {
            *errors.lock().unwrap_or_else(|e| e.into_inner()) =
                Some(format!("GPU device lost: {reason:?}: {message}"));
        });
        let renderer = Renderer::new(
            &device,
            RendererOptions {
                antialiasing_support: AaSupport::area_only(),
                ..Default::default()
            },
        )?;
        let sharp = texture(&device, width, height, "vello-sharp");
        let target = texture(&device, width, height, "final-composite");
        let overlay = overlay_texture(&device, width, height);
        let overlay_view = overlay.create_view(&Default::default());
        let filter = Filter::new(
            &device,
            &sharp,
            &overlay,
            &target,
            width,
            height,
            scale,
            supports_hw_bilinear(&adapter),
        );
        let sharp_view = sharp.create_view(&Default::default());
        let target_view = target.create_view(&Default::default());
        let timestamps = timestamp_supported.then(|| Timestamps {
            queries: device.create_query_set(&QuerySetDescriptor {
                label: Some("whole frame GPU interval"),
                ty: QueryType::Timestamp,
                count: 2,
            }),
            resolve: device.create_buffer(&BufferDescriptor {
                label: Some("timestamp resolve"),
                size: 16,
                usage: BufferUsages::QUERY_RESOLVE | BufferUsages::COPY_SRC,
                mapped_at_creation: false,
            }),
            readback: device.create_buffer(&BufferDescriptor {
                label: Some("timestamp readback"),
                size: 16,
                usage: BufferUsages::COPY_DST | BufferUsages::MAP_READ,
                mapped_at_creation: false,
            }),
        });
        println!(
            "GPU timestamp brackets: {}",
            if timestamp_supported {
                "supported (includes queue gaps across Vello submission)"
            } else {
                "unsupported; CPU/wall only"
            }
        );
        Ok(Self {
            device,
            adapter_handle: adapter,
            queue,
            renderer,
            sharp,
            sharp_view,
            overlay,
            overlay_view,
            overlay_needs_clear: true,
            target,
            target_view,
            filter,
            tuning_effects: Default::default(),
            theme: None,
            tuning_colors: Default::default(),
            retained: crate::frame_reuse::RetainedFrameState::default(),
            frame_reuse_enabled: false,
            last_frame_reused: false,
            last_reuse_check_ms: 0.0,
            atlas: None,
            atlas_enabled: false,
            atlas_init_ms: 0.0,
            last_used_atlas: false,
            last_fallback_reason: None,
            last_atlas_prep_ms: 0.0,
            last_atlas_uploads: 0,
            painted: None,
            last_clip_count: 0,
            timestamps,
            hold_commands: false,
            held: None,
            width,
            height,
            scale,
            error,
            adapter: adapter_name,
            capabilities,
        })
    }
    /// Shared worker-side resize path, also exercised by offscreen readback proof.
    pub fn resize(&mut self, width: u32, height: u32, scale: f32) -> Result<(), Error> {
        if width == 0
            || height == 0
            || width > 8192
            || height > 8192
            || !scale.is_finite()
            || !(0.5..=4.0).contains(&scale)
        {
            return Err("Invalid resize extent/scale".into());
        }
        self.device.poll(PollType::wait_indefinitely())?;
        self.width = width;
        self.height = height;
        self.scale = scale;
        self.sharp = texture(&self.device, width, height, "resized-sharp");
        self.target = texture(&self.device, width, height, "resized-composite");
        self.sharp_view = self.sharp.create_view(&Default::default());
        self.overlay = overlay_texture(&self.device, width, height);
        self.overlay_needs_clear = true;
        self.overlay_view = self.overlay.create_view(&Default::default());
        self.target_view = self.target.create_view(&Default::default());
        self.filter = Filter::new(
            &self.device,
            &self.sharp,
            &self.overlay,
            &self.target,
            width,
            height,
            scale,
            supports_hw_bilinear(&self.adapter_handle),
        );
        self.write_tuning_uniforms(Default::default(), Default::default());
        self.retained.invalidate_and_bump();
        self.last_frame_reused = false;
        self.check_error()
    }

    fn write_tuning_uniforms(
        &self,
        previous: crate::dev_tuning::Effects,
        colors: crate::dev_tuning::Colors,
    ) {
        if previous.sigma_scale != self.tuning_effects.sigma_scale {
            let radius = gaussian_radius(1.5 * self.scale * self.tuning_effects.sigma_scale)
                .expect("validated tuning sigma");
            let padding = if self.tuning_effects.sigma_scale == LYRIC_BLUR_SIGMA_SCALE {
                0.0
            } else {
                (4.0 * (radius + 1) as f32 - 24.0 * self.scale).max(0.0)
            };
            self.queue
                .write_buffer(&self.filter.blur, 4, &padding.to_le_bytes());
            for (buffer, values) in self
                .filter
                .gaussian
                .iter()
                .zip(sigma_uniforms(self.scale, self.tuning_effects.sigma_scale))
            {
                self.queue
                    .write_buffer(buffer, 0, &gaussian_uniform(values));
            }
        }
        if colors != self.tuning_colors || self.theme.is_some() {
            self.write_colors();
        }
    }

    fn write_colors(&self) {
        let values = if let Some([r, g, b, _]) = self
            .theme
            .filter(|_| self.tuning_colors == Default::default())
        {
            let [r, g, b] = [r, g, b].map(|v| f32::from(v) / 255.0);
            [r, g, b, 1.0, r, g, b, 1.0]
        } else {
            let [r, g, b] = self.tuning_colors.foreground;
            let [gr, gg, gb] = self.tuning_colors.glow;
            let active = f32::from(self.tuning_colors != crate::dev_tuning::Colors::default());
            [r, g, b, active, gr, gg, gb, 0.0]
        };
        let bytes: [u8; 32] = std::array::from_fn(|i| values[i / 4].to_le_bytes()[i % 4]);
        self.queue.write_buffer(&self.filter.tint, 0, &bytes);
    }

    fn set_tuning(
        &mut self,
        effects: crate::dev_tuning::Effects,
        colors: crate::dev_tuning::Colors,
    ) {
        let previous_effects = std::mem::replace(&mut self.tuning_effects, effects);
        let previous_colors = std::mem::replace(&mut self.tuning_colors, colors);
        if previous_effects != self.tuning_effects || previous_colors != self.tuning_colors {
            self.retained.invalidate_and_bump();
        }
        self.write_tuning_uniforms(previous_effects, previous_colors);
    }

    pub fn set_frame_reuse_enabled(&mut self, enabled: bool) {
        self.frame_reuse_enabled = enabled;
        if !enabled {
            self.retained.invalidate();
        }
    }

    pub fn invalidate_retained_frame(&mut self) {
        self.retained.invalidate_and_bump();
    }

    pub fn last_frame_reused(&self) -> bool {
        self.last_frame_reused
    }

    pub fn last_reuse_check_ms(&self) -> f64 {
        self.last_reuse_check_ms
    }

    pub fn render(
        &mut self,
        scene: &Scene,
        protection: (f32, f32),
        blur: bool,
    ) -> Result<FrameStats, Error> {
        self.render_frame(scene, protection, blur, true, false, false)
    }
    /// RGB channels carry sharp alpha and two glyph-emission bases; output remains
    /// ordinary transparent linear premultiplied RGBA. Reuses the same filter passes.
    pub fn render_appearance(
        &mut self,
        scene: &Scene,
        protection: (f32, f32),
        blur: bool,
        glow: bool,
    ) -> Result<FrameStats, Error> {
        self.render_frame(scene, protection, blur, true, true, glow)
    }
    fn render_frame(
        &mut self,
        scene: &Scene,
        protection: (f32, f32),
        blur: bool,
        profile: bool,
        appearance: bool,
        glow: bool,
    ) -> Result<FrameStats, Error> {
        self.render_frame_with_overlay(
            scene,
            None,
            protection,
            if blur { 1.0 } else { 0.0 },
            profile,
            appearance,
            glow,
        )
    }
    #[allow(
        clippy::too_many_arguments,
        reason = "Explicit render pass configuration"
    )]
    pub(crate) fn render_frame_with_overlay(
        &mut self,
        scene: &Scene,
        overlay: Option<&Scene>,
        protection: (f32, f32),
        blur: f32,
        profile: bool,
        appearance: bool,
        glow: bool,
    ) -> Result<FrameStats, Error> {
        self.render_frame_with_overlay_reusable(
            scene, overlay, protection, blur, profile, appearance, glow, true,
        )
    }
    /// Opt-in per-attempt reuse entry point for host verification and benchmarks.
    /// Standalone `render`/`render_appearance` keep `frame_reuse_enabled = false`.
    pub fn render_appearance_with_permit(
        &mut self,
        scene: &Scene,
        protection: (f32, f32),
        blur: bool,
        glow: bool,
        allow_reuse: bool,
    ) -> Result<FrameStats, Error> {
        self.render_frame_with_overlay_reusable(
            scene,
            None,
            protection,
            if blur { 1.0 } else { 0.0 },
            true,
            true,
            glow,
            allow_reuse,
        )
    }
    #[allow(
        clippy::too_many_arguments,
        reason = "Explicit render pass configuration"
    )]
    pub(crate) fn render_frame_with_overlay_reusable(
        &mut self,
        scene: &Scene,
        overlay: Option<&Scene>,
        protection: (f32, f32),
        blur: f32,
        profile: bool,
        appearance: bool,
        glow: bool,
        allow_reuse: bool,
    ) -> Result<FrameStats, Error> {
        self.render_frame_with_overlay_reusable_atlas(
            scene,
            None,
            overlay,
            protection,
            blur,
            profile,
            appearance,
            glow,
            allow_reuse,
        )
    }

    /// Unified production/verification entry point supporting frame reuse, opt-in/default
    /// glyph atlas dispatch, whole-scene Vello fallback, overlays, c2 + Gaussian, and
    /// backend-aware cache keys. Live `SurfaceRenderer` passes `profile = false` (no waits).
    #[allow(
        clippy::too_many_arguments,
        reason = "Explicit render pass configuration"
    )]
    pub fn render_frame_with_overlay_reusable_atlas(
        &mut self,
        scene: &Scene,
        atlas_frame: Option<&crate::glyph_atlas::AtlasFrame>,
        overlay: Option<&Scene>,
        protection: (f32, f32),
        blur: f32,
        profile: bool,
        appearance: bool,
        glow: bool,
        allow_reuse: bool,
    ) -> Result<FrameStats, Error> {
        use crate::glyph_atlas::FallbackReason;

        if let Err(err) = self.check_error() {
            self.retained.invalidate_and_bump();
            self.last_frame_reused = false;
            self.last_used_atlas = false;
            self.last_fallback_reason = None;
            return Err(err);
        }
        let overlay = overlay.filter(|scene| !scene.encoding().is_empty());
        let atlas_requested = self.atlas_enabled
            && appearance
            && atlas_frame.is_some_and(|af| af.fallback_reason.is_none());
        let reuse_start = Instant::now();
        let candidate_key = if self.frame_reuse_enabled && allow_reuse {
            crate::frame_reuse::compute_key(
                self.retained.resource_gen(),
                self.width,
                self.height,
                self.scale,
                protection,
                blur,
                appearance,
                glow,
                atlas_requested,
                self.tuning_effects,
                self.tuning_colors,
                scene,
                overlay,
            )
        } else {
            None
        };
        let overlay_ready = overlay.is_some() || !self.overlay_needs_clear;
        let can_skip = candidate_key
            .as_ref()
            .is_some_and(|key| self.retained.matches(key) && overlay_ready);
        let reuse_check_ms = reuse_start.elapsed().as_secs_f64() * 1000.0;
        self.last_reuse_check_ms = reuse_check_ms;
        if can_skip {
            self.last_frame_reused = true;
            self.last_used_atlas = false;
            self.last_fallback_reason = None;
            self.last_atlas_prep_ms = 0.0;
            self.last_atlas_uploads = 0;
            self.last_clip_count = 0;
            return Ok(FrameStats {
                cpu_encode_ms: reuse_check_ms,
                wait_readback_ms: 0.0,
                gpu_interval_ms: None,
            });
        }
        self.last_frame_reused = false;
        self.last_used_atlas = false;
        self.last_atlas_prep_ms = 0.0;
        self.last_atlas_uploads = 0;
        self.last_clip_count = atlas_frame.map_or(0, |af| af.clip_count);
        // Invalidate BEFORE any fallible draw/submit/readback so an early `?`
        // exit after a miss can never leave a stale key committed.
        self.retained.invalidate();

        let mut prepared_atlas = None;
        let mut fallback_reason = None;
        if self.atlas_enabled && appearance {
            if let Some(af) = atlas_frame {
                if let Some(reason) = af.fallback_reason {
                    fallback_reason = Some(reason);
                } else {
                    self.ensure_atlas_initialized();
                    let res = self
                        .atlas
                        .as_mut()
                        .expect("atlas initialized")
                        .prepare_instances(&self.queue, af);
                    match res {
                        Ok(vals) => {
                            self.last_atlas_uploads = vals.uploads;
                            self.last_atlas_prep_ms = vals.prep_ms;
                            prepared_atlas = Some(vals);
                        }
                        Err(reason) => {
                            fallback_reason = Some(reason);
                        }
                    }
                }
            } else {
                fallback_reason = Some(FallbackReason::UnsupportedContent);
            }
        } else if appearance {
            fallback_reason = Some(FallbackReason::Disabled);
        }
        let used_atlas = prepared_atlas.is_some();
        let mut dirty = None;
        let mut unchanged = false;
        let gen_bits = self.retained.resource_gen();
        let look = [
            protection.0.to_bits(),
            protection.1.to_bits(),
            blur.to_bits(),
            u32::from(glow),
            gen_bits as u32,
            (gen_bits >> 32) as u32,
        ];
        let before = self.painted.take();
        if overlay.is_none() && !self.overlay_needs_clear
            && let (Some((old_look, old)), Some(new)) = (&before, &prepared_atlas)
            && *old_look == look
            // The filter radius above belongs to the shipped sigma.
            && self.tuning_effects.sigma_scale == LYRIC_BLUR_SIGMA_SCALE
        {
            use crate::glyph_atlas::{Change, change};
            match change(old, new, self.width, self.height) {
                Change::Nothing => unchanged = true,
                Change::Area(area) => dirty = Some(area),
                Change::Everything => {}
            }
        }
        if unchanged {
            self.painted = before;
            return Ok(FrameStats {
                cpu_encode_ms: 0.0,
                wait_readback_ms: 0.0,
                gpu_interval_ms: None,
            });
        }
        self.last_used_atlas = used_atlas;
        self.last_fallback_reason = fallback_reason;
        let painted = prepared_atlas;
        let prepared_atlas = painted.as_ref();

        let start = Instant::now();
        let timestamps = self.timestamps.as_ref().filter(|_| profile);
        if let Some(ts) = timestamps {
            let mut encoder = self.device.create_command_encoder(&Default::default());
            encoder.write_timestamp(&ts.queries, 0);
            self.queue.submit([encoder.finish()]);
        }
        let mut encoder = self.device.create_command_encoder(&Default::default());
        if let Some(atlas_data) = prepared_atlas {
            self.atlas
                .as_mut()
                .expect("atlas initialized")
                .encode_instances(
                    &self.device,
                    &self.queue,
                    &mut encoder,
                    &self.sharp_view,
                    self.width,
                    self.height,
                    &atlas_data.instances,
                    &atlas_data.runs,
                    &atlas_data.groups,
                    dirty,
                );
        } else {
            self.renderer.render_to_texture(
                &self.device,
                &self.queue,
                scene,
                &self.sharp_view,
                &RenderParams {
                    base_color: Color::TRANSPARENT,
                    width: self.width,
                    height: self.height,
                    antialiasing_method: AaConfig::Area,
                },
            )?;
        }
        if let Some(overlay) = overlay {
            self.overlay_needs_clear = true;
            self.renderer.render_to_texture(
                &self.device,
                &self.queue,
                overlay,
                &self.overlay_view,
                &RenderParams {
                    base_color: Color::TRANSPARENT,
                    width: self.width,
                    height: self.height,
                    antialiasing_method: AaConfig::Area,
                },
            )?;
        }
        let blur = blur * self.tuning_effects.blur_strength;
        let band = [
            protection.0,
            protection.1,
            if blur > 0.0 { 1.0 } else { 0.0 }
                + if appearance { 2.0 } else { 0.0 }
                + if glow { 4.0 } else { 0.0 },
            self.scale,
        ];
        let blur_strength = blur.clamp(0.0, 1.0).to_le_bytes();
        self.filter.set_strength(&self.queue, blur_strength);
        if overlay.is_none() && self.overlay_needs_clear {
            // The composite always samples this texture. Clear it once on
            // allocation or after credits, on the same queue as the composite.
            encoder.begin_render_pass(&RenderPassDescriptor {
                label: Some("clear empty footer"),
                color_attachments: &[Some(surface_attachment(&self.overlay_view))],
                ..Default::default()
            });
            self.overlay_needs_clear = false;
        }
        self.filter.encode(
            &self.queue,
            &mut encoder,
            (self.width, self.height),
            required_blur_tiers(
                self.height,
                protection,
                self.scale,
                blur > 0.0,
                appearance && glow,
            ),
            band,
            dirty,
        );
        if let Some(ts) = timestamps {
            encoder.write_timestamp(&ts.queries, 1);
            encoder.resolve_query_set(&ts.queries, 0..2, &ts.resolve, 0);
            encoder.copy_buffer_to_buffer(&ts.resolve, 0, &ts.readback, 0, 16);
        }
        if self.hold_commands {
            self.held = Some(encoder.finish());
        } else {
            self.queue.submit([encoder.finish()]);
        }
        let cpu_encode_ms = start.elapsed().as_secs_f64() * 1000.0;
        let wait = Instant::now();
        if profile {
            self.device.poll(PollType::wait_indefinitely())?;
        }
        let gpu_interval_ms = if let Some(ts) = timestamps {
            let data = read_buffer(&self.device, &ts.readback)?;
            let a = u64::from_le_bytes(data[..8].try_into()?);
            let b = u64::from_le_bytes(data[8..16].try_into()?);
            b.checked_sub(a)
                .map(|ticks| ticks as f64 * self.queue.get_timestamp_period() as f64 / 1_000_000.0)
        } else {
            None
        };
        if let Err(err) = self.check_error() {
            self.retained.invalidate_and_bump();
            return Err(err);
        }
        if overlay.is_none() {
            self.painted = painted.map(|p| (look, p));
        }
        // Only commit if the backend actually used matches the key's `atlas_backend` bit.
        if allow_reuse && self.frame_reuse_enabled && used_atlas == atlas_requested {
            self.retained.commit(candidate_key);
        } else {
            self.retained.invalidate();
        }
        Ok(FrameStats {
            cpu_encode_ms: reuse_check_ms + cpu_encode_ms,
            wait_readback_ms: wait.elapsed().as_secs_f64() * 1000.0,
            gpu_interval_ms,
        })
    }

    /// Live surfaces enable the atlas at creation. Standalone GPU contexts
    /// start with Vello until the caller enables the atlas.
    pub fn set_atlas_enabled(&mut self, enabled: bool) {
        self.atlas_enabled = enabled;
        self.retained.invalidate();
    }

    /// Lazily initializes the glyph atlas pipeline/texture and returns cold setup time in ms.
    pub fn ensure_atlas_initialized(&mut self) -> f64 {
        if self.atlas.is_none() {
            let t0 = Instant::now();
            self.atlas = Some(crate::glyph_atlas::GlyphAtlas::new(
                &self.device,
                self.width,
                self.height,
            ));
            self.atlas_init_ms = t0.elapsed().as_secs_f64() * 1000.0;
        }
        self.atlas_init_ms
    }

    /// Renders an appearance frame via the glyph atlas into `sharp`, then runs the
    /// exact same downsample, original Gaussian blur, and c2 composite passes.
    /// Safely falls back to whole-scene Vello whenever disabled, unsupported, or on overflow.
    pub fn render_appearance_atlas(
        &mut self,
        scene: &Scene,
        atlas_frame: &crate::glyph_atlas::AtlasFrame,
        protection: (f32, f32),
        blur: bool,
        glow: bool,
    ) -> Result<crate::glyph_atlas::AtlasRenderStats, Error> {
        use crate::glyph_atlas::{AtlasRenderStats, FallbackReason};

        if !self.atlas_enabled {
            let frame = self.render_appearance(scene, protection, blur, glow)?;
            return Ok(AtlasRenderStats {
                frame,
                used_atlas: false,
                fallback_reason: Some(FallbackReason::Disabled),
                glyph_count: atlas_frame.glyph_count(),
                clip_count: atlas_frame.clip_count,
                overlap_pairs: 0,
                draw_count: 0,
                new_glyph_uploads: 0,
                atlas_prep_ms: 0.0,
            });
        }
        if let Some(reason) = atlas_frame.fallback_reason {
            let frame = self.render_appearance(scene, protection, blur, glow)?;
            return Ok(AtlasRenderStats {
                frame,
                used_atlas: false,
                fallback_reason: Some(reason),
                glyph_count: atlas_frame.glyph_count(),
                clip_count: atlas_frame.clip_count,
                overlap_pairs: 0,
                draw_count: 0,
                new_glyph_uploads: 0,
                atlas_prep_ms: 0.0,
            });
        }
        if let Err(err) = self.check_error() {
            self.retained.invalidate_and_bump();
            self.last_frame_reused = false;
            return Err(err);
        }
        self.ensure_atlas_initialized();
        self.last_frame_reused = false;
        self.retained.invalidate();

        // Prepare glyph atlas instances and uploads strictly BEFORE the encode timer
        // and outer GPU queue timestamp bracket so prep vs encode vs GPU stay separate.
        let atlas_data = {
            let atlas = self.atlas.as_mut().expect("atlas initialized");
            match atlas.prepare_instances(&self.queue, atlas_frame) {
                Ok(vals) => vals,
                Err(reason) => {
                    let frame = self.render_appearance(scene, protection, blur, glow)?;
                    return Ok(AtlasRenderStats {
                        frame,
                        used_atlas: false,
                        fallback_reason: Some(reason),
                        glyph_count: atlas_frame.glyph_count(),
                        clip_count: atlas_frame.clip_count,
                        overlap_pairs: 0,
                        draw_count: 0,
                        new_glyph_uploads: 0,
                        atlas_prep_ms: 0.0,
                    });
                }
            }
        };

        let start = Instant::now();
        let timestamps = self.timestamps.as_ref();
        // Match Vello's outer queue timestamp bracket by submitting timestamp 0 in its
        // own command encoder immediately before encoding the frame passes.
        if let Some(ts) = timestamps {
            let mut ts_enc = self.device.create_command_encoder(&Default::default());
            ts_enc.write_timestamp(&ts.queries, 0);
            self.queue.submit([ts_enc.finish()]);
        }
        let mut encoder = self.device.create_command_encoder(&Default::default());
        let draw_count = self
            .atlas
            .as_mut()
            .expect("atlas initialized")
            .encode_instances(
                &self.device,
                &self.queue,
                &mut encoder,
                &self.sharp_view,
                self.width,
                self.height,
                &atlas_data.instances,
                &atlas_data.runs,
                &atlas_data.groups,
                None,
            );
        self.painted = None;
        let blur_val = (if blur { 1.0 } else { 0.0 }) * self.tuning_effects.blur_strength;
        let band = [
            protection.0,
            protection.1,
            if blur_val > 0.0 { 1.0 } else { 0.0 } + 2.0 + if glow { 4.0 } else { 0.0 },
            self.scale,
        ];
        let blur_strength = blur_val.clamp(0.0, 1.0).to_le_bytes();
        self.filter.set_strength(&self.queue, blur_strength);
        if self.overlay_needs_clear {
            encoder.begin_render_pass(&RenderPassDescriptor {
                label: Some("clear empty footer"),
                color_attachments: &[Some(surface_attachment(&self.overlay_view))],
                ..Default::default()
            });
            self.overlay_needs_clear = false;
        }
        self.filter.encode(
            &self.queue,
            &mut encoder,
            (self.width, self.height),
            required_blur_tiers(self.height, protection, self.scale, blur_val > 0.0, glow),
            band,
            None,
        );
        if let Some(ts) = timestamps {
            encoder.write_timestamp(&ts.queries, 1);
            encoder.resolve_query_set(&ts.queries, 0..2, &ts.resolve, 0);
            encoder.copy_buffer_to_buffer(&ts.resolve, 0, &ts.readback, 0, 16);
        }
        self.queue.submit([encoder.finish()]);
        let cpu_encode_ms = start.elapsed().as_secs_f64() * 1000.0;
        let wait = Instant::now();
        self.device.poll(PollType::wait_indefinitely())?;
        let gpu_interval_ms = if let Some(ts) = timestamps {
            let data = read_buffer(&self.device, &ts.readback)?;
            let a = u64::from_le_bytes(data[..8].try_into()?);
            let b = u64::from_le_bytes(data[8..16].try_into()?);
            b.checked_sub(a)
                .map(|ticks| ticks as f64 * self.queue.get_timestamp_period() as f64 / 1_000_000.0)
        } else {
            None
        };
        if let Err(err) = self.check_error() {
            self.retained.invalidate_and_bump();
            return Err(err);
        }
        Ok(AtlasRenderStats {
            frame: FrameStats {
                cpu_encode_ms,
                wait_readback_ms: wait.elapsed().as_secs_f64() * 1000.0,
                gpu_interval_ms,
            },
            used_atlas: true,
            fallback_reason: None,
            glyph_count: atlas_frame.glyph_count(),
            clip_count: atlas_frame.clip_count,
            overlap_pairs: crate::glyph_atlas::count_screen_overlaps(&atlas_data.instances),
            draw_count,
            new_glyph_uploads: atlas_data.uploads,
            atlas_prep_ms: atlas_data.prep_ms,
        })
    }

    pub fn atlas_stats(&self) -> (usize, usize) {
        self.atlas
            .as_ref()
            .map_or((0, 0), |a| (a.cached_glyph_count(), a.total_uploads()))
    }
    pub fn last_used_atlas(&self) -> bool {
        self.last_used_atlas
    }
    pub fn last_fallback_reason(&self) -> Option<crate::glyph_atlas::FallbackReason> {
        self.last_fallback_reason
    }
    pub fn last_atlas_prep_ms(&self) -> f64 {
        self.last_atlas_prep_ms
    }
    pub fn last_atlas_uploads(&self) -> usize {
        self.last_atlas_uploads
    }
    pub fn last_clip_count(&self) -> usize {
        self.last_clip_count
    }
    fn check_error(&self) -> Result<(), Error> {
        if let Some(message) = self
            .error
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
        {
            return Err(message.clone().into());
        }
        Ok(())
    }
    /// Linear premultiplied RGBA8 pixels from the actual final compute texture.
    pub fn read_pixels(&self) -> Result<Vec<u8>, Error> {
        self.read_texture(&self.target)
    }
    /// Exercises the exact phone surface-copy shader into an offscreen unorm target.
    pub fn surface_pixels(&self) -> Result<Vec<u8>, Error> {
        let output = self.device.create_texture(&TextureDescriptor {
            label: Some("surface shader readback proof"),
            size: self.target.size(),
            mip_level_count: 1,
            sample_count: 1,
            dimension: TextureDimension::D2,
            format: TextureFormat::Rgba8Unorm,
            usage: TextureUsages::RENDER_ATTACHMENT | TextureUsages::COPY_SRC,
            view_formats: &[],
        });
        let blit = SurfaceBlit::new(&self.device, TextureFormat::Rgba8Unorm, &self.target_view);
        let mut encoder = self.device.create_command_encoder(&Default::default());
        blit.copy(&mut encoder, &output.create_view(&Default::default()));
        self.queue.submit([encoder.finish()]);
        self.read_texture(&output)
    }
    fn read_texture(&self, texture: &Texture) -> Result<Vec<u8>, Error> {
        let stride = (self.width * 4).div_ceil(256) * 256;
        let buffer = self.device.create_buffer(&BufferDescriptor {
            label: Some("PNG-readback"),
            size: stride as u64 * self.height as u64,
            usage: BufferUsages::COPY_DST | BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        let mut encoder = self.device.create_command_encoder(&Default::default());
        encoder.copy_texture_to_buffer(
            TexelCopyTextureInfo {
                texture,
                mip_level: 0,
                origin: Origin3d::ZERO,
                aspect: TextureAspect::All,
            },
            TexelCopyBufferInfo {
                buffer: &buffer,
                layout: TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(stride),
                    rows_per_image: None,
                },
            },
            Extent3d {
                width: self.width,
                height: self.height,
                depth_or_array_layers: 1,
            },
        );
        self.queue.submit([encoder.finish()]);
        let data = read_buffer(&self.device, &buffer)?;
        let pixels: Vec<u8> = data
            .chunks(stride as usize)
            .flat_map(|row| row[..self.width as usize * 4].iter().copied())
            .collect();
        Ok(pixels)
    }
    pub fn save(&self, path: &str) -> Result<(), Error> {
        // PNG expects straight sRGB. Internal readback remains linear premultiplied.
        let mut pixels = self.read_pixels()?;
        for p in pixels.as_chunks_mut::<4>().0 {
            let alpha = f32::from(p[3]) / 255.0;
            for c in &mut p[..3] {
                *c = (linear_to_srgb(if alpha > 0.0 {
                    f32::from(*c) / 255.0 / alpha
                } else {
                    0.0
                }) * 255.0)
                    .round() as u8;
            }
        }
        let mut encoder =
            png::Encoder::new(BufWriter::new(File::create(path)?), self.width, self.height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.write_header()?.write_image_data(&pixels)?;
        Ok(())
    }
}

fn linear_to_srgb(c: f32) -> f32 {
    if c <= 0.0031308 {
        12.92 * c
    } else {
        1.055 * c.powf(1.0 / 2.4) - 0.055
    }
}

fn transparent_alpha(
    backend: Backend,
    modes: &[CompositeAlphaMode],
) -> Result<CompositeAlphaMode, Error> {
    transparent_alpha_for_platform(backend, modes, cfg!(target_os = "android"))
}

fn transparent_alpha_for_platform(
    backend: Backend,
    modes: &[CompositeAlphaMode],
    android_texture: bool,
) -> Result<CompositeAlphaMode, Error> {
    if modes.contains(&CompositeAlphaMode::PreMultiplied) {
        Ok(CompositeAlphaMode::PreMultiplied)
    } else if backend == Backend::Metal && modes.contains(&CompositeAlphaMode::PostMultiplied) {
        // Only the exact locked Metal backend has the documented metadata bug.
        Ok(CompositeAlphaMode::PostMultiplied)
    } else if android_texture
        && backend == Backend::Vulkan
        && modes.contains(&CompositeAlphaMode::Inherit)
    {
        // Android WSI inherits native window composition. Our non-opaque
        // TextureView consumes premultiplied RGBA, matching the shared blit.
        Ok(CompositeAlphaMode::Inherit)
    } else {
        Err("Surface lacks supported premultiplied transparency".into())
    }
}

/// A retained platform surface. Caller keeps its platform layer alive through Drop.
/// On iOS all three configure paths use the patched HAL's main-thread layer
/// setters. Keep full configure calls on the worker: wgpu-core waits for GPU
/// completion before entering the HAL. Main must never wait for this worker.
pub struct SurfaceRenderer {
    surface: Surface<'static>,
    gpu: Gpu,
    config: SurfaceConfiguration,
    blitter: SurfaceBlit,
    blend: ContentBlend,
    next_frame_reuse_allowed: bool,
    pub timing: SurfaceTiming,
    flight: Flight,
    #[cfg(feature = "dev-frame-trace")]
    trace: Option<Trace>,
    #[cfg(feature = "dev-frame-trace")]
    trace_session: u64,
    #[cfg(feature = "dev-frame-trace")]
    trace_gpu: Option<[GpuSlot; GPU_SLOTS]>,
    _instance: Instance,
}
impl SurfaceRenderer {
    pub(crate) fn set_theme(&mut self, theme: Option<[u8; 4]>) -> bool {
        if self.gpu.theme == theme {
            return false;
        }
        self.gpu.theme = theme;
        self.gpu.write_colors();
        self.gpu.retained.invalidate_and_bump();
        true
    }

    pub fn capabilities(&self) -> u32 {
        self.gpu.capabilities
    }
    pub async fn new(
        instance: Instance,
        surface: Surface<'static>,
        width: u32,
        height: u32,
        scale: f32,
    ) -> Result<Self, Error> {
        let mut gpu = Gpu::create(&instance, Some(&surface), width, height, scale).await?;
        gpu.set_frame_reuse_enabled(true);
        gpu.set_atlas_enabled(true);
        gpu.hold_commands = true;
        let mut config = surface
            .get_default_config(&gpu.adapter_handle, width, height)
            .ok_or("No supported surface configuration")?;
        config.present_mode = PresentMode::Fifo;
        let caps = surface.get_capabilities(&gpu.adapter_handle);
        // Locked wgpu-hal 30.0.1 mislabels Metal's actual premultiplied
        // compositor as PostMultiplied. Upstream fix: gfx-rs/wgpu#9922.
        // Select the advertised transparent mode without unsafe HAL access;
        // write premultiplied output for Core Animation in either case.
        config.alpha_mode =
            transparent_alpha(gpu.adapter_handle.get_info().backend, &caps.alpha_modes)?;
        config.format = caps
            .formats
            .iter()
            .copied()
            .find(|f| {
                matches!(f, TextureFormat::Bgra8Unorm | TextureFormat::Rgba8Unorm)
                    && caps.color_spaces(*f).contains(SurfaceColorSpaces::SRGB)
            })
            .ok_or("Surface lacks unorm sRGB-encoded transparent output format")?;
        config.color_space = SurfaceColorSpace::Srgb;
        // Three OS drawables, at most two submitted application frames.
        config.desired_maximum_frame_latency = 2;
        surface.configure(&gpu.device, &config);
        let blitter = SurfaceBlit::new(&gpu.device, config.format, &gpu.target_view);
        Ok(Self {
            surface,
            gpu,
            config,
            blitter,
            blend: ContentBlend::default(),
            next_frame_reuse_allowed: false,
            timing: SurfaceTiming::default(),
            flight: Flight::default(),
            #[cfg(feature = "dev-frame-trace")]
            trace: None,
            #[cfg(feature = "dev-frame-trace")]
            trace_session: 0,
            #[cfg(feature = "dev-frame-trace")]
            trace_gpu: None,
            _instance: instance,
        })
    }
    #[cfg(feature = "dev-frame-trace")]
    pub(crate) fn set_frame_trace(&mut self, capture: Option<Capture>) {
        self.trace_session += 1;
        self.trace = capture.map(|capture| Trace::new(capture, self.trace_session));
        if capture.is_some() && self.gpu.capabilities & 16 != 0 && self.trace_gpu.is_none() {
            self.trace_gpu = Some(GpuSlot::pool(&self.gpu.device));
        }
    }

    #[cfg(feature = "dev-frame-trace")]
    pub(crate) fn begin_frame_trace(&mut self, request: Request) {
        if let Some(trace) = &mut self.trace {
            trace.begin(request);
        }
    }

    #[cfg(feature = "dev-frame-trace")]
    pub(crate) fn finish_frame_trace(&mut self, status: i32) {
        if let Some(trace) = &mut self.trace {
            trace.finish(status);
        }
    }

    #[cfg(feature = "dev-frame-trace")]
    pub(crate) fn trace_snapshot(
        &mut self,
        cutoff_ms: f64,
        worker_ms: f64,
        segment: u64,
        export: bool,
    ) -> Result<Vec<u8>, Error> {
        let Some(trace) = &mut self.trace else {
            return Ok(Vec::new());
        };
        let unavailable = if self.gpu.capabilities & 4 == 0 {
            Some("Adapter does not support GPU timestamp queries.")
        } else if self.gpu.capabilities & 8 == 0 {
            Some("Adapter does not support encoder timestamp queries.")
        } else {
            None
        };
        let snapshot = trace.snapshot(cutoff_ms, segment, export, unavailable)?;
        if let Some(slots) = &mut self.trace_gpu
            && slots.iter().any(|slot| !slot.free())
        {
            // Harvest a final sample even if the display link parked. This does
            // not acquire a drawable, submit work, or wait for GPU completion.
            self.gpu.device.poll(PollType::Poll)?;
            trace.collect_gpu(slots, worker_ms, self.gpu.queue.get_timestamp_period());
        }
        Ok(snapshot)
    }

    pub fn resize(&mut self, width: u32, height: u32, scale: f32) -> Result<(), Error> {
        self.resize_with_transition(width, height, scale, false)
    }

    pub(crate) fn resize_with_transition(
        &mut self,
        width: u32,
        height: u32,
        scale: f32,
        carry_transition: bool,
    ) -> Result<(), Error> {
        self.blend.resize(
            &mut self.gpu,
            width,
            height,
            scale,
            carry_transition,
            self.flight.submitted,
        )?;
        self.blitter
            .set_input(&self.gpu.device, &self.gpu.target_view);
        self.config.width = width;
        self.config.height = height;
        self.surface.configure(&self.gpu.device, &self.config);
        Ok(())
    }
    /// Poll callbacks without waiting. A denied slot never queues a target or
    /// modifies animation state; the next display callback supplies fresh time.
    pub fn ready(&mut self) -> Result<bool, Error> {
        let start = Instant::now();
        self.gpu.device.poll(PollType::Poll)?;
        self.timing.poll_ms = start.elapsed().as_secs_f64() * 1000.0;
        #[cfg(feature = "dev-frame-trace")]
        if let Some(trace) = &mut self.trace
            && let Some(attempt) = &trace.attempt
            && let Some(slots) = &mut self.trace_gpu
        {
            trace.collect_gpu(
                slots,
                attempt.now_ms(),
                self.gpu.queue.get_timestamp_period(),
            );
        }
        self.gpu.check_error()?;
        Ok(self.flight.ready())
    }
    pub fn completed(&self) -> u64 {
        self.flight.completed()
    }
    pub fn outstanding(&self) -> u64 {
        self.flight.submitted - self.flight.completed()
    }
    /// Acquire before sampling animation. This may block in nextDrawable,
    /// but only the worker; the caller refreshes its clock after acquisition.
    pub fn acquire(&mut self) -> Result<Option<SurfaceTexture>, Error> {
        assert!(
            self.flight.ready(),
            "caller must reserve capacity before scene sampling"
        );
        let acquire_start = Instant::now();
        let acquired = self.surface.get_current_texture();
        self.timing.acquire_ms = acquire_start.elapsed().as_secs_f64() * 1000.0;
        #[cfg(feature = "dev-frame-trace")]
        if let Some(attempt) = self.trace.as_mut().and_then(|trace| trace.attempt.as_mut()) {
            attempt.acquire(self.timing.acquire_ms);
        }
        let frame = match acquired {
            CurrentSurfaceTexture::Success(frame) | CurrentSurfaceTexture::Suboptimal(frame) => {
                frame
            }
            CurrentSurfaceTexture::Timeout | CurrentSurfaceTexture::Occluded => {
                self.gpu.invalidate_retained_frame();
                return Ok(None);
            }
            CurrentSurfaceTexture::Outdated => {
                self.gpu.invalidate_retained_frame();
                self.surface.configure(&self.gpu.device, &self.config);
                return Ok(None);
            }
            other => {
                self.gpu.invalidate_retained_frame();
                return Err(format!(
                    "Surface unavailable: {other:?}; remount renderer to recreate device/surface"
                )
                .into());
            }
        };
        Ok(Some(frame))
    }
    pub fn render(
        &mut self,
        scene: &Scene,
        band: (f32, f32),
        frame: SurfaceTexture,
    ) -> Result<(FrameStats, f64), Error> {
        self.render_content(scene, band, frame, ContentFrame::default())
    }
    pub fn render_appearance(
        &mut self,
        scene: &Scene,
        band: (f32, f32),
        frame: SurfaceTexture,
        glow: bool,
    ) -> Result<(FrameStats, f64), Error> {
        self.render_surface(
            scene,
            None,
            None,
            band,
            frame,
            true,
            glow,
            1.0,
            ContentFrame::default(),
        )
    }
    pub(crate) fn render_content(
        &mut self,
        scene: &Scene,
        band: (f32, f32),
        frame: SurfaceTexture,
        content: ContentFrame,
    ) -> Result<(FrameStats, f64), Error> {
        self.render_surface(scene, None, None, band, frame, false, false, 1.0, content)
    }
    #[allow(
        clippy::too_many_arguments,
        reason = "Explicit render pass configuration"
    )]
    pub(crate) fn render_overlay_scaled_atlas(
        &mut self,
        scene: &Scene,
        atlas_frame: &crate::glyph_atlas::AtlasFrame,
        overlay: &Scene,
        band: (f32, f32),
        frame: SurfaceTexture,
        glow: bool,
        blur: f32,
        content: ContentFrame,
    ) -> Result<(FrameStats, f64), Error> {
        self.render_surface(
            scene,
            Some(atlas_frame),
            Some(overlay),
            band,
            frame,
            true,
            glow,
            blur,
            content,
        )
    }
    pub(crate) fn tuning_transition_ready(&self, already_presented: bool) -> Result<bool, String> {
        if !already_presented {
            return Ok(true);
        }
        if !blend_extent_fits(self.gpu.width, self.gpu.height) {
            return Err("Surface exceeds the lyric crossfade history budget".into());
        }
        Ok(self.blend.resized_outgoing.is_some()
            || (self.blend.last_composite.is_some()
                && (self.blend.history.is_some()
                    || self.completed() >= self.blend.history_retired_at)))
    }

    pub(crate) fn set_tuning(&mut self, tuning: crate::dev_tuning::DevRenderTuning) {
        self.gpu.set_tuning(tuning.effects, tuning.colors);
    }

    pub(crate) fn set_next_frame_reuse_allowed(&mut self, allowed: bool) {
        self.next_frame_reuse_allowed = allowed;
        if !allowed {
            self.gpu.retained.invalidate();
        }
    }

    pub(crate) fn blending_content(&self) -> bool {
        self.blend.fade.is_some()
    }
    #[allow(
        clippy::too_many_arguments,
        reason = "Explicit render pass configuration"
    )]
    fn render_surface(
        &mut self,
        scene: &Scene,
        atlas_frame: Option<&crate::glyph_atlas::AtlasFrame>,
        overlay: Option<&Scene>,
        band: (f32, f32),
        frame: SurfaceTexture,
        appearance: bool,
        glow: bool,
        blur: f32,
        content: ContentFrame,
    ) -> Result<(FrameStats, f64), Error> {
        // All shared texture accesses and Vello pool reuse are ordered on one
        // queue. wgpu retains submitted resources. No GPU wait in live render.
        #[cfg(feature = "dev-frame-trace")]
        let trace_slot = if let Some(trace) = &mut self.trace
            && let Some(slots) = &self.trace_gpu
            && let Some(attempt) = &mut trace.attempt
        {
            let overhead = Instant::now();
            if let Some(index) = slots.iter().position(GpuSlot::free) {
                let mut encoder = self.gpu.device.create_command_encoder(&Default::default());
                slots[index].start(&mut encoder);
                self.gpu.queue.submit([encoder.finish()]);
                attempt.marker_cpu(overhead);
                Some(index)
            } else {
                attempt.marker_cpu(overhead);
                trace.gpu_slot_full();
                None
            }
        } else {
            None
        };
        let fade = self
            .blend
            .prepare(&self.gpu, &self.blitter, self.flight.completed(), content);
        let permit = std::mem::replace(&mut self.next_frame_reuse_allowed, false);
        let allow_reuse = permit
            && fade.is_none()
            && self.blend.resized_outgoing.is_none()
            && !self.blending_content()
            && content.update == ContentUpdate::Keep;
        let stats = self.gpu.render_frame_with_overlay_reusable_atlas(
            scene,
            atlas_frame,
            overlay,
            band,
            blur,
            false,
            appearance,
            glow,
            allow_reuse,
        )?;
        let start = Instant::now();
        let mut encoder = self.gpu.device.create_command_encoder(&Default::default());
        let output = frame.texture.create_view(&Default::default());
        let (last, fade) = self.blend.encode(
            &self.blitter,
            &mut encoder,
            &output,
            fade,
            content.native_ms,
        );
        #[cfg(feature = "dev-frame-trace")]
        if let Some(index) = trace_slot
            && let Some(slots) = &self.trace_gpu
            && let Some(attempt) = self.trace.as_mut().and_then(|trace| trace.attempt.as_mut())
        {
            let overhead = Instant::now();
            slots[index].end(&mut encoder);
            attempt.marker_cpu(overhead);
        }
        let commands = encoder.finish();
        let submit_start = Instant::now();
        let frame_commands = self.gpu.held.take();
        self.gpu
            .queue
            .submit(frame_commands.into_iter().chain([commands]));
        self.timing.submit_ms = submit_start.elapsed().as_secs_f64() * 1000.0;
        let (id, completed) = self.flight.submit();
        self.gpu.queue.on_submitted_work_done(move || {
            completed.fetch_max(id, Ordering::Release);
        });
        let present_start = Instant::now();
        self.gpu.queue.present(frame);
        self.timing.present_call_ms = present_start.elapsed().as_secs_f64() * 1000.0;
        #[cfg(feature = "dev-frame-trace")]
        if let Some(attempt) = self.trace.as_mut().and_then(|trace| trace.attempt.as_mut()) {
            attempt.present(stats.cpu_encode_ms, present_start);
            if let Some(index) = trace_slot
                && let Some(slots) = &mut self.trace_gpu
            {
                let overhead = Instant::now();
                slots[index].map(attempt.key());
                attempt.marker_cpu(overhead);
            }
        }
        if let Err(err) = self.gpu.check_error() {
            self.gpu.invalidate_retained_frame();
            return Err(err);
        }
        self.blend.presented(last, fade);
        Ok((stats, start.elapsed().as_secs_f64() * 1000.0))
    }
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub(crate) enum ContentUpdate {
    #[default]
    Keep,
    Fade,
    Clear,
}

#[derive(Clone, Copy, Default)]
pub(crate) struct ContentFrame {
    pub update: ContentUpdate,
    pub native_ms: f64,
}

#[derive(Clone, Copy)]
enum CompositeImage {
    Current,
    History(usize),
}

#[derive(Default)]
struct ContentBlend {
    history: Option<BlendHistory>,
    last_composite: Option<CompositeImage>,
    fade: Option<CompositeFade>,
    history_retired_at: u64,
    resized_outgoing: Option<Texture>,
}

impl ContentBlend {
    fn resize(
        &mut self,
        gpu: &mut Gpu,
        width: u32,
        height: u32,
        scale: f32,
        carry: bool,
        submitted: u64,
    ) -> Result<(), Error> {
        let outgoing = self.resize_source(gpu, carry);
        gpu.resize(width, height, scale)?;
        self.resized(outgoing, submitted);
        Ok(())
    }

    fn resize_source(&self, gpu: &Gpu, carry: bool) -> Option<Texture> {
        if carry {
            return self
                .resized_outgoing
                .clone()
                .or_else(|| match self.last_composite? {
                    CompositeImage::Current => Some(gpu.target.clone()),
                    CompositeImage::History(index) => {
                        Some(self.history.as_ref()?.textures[index].clone())
                    }
                });
        }
        None
    }

    fn resized(&mut self, outgoing: Option<Texture>, submitted: u64) {
        self.last_composite = None;
        self.fade = None;
        if self.history.take().is_some() {
            self.history_retired_at = submitted;
        }
        self.resized_outgoing = outgoing;
    }

    fn prepare(
        &mut self,
        gpu: &Gpu,
        blitter: &SurfaceBlit,
        completed: u64,
        content: ContentFrame,
    ) -> Option<CompositeFade> {
        if let Some(outgoing) = self.resized_outgoing.take()
            && content.update == ContentUpdate::Fade
        {
            // Capture at the new extent after acquisition. Repeated resizes
            // retain the same last presented image and do not spend fade time.
            let history = BlendHistory::new(gpu, blitter);
            history.capture_resized(gpu, &outgoing);
            self.history = Some(history);
            return Some(CompositeFade {
                outgoing: 0,
                started_ms: content.native_ms,
            });
        }
        match content.update {
            ContentUpdate::Keep => self.fade,
            ContentUpdate::Clear => None,
            ContentUpdate::Fade => {
                let last = self.last_composite?;
                if self.history.is_none() {
                    if completed < self.history_retired_at
                        || !blend_extent_fits(gpu.width, gpu.height)
                    {
                        return None;
                    }
                    self.history = Some(BlendHistory::new(gpu, blitter));
                }
                let outgoing = match last {
                    CompositeImage::History(index) => index,
                    CompositeImage::Current => {
                        let history = self.history.as_ref().expect("allocated blend history");
                        history.capture_current(gpu);
                        0
                    }
                };
                Some(CompositeFade {
                    outgoing,
                    started_ms: content.native_ms,
                })
            }
        }
    }

    fn encode(
        &self,
        blitter: &SurfaceBlit,
        encoder: &mut CommandEncoder,
        output: &TextureView,
        fade: Option<CompositeFade>,
        native_ms: f64,
    ) -> (CompositeImage, Option<CompositeFade>) {
        if let Some(active) = fade {
            let amount = active.amount(native_ms);
            if amount < 1.0 {
                let history = self.history.as_ref().expect("active blend history");
                let index = history.encode(encoder, active.outgoing, amount);
                history.present(blitter, encoder, output, index);
                return (CompositeImage::History(index), fade);
            }
        }
        blitter.copy(encoder, output);
        (CompositeImage::Current, None)
    }

    fn presented(&mut self, image: CompositeImage, fade: Option<CompositeFade>) {
        self.last_composite = Some(image);
        self.fade = fade;
    }
}

const CONTENT_FADE_MS: f64 = 180.0;
const BLEND_HISTORY_BYTES: u64 = 40 * 1024 * 1024;

fn blend_extent_fits(width: u32, height: u32) -> bool {
    u64::from(width) * u64::from(height) <= BLEND_HISTORY_BYTES / (2 * 4)
}

#[derive(Clone, Copy)]
struct CompositeFade {
    outgoing: usize,
    started_ms: f64,
}

impl CompositeFade {
    fn amount(self, native_ms: f64) -> f32 {
        let t = ((native_ms - self.started_ms) / CONTENT_FADE_MS).clamp(0.0, 1.0);
        (t * t * (3.0 - 2.0 * t)) as f32
    }
}

struct BlendHistory {
    textures: [Texture; 2],
    views: [TextureView; 2],
    blit: [BindGroup; 2],
    groups: [BindGroup; 2],
    pipeline: RenderPipeline,
    scaled_present: Option<RenderPipeline>,
}

impl BlendHistory {
    fn new(gpu: &Gpu, blitter: &SurfaceBlit) -> Self {
        let size = gpu.target.size();
        let size = bounded_history_extent(size);
        Self::with_extent(gpu, blitter, size)
    }

    fn with_extent(gpu: &Gpu, blitter: &SurfaceBlit, size: Extent3d) -> Self {
        let device = &gpu.device;
        let textures = std::array::from_fn(|_| {
            device.create_texture(&TextureDescriptor {
                label: Some("lyric content blend history"),
                size,
                mip_level_count: 1,
                sample_count: 1,
                dimension: TextureDimension::D2,
                format: TextureFormat::Rgba8Unorm,
                usage: TextureUsages::TEXTURE_BINDING
                    | TextureUsages::RENDER_ATTACHMENT
                    | TextureUsages::COPY_DST,
                view_formats: &[],
            })
        });
        let views = textures
            .each_ref()
            .map(|texture| texture.create_view(&Default::default()));
        let same_extent_pipeline = || {
            surface_pipeline(
                device,
                TextureFormat::Rgba8Unorm,
                "lyric content blend",
                "vs_blend",
                "fs_blend",
            )
        };
        let pipeline = if size == gpu.target.size() {
            same_extent_pipeline()
        } else {
            scaled_surface_pipeline(device, TextureFormat::Rgba8Unorm, "fs_scaled_blend")
        };
        let layout = pipeline.get_bind_group_layout(0);
        let groups = std::array::from_fn(|outgoing| {
            device.create_bind_group(&BindGroupDescriptor {
                label: Some("lyric content blend inputs"),
                layout: &layout,
                entries: &[
                    view_entry(0, &gpu.target_view),
                    view_entry(1, &views[outgoing]),
                ],
            })
        });
        let scaled_present = (size != gpu.target.size())
            .then(|| scaled_surface_pipeline(device, blitter.format, "fs_scaled_present"));
        let scaled_layout = scaled_present
            .as_ref()
            .map(|pipeline| pipeline.get_bind_group_layout(0));
        let layout = &blitter.layout;
        let layout = scaled_layout.as_ref().unwrap_or(layout);
        let blit = views
            .each_ref()
            .map(|view| SurfaceBlit::input_group(device, layout, view));
        Self {
            textures,
            views,
            blit,
            groups,
            pipeline,
            scaled_present,
        }
    }

    fn capture_current(&self, gpu: &Gpu) {
        if self.textures[0].size() != gpu.target.size() {
            self.capture_resized(gpu, &gpu.target);
            return;
        }
        let mut encoder = gpu.device.create_command_encoder(&Default::default());
        encoder.copy_texture_to_texture(
            gpu.target.as_image_copy(),
            self.textures[0].as_image_copy(),
            gpu.target.size(),
        );
        gpu.queue.submit([encoder.finish()]);
    }

    fn capture_resized(&self, gpu: &Gpu, texture: &Texture) {
        let pipeline =
            scaled_surface_pipeline(&gpu.device, TextureFormat::Rgba8Unorm, "fs_resample");
        let input = texture.create_view(&Default::default());
        let group =
            SurfaceBlit::input_group(&gpu.device, &pipeline.get_bind_group_layout(0), &input);
        let mut encoder = gpu.device.create_command_encoder(&Default::default());
        draw_surface_copy(&mut encoder, &self.views[0], &pipeline, &group);
        gpu.queue.submit([encoder.finish()]);
    }

    fn present(
        &self,
        blitter: &SurfaceBlit,
        encoder: &mut CommandEncoder,
        output: &TextureView,
        index: usize,
    ) {
        if let Some(pipeline) = &self.scaled_present {
            draw_surface_copy(encoder, output, pipeline, &self.blit[index]);
            return;
        }
        blitter.copy_from(encoder, output, &self.blit[index]);
    }

    fn encode(&self, encoder: &mut CommandEncoder, outgoing: usize, amount: f32) -> usize {
        let output = 1 - outgoing;
        let mut pass = encoder.begin_render_pass(&RenderPassDescriptor {
            label: Some("lyric content blend"),
            color_attachments: &[Some(surface_attachment(&self.views[output]))],
            ..Default::default()
        });
        pass.set_pipeline(&self.pipeline);
        pass.set_bind_group(0, &self.groups[outgoing], &[]);
        // Pass the weight through the instance index without a per-frame
        // uniform upload or staging allocation. Precision exceeds RGBA8.
        let step = (amount * f32::from(u16::MAX)).round() as u32;
        pass.draw(0..3, step..step + 1);
        output
    }
}
impl Drop for SurfaceRenderer {
    fn drop(&mut self) {
        let _ = self.gpu.device.poll(PollType::wait_indefinitely());
    }
}

/// Blit completion is GPU work completion, never drawable presentation/scanout.
#[derive(Default)]
struct Flight {
    submitted: u64,
    completed: Arc<AtomicU64>,
}
impl Flight {
    fn completed(&self) -> u64 {
        self.completed.load(Ordering::Acquire)
    }
    fn ready(&self) -> bool {
        self.submitted - self.completed() < 2
    }
    fn submit(&mut self) -> (u64, Arc<AtomicU64>) {
        assert!(self.ready());
        self.submitted += 1;
        (self.submitted, self.completed.clone())
    }
}
#[derive(Default)]
pub struct SurfaceTiming {
    pub acquire_ms: f64,
    pub submit_ms: f64,
    pub poll_ms: f64,
    pub present_call_ms: f64,
}
struct SurfaceBlit {
    format: TextureFormat,
    pipeline: RenderPipeline,
    layout: BindGroupLayout,
    group: BindGroup,
}
fn surface_pipeline(
    device: &Device,
    format: TextureFormat,
    label: &str,
    vertex: &str,
    fragment: &str,
) -> RenderPipeline {
    surface_pipeline_source(
        device,
        format,
        label,
        vertex,
        fragment,
        include_str!("surface.wgsl"),
    )
}

fn surface_pipeline_source(
    device: &Device,
    format: TextureFormat,
    label: &str,
    vertex: &str,
    fragment: &str,
    source: &str,
) -> RenderPipeline {
    let shader = device.create_shader_module(ShaderModuleDescriptor {
        label: Some("lyric surface compositing"),
        source: ShaderSource::Wgsl(source.into()),
    });
    device.create_render_pipeline(&RenderPipelineDescriptor {
        label: Some(label),
        layout: None,
        vertex: VertexState {
            module: &shader,
            entry_point: Some(vertex),
            compilation_options: Default::default(),
            buffers: &[],
        },
        primitive: Default::default(),
        depth_stencil: None,
        multisample: Default::default(),
        fragment: Some(FragmentState {
            module: &shader,
            entry_point: Some(fragment),
            compilation_options: Default::default(),
            targets: &[Some(ColorTargetState {
                format,
                blend: None,
                write_mask: ColorWrites::ALL,
            })],
        }),
        multiview_mask: None,
        cache: None,
    })
}
fn bounded_history_extent(mut size: Extent3d) -> Extent3d {
    // An accepted fade survives even if rotation grows past the budget.
    // In that case render its temporary history at bounded resolution.
    while !blend_extent_fits(size.width, size.height) {
        size.width = size.width.div_ceil(2);
        size.height = size.height.div_ceil(2);
    }
    size
}

fn scaled_surface_pipeline(
    device: &Device,
    format: TextureFormat,
    fragment: &str,
) -> RenderPipeline {
    // Resample linear premultiplied pixels. Only the last surface pass applies sRGB.
    let source = concat!(
        include_str!("surface.wgsl"),
        r#"
struct ScaledVertex {
    @builtin(position) position: vec4<f32>,
    @location(0) uv: vec2<f32>,
    @location(1) @interpolate(flat) amount: f32,
}
@vertex fn vs_scaled(@builtin(vertex_index) i: u32, @builtin(instance_index) step: u32) -> ScaledVertex {
    let p = fullscreen_position(i);
    return ScaledVertex(p, p.xy * vec2<f32>(0.5, -0.5) + 0.5, f32(step) / 65535.0);
}
fn resize_sample(image: texture_2d<f32>, uv: vec2<f32>) -> vec4<f32> {
    let size = vec2<i32>(textureDimensions(image));
    let p = uv * vec2<f32>(size) - 0.5;
    let lo = vec2<i32>(floor(p));
    let f = fract(p);
    let top = clamp(lo, vec2<i32>(0), size - 1);
    let bottom = clamp(lo + 1, vec2<i32>(0), size - 1);
    return mix(
        mix(textureLoad(image, top, 0), textureLoad(image, vec2<i32>(bottom.x, top.y), 0), f.x),
        mix(textureLoad(image, vec2<i32>(top.x, bottom.y), 0), textureLoad(image, bottom, 0), f.x),
        f.y,
    );
}
@fragment fn fs_resample(p: ScaledVertex) -> @location(0) vec4<f32> {
    return resize_sample(input, p.uv);
}
@fragment fn fs_scaled_blend(p: ScaledVertex) -> @location(0) vec4<f32> {
    return mix(resize_sample(outgoing, p.uv), resize_sample(input, p.uv), p.amount);
}
@fragment fn fs_scaled_present(p: ScaledVertex) -> @location(0) vec4<f32> {
    let c = resize_sample(input, p.uv);
    if c.a <= 0.0 { return vec4<f32>(0.0); }
    return vec4<f32>(srgb(c.rgb / c.a) * c.a, c.a);
}
"#
    );
    surface_pipeline_source(
        device,
        format,
        "resized lyric history",
        "vs_scaled",
        fragment,
        source,
    )
}

fn surface_attachment(view: &TextureView) -> RenderPassColorAttachment<'_> {
    RenderPassColorAttachment {
        view,
        resolve_target: None,
        depth_slice: None,
        ops: Operations {
            load: LoadOp::Clear(wgpu::Color::TRANSPARENT),
            store: StoreOp::Store,
        },
    }
}
impl SurfaceBlit {
    fn new(device: &Device, format: TextureFormat, input: &TextureView) -> Self {
        let pipeline = surface_pipeline(
            device,
            format,
            "transparent surface copy",
            "vs_main",
            "fs_main",
        );
        let layout = pipeline.get_bind_group_layout(0);
        let group = Self::input_group(device, &layout, input);
        Self {
            format,
            pipeline,
            layout,
            group,
        }
    }
    fn input_group(device: &Device, layout: &BindGroupLayout, input: &TextureView) -> BindGroup {
        device.create_bind_group(&BindGroupDescriptor {
            label: Some("surface copy"),
            layout,
            entries: &[view_entry(0, input)],
        })
    }
    fn set_input(&mut self, device: &Device, input: &TextureView) {
        self.group = Self::input_group(device, &self.layout, input);
    }
    fn copy(&self, encoder: &mut CommandEncoder, output: &TextureView) {
        self.copy_from(encoder, output, &self.group);
    }
    fn copy_from(&self, encoder: &mut CommandEncoder, output: &TextureView, input: &BindGroup) {
        draw_surface_copy(encoder, output, &self.pipeline, input);
    }
}

fn draw_surface_copy(
    encoder: &mut CommandEncoder,
    output: &TextureView,
    pipeline: &RenderPipeline,
    input: &BindGroup,
) {
    let mut pass = encoder.begin_render_pass(&RenderPassDescriptor {
        label: Some("lyric image copy"),
        color_attachments: &[Some(surface_attachment(output))],
        ..Default::default()
    });
    pass.set_pipeline(pipeline);
    pass.set_bind_group(0, input, &[]);
    pass.draw(0..3, 0..1);
}
// A host drawable for exercising the same resize, blend and present state
// with real pixel readback when there is no platform window to acquire from.
#[cfg(test)]
pub(crate) struct OffscreenContent {
    gpu: Gpu,
    blend: ContentBlend,
    blitter: SurfaceBlit,
}

#[cfg(test)]
impl OffscreenContent {
    pub(crate) fn new(width: u32, height: u32) -> Self {
        let gpu = pollster::block_on(Gpu::new(width, height)).unwrap();
        let blitter = SurfaceBlit::new(&gpu.device, TextureFormat::Rgba8Unorm, &gpu.target_view);
        Self {
            gpu,
            blend: ContentBlend::default(),
            blitter,
        }
    }
    pub(crate) fn resize(
        &mut self,
        width: u32,
        height: u32,
        scale: f32,
        carry: bool,
    ) -> Result<(), Error> {
        self.blend
            .resize(&mut self.gpu, width, height, scale, carry, 0)?;
        self.blitter
            .set_input(&self.gpu.device, &self.gpu.target_view);
        Ok(())
    }
    pub(crate) fn present(&mut self, content: ContentFrame, color: Color) -> ([u8; 4], bool) {
        let fade = self.blend.prepare(&self.gpu, &self.blitter, 0, content);
        let mut scene = Scene::new();
        scene.fill(
            vello::peniko::Fill::NonZero,
            vello::kurbo::Affine::IDENTITY,
            color,
            None,
            &vello::kurbo::Rect::new(
                0.0,
                0.0,
                f64::from(self.gpu.width),
                f64::from(self.gpu.height),
            ),
        );
        self.gpu
            .render(&scene, (0.0, self.gpu.height as f32), false)
            .unwrap();
        let output = self.gpu.device.create_texture(&TextureDescriptor {
            label: Some("offscreen content transition proof"),
            size: self.gpu.target.size(),
            mip_level_count: 1,
            sample_count: 1,
            dimension: TextureDimension::D2,
            format: TextureFormat::Rgba8Unorm,
            usage: TextureUsages::RENDER_ATTACHMENT | TextureUsages::COPY_SRC,
            view_formats: &[],
        });
        let mut encoder = self.gpu.device.create_command_encoder(&Default::default());
        let (image, fade) = self.blend.encode(
            &self.blitter,
            &mut encoder,
            &output.create_view(&Default::default()),
            fade,
            content.native_ms,
        );
        self.gpu.queue.submit([encoder.finish()]);
        self.blend.presented(image, fade);
        let pixels = self.gpu.read_texture(&output).unwrap();
        let center = 4 * ((self.gpu.height / 2 * self.gpu.width + self.gpu.width / 2) as usize);
        (
            pixels[center..center + 4].try_into().unwrap(),
            fade.is_some(),
        )
    }
}

#[cfg(test)]
mod ownership_tests {
    use super::*;

    #[test]
    #[ignore = "requires an offscreen GPU"]
    fn reduced_resolution_history_preserves_premultiplied_fade() {
        let mut surface = OffscreenContent::new(64, 64);
        let red = Color::from_rgba8(255, 0, 0, 128);
        let green = Color::from_rgba8(0, 255, 0, 128);
        let (before, _) = surface.present(ContentFrame::default(), red);
        surface.blend.history = Some(BlendHistory::with_extent(
            &surface.gpu,
            &surface.blitter,
            Extent3d {
                width: 32,
                height: 32,
                depth_or_array_layers: 1,
            },
        ));
        let (outgoing, active) = surface.present(
            ContentFrame {
                update: ContentUpdate::Fade,
                native_ms: 10.0,
            },
            green,
        );
        assert!(active);
        assert_eq!(outgoing, before);
        let (mixed, active) = surface.present(
            ContentFrame {
                update: ContentUpdate::Keep,
                native_ms: 100.0,
            },
            green,
        );
        assert!(active);
        assert_eq!(mixed[3], 128);
        assert!(mixed[0].abs_diff(94) <= 2 && mixed[1].abs_diff(94) <= 2);
        let (incoming, active) = surface.present(
            ContentFrame {
                update: ContentUpdate::Keep,
                native_ms: 190.0,
            },
            green,
        );
        assert!(!active);
        assert_eq!(incoming, [0, 128, 0, 128]);
    }

    #[test]
    fn content_blend_clock_and_retained_texture_budget_are_bounded() {
        let fade = CompositeFade {
            outgoing: 0,
            started_ms: 1000.0,
        };
        assert_eq!(fade.amount(995.0), 0.0);
        assert_eq!(fade.amount(1000.0), 0.0);
        assert_eq!(fade.amount(1090.0), 0.5);
        assert_eq!(fade.amount(1180.0), 1.0);
        assert!(blend_extent_fits(1440, 3200));
        assert!(blend_extent_fits(2048, 2560));
        assert!(!blend_extent_fits(2048, 2561));
        assert!(!blend_extent_fits(8192, 8192));
    }

    #[test]
    #[ignore = "requires a working Vulkan adapter; run explicitly for host pixel proof"]
    fn interrupted_content_blend_keeps_the_last_premultiplied_frame() {
        use vello::{
            kurbo::{Affine, Rect},
            peniko::Fill,
        };

        // The real composite fades both edges over 30 px. Sample the interior.
        let mut gpu = pollster::block_on(Gpu::new(64, 64)).unwrap();
        let pixel_offset = 4 * (32 * 64 + 32);
        let blit = SurfaceBlit::new(&gpu.device, TextureFormat::Rgba8Unorm, &gpu.target_view);
        let history = BlendHistory::new(&gpu, &blit);
        let output = gpu.device.create_texture(&TextureDescriptor {
            label: Some("content blend proof"),
            size: gpu.target.size(),
            mip_level_count: 1,
            sample_count: 1,
            dimension: TextureDimension::D2,
            format: TextureFormat::Rgba8Unorm,
            usage: TextureUsages::RENDER_ATTACHMENT | TextureUsages::COPY_SRC,
            view_formats: &[],
        });
        let output_view = output.create_view(&Default::default());
        let paint = |gpu: &mut Gpu, color| {
            let mut scene = Scene::new();
            scene.fill(
                Fill::NonZero,
                Affine::IDENTITY,
                color,
                None,
                &Rect::new(0.0, 0.0, 64.0, 64.0),
            );
            gpu.render_frame(&scene, (0.0, 64.0), false, false, false, false)
                .unwrap();
        };
        paint(&mut gpu, Color::from_rgba8(255, 0, 0, 128));
        let red = gpu.read_pixels().unwrap();
        assert_eq!(&red[pixel_offset..][..4], &[128, 0, 0, 128]);
        let mut capture = gpu.device.create_command_encoder(&Default::default());
        capture.copy_texture_to_texture(
            gpu.target.as_image_copy(),
            history.textures[0].as_image_copy(),
            gpu.target.size(),
        );
        gpu.queue.submit([capture.finish()]);

        let blend = |gpu: &Gpu, outgoing, amount| {
            let mut encoder = gpu.device.create_command_encoder(&Default::default());
            let written = history.encode(&mut encoder, outgoing, amount);
            blit.copy_from(&mut encoder, &output_view, &history.blit[written]);
            gpu.queue.submit([encoder.finish()]);
            (written, gpu.read_texture(&output).unwrap())
        };
        paint(&mut gpu, Color::from_rgba8(0, 255, 0, 128));
        let green = gpu.read_pixels().unwrap();
        assert_eq!(&green[pixel_offset..][..4], &[0, 128, 0, 128]);
        let (last, middle) = blend(&gpu, 0, 0.5);
        let pixel = &middle[pixel_offset..][..4];
        for index in [0, 1] {
            assert!(pixel[index].abs_diff(94) <= 2, "{pixel:?}");
        }
        assert_eq!(pixel[2], 0);
        assert!(pixel[3].abs_diff(128) <= 1);

        paint(&mut gpu, Color::from_rgba8(0, 0, 255, 192));
        let (restarted, first_after_interrupt) = blend(&gpu, last, 0.0);
        assert_ne!(restarted, last);
        assert_eq!(first_after_interrupt, middle);
    }

    #[test]
    #[ignore = "requires a working Vulkan adapter; run explicitly for host tuning pixel proof"]
    fn themed_reveal_softens_quiet_glyphs_and_restores_default() {
        use vello::{
            kurbo::{Affine, Rect},
            peniko::Fill,
        };
        let mut gpu = pollster::block_on(Gpu::new(64, 64)).unwrap();
        let mut lyrics = Scene::new();
        for (x, alpha) in [(4.0, 0.85), (36.0, 0.50)] {
            lyrics.fill(
                Fill::NonZero,
                Affine::IDENTITY,
                crate::timed_scene::encoded(alpha, 0.0, 0.0, 1.0),
                None,
                &Rect::new(x, 12.0, x + 24.0, 52.0),
            );
        }
        let render = |gpu: &mut Gpu| {
            gpu.render_frame_with_overlay(&lyrics, None, (0.0, 64.0), 0.0, false, true, false)
                .unwrap();
            gpu.read_pixels().unwrap()
        };
        let defaults = render(&mut gpu);
        gpu.theme = Some([124, 245, 216, 60]);
        gpu.write_colors();
        let pixels = render(&mut gpu);
        let sung = 4 * (32 * 64 + 16);
        let unsung = sung + 4 * 32;
        assert!(pixels[sung] < pixels[sung + 2] && pixels[sung + 2] < pixels[sung + 1]);
        assert_eq!(pixels[sung + 3], defaults[sung + 3]);
        assert!(pixels[unsung] < pixels[unsung + 2] && pixels[unsung + 2] < pixels[unsung + 1]);
        assert_eq!(pixels[unsung + 3], defaults[unsung + 3]);
        let saturation = |i: usize| f32::from(pixels[i + 1] - pixels[i]) / f32::from(pixels[i + 3]);
        assert!(saturation(unsung) < saturation(sung));
        gpu.theme = None;
        gpu.write_colors();
        assert_eq!(render(&mut gpu), defaults);
    }

    #[test]
    #[ignore = "requires a working Vulkan adapter"]
    fn tuning_reconstructs_independent_premultiplied_tints_and_preserves_footer() {
        use crate::dev_tuning::{Colors, Effects};
        use vello::{
            kurbo::{Affine, Rect},
            peniko::Fill,
        };
        let mut gpu = pollster::block_on(Gpu::new(64, 64)).unwrap();
        let mut lyrics = Scene::new();
        lyrics.fill(
            Fill::NonZero,
            Affine::IDENTITY,
            crate::timed_scene::encoded(0.5, 0.5, 6.0, 1.0),
            None,
            &Rect::new(8.0, 16.0, 32.0, 48.0),
        );
        let mut footer = Scene::new();
        footer.fill(
            Fill::NonZero,
            Affine::IDENTITY,
            Color::from_rgba8(0, 255, 0, 128),
            None,
            &Rect::new(44.0, 16.0, 63.0, 48.0),
        );
        let render = |gpu: &mut Gpu| {
            gpu.render_frame_with_overlay(
                &lyrics,
                Some(&footer),
                (0.0, 64.0),
                0.0,
                false,
                true,
                true,
            )
            .unwrap();
            gpu.read_pixels().unwrap()
        };
        let pixel = |pixels: &[u8], width: usize, x: usize| {
            let i = 4 * (32 * width + x);
            <[u8; 4]>::try_from(&pixels[i..i + 4]).unwrap()
        };
        let defaults = render(&mut gpu);
        let default_lyric = pixel(&defaults, 64, 20);
        assert_eq!([default_lyric[3]; 4], default_lyric);
        assert_eq!(pixel(&defaults, 64, 56), [0, 128, 0, 128]);
        let colors = Colors {
            foreground: [0.5, 0.0, 0.0],
            glow: [0.0, 0.0, 1.0],
        };
        gpu.set_tuning(Effects::default(), colors);
        let tinted = render(&mut gpu);
        let lyric = pixel(&tinted, 64, 20);
        assert!(lyric[0].abs_diff(27) <= 2, "{lyric:?}");
        assert_eq!(lyric[1], 0);
        assert!(lyric[2] > 40, "{lyric:?}");
        assert_eq!(lyric[3], default_lyric[3]);
        assert_eq!(pixel(&tinted, 64, 56), [0, 128, 0, 128]);

        let effects = Effects {
            sigma_scale: 1.4,
            ..Default::default()
        };
        gpu.set_tuning(effects, colors);
        let wider = render(&mut gpu);
        assert!(pixel(&wider, 64, 38)[2] > pixel(&tinted, 64, 38)[2]);
        gpu.resize(68, 64, 1.0).unwrap();
        let resized = render(&mut gpu);
        assert_eq!(pixel(&resized, 68, 38), pixel(&wider, 64, 38));
        assert_eq!(pixel(&resized, 68, 56), [0, 128, 0, 128]);
        gpu.resize(64, 64, 1.0).unwrap();
        gpu.set_tuning(Effects::default(), Colors::default());
        assert_eq!(render(&mut gpu), defaults);
    }

    #[test]
    #[ignore = "requires a working Vulkan adapter; run explicitly for host pixel proof"]
    fn credits_pixels_bypass_glow_and_blur_and_static_empty_replaces_prior_frame() {
        let mut fonts = crate::typography::Fonts::default();
        fonts
            .register(
                &std::fs::read(concat!(
                    env!("CARGO_MANIFEST_DIR"),
                    "/../../ExpoLyrics/assets/fonts/InterDisplay-Regular.otf"
                ))
                .unwrap(),
                &std::fs::read(concat!(
                    env!("CARGO_MANIFEST_DIR"),
                    "/../../ExpoLyrics/assets/fonts/InterDisplay-Bold.otf"
                ))
                .unwrap(),
            )
            .unwrap();
        let settings = crate::typography::Settings {
            style: crate::typography::Style::Spicy,
            font_scale: 1.0,
            translation: Default::default(),
            landscape: false,
        };
        let footer = crate::credits::build(
            &crate::live::Credits {
                songwriters: vec!["Writer".into()],
                ..Default::default()
            },
            &settings,
            390,
            1.0,
            &mut fonts,
        )
        .unwrap();
        let mut overlay = Scene::new();
        footer.draw(&mut overlay, 70.0, 390, 256.0, 1.0);
        let mut gpu = pollster::block_on(Gpu::new(390, 256)).unwrap();
        gpu.render_frame(&overlay, (0.0, 256.0), false, false, false, false)
            .unwrap();
        let reference = gpu.read_pixels().unwrap();
        assert!(reference.chunks_exact(4).any(|p| p[3] > 100));
        assert!(
            reference.chunks_exact(4).all(|p| p[3] <= 144),
            "Skia credits alpha is 0.56"
        );
        for band in [(0.0, 20.0), (60.0, 120.0)] {
            gpu.render_frame_with_overlay(
                &Scene::new(),
                Some(&overlay),
                band,
                1.0,
                false,
                true,
                true,
            )
            .unwrap();
            assert!(
                gpu.read_pixels().unwrap() == reference,
                "footer must be pixel-identical with blur/glow enabled, without widening the band"
            );
        }
        let blit = SurfaceBlit::new(&gpu.device, TextureFormat::Rgba8Unorm, &gpu.target_view);
        let history = BlendHistory::new(&gpu, &blit);
        let output = gpu.device.create_texture(&TextureDescriptor {
            label: Some("credits blend proof"),
            size: gpu.target.size(),
            mip_level_count: 1,
            sample_count: 1,
            dimension: TextureDimension::D2,
            format: TextureFormat::Rgba8Unorm,
            usage: TextureUsages::RENDER_ATTACHMENT | TextureUsages::COPY_SRC,
            view_formats: &[],
        });
        let output_view = output.create_view(&Default::default());
        let mut capture = gpu.device.create_command_encoder(&Default::default());
        capture.copy_texture_to_texture(
            gpu.target.as_image_copy(),
            history.textures[0].as_image_copy(),
            gpu.target.size(),
        );
        blit.copy(&mut capture, &output_view);
        gpu.queue.submit([capture.finish()]);

        let outgoing_credits = gpu.read_texture(&output).unwrap();
        assert!(outgoing_credits.chunks_exact(4).any(|pixel| pixel[3] > 0));
        for empty_overlay in [Some(&Scene::new()), None] {
            gpu.render_frame_with_overlay(
                &Scene::new(),
                Some(&overlay),
                (0.0, 20.0),
                1.0,
                false,
                true,
                true,
            )
            .unwrap();
            assert!(gpu.read_pixels().unwrap() == reference);
            gpu.render_frame_with_overlay(
                &Scene::new(),
                empty_overlay,
                (0.0, 20.0),
                1.0,
                false,
                true,
                true,
            )
            .unwrap();
            assert!(gpu.read_pixels().unwrap().iter().all(|&byte| byte == 0));
            assert!(!gpu.overlay_needs_clear);
        }
        for amount in [0.0, 1.0] {
            let mut encoder = gpu.device.create_command_encoder(&Default::default());
            let index = history.encode(&mut encoder, 0, amount);
            blit.copy_from(&mut encoder, &output_view, &history.blit[index]);
            gpu.queue.submit([encoder.finish()]);
            let pixels = gpu.read_texture(&output).unwrap();
            if amount == 0.0 {
                assert!(
                    pixels == outgoing_credits,
                    "outgoing credits remain in the blend history"
                );
            } else {
                assert!(pixels.iter().all(|&byte| byte == 0));
            }
        }
        gpu.resize(392, 256, 1.0).unwrap();
        gpu.render_frame(&Scene::new(), (0.0, 20.0), false, false, false, false)
            .unwrap();
        assert!(gpu.read_pixels().unwrap().iter().all(|&byte| byte == 0));
        assert!(!gpu.overlay_needs_clear);
        gpu.resize(390, 256, 1.0).unwrap();
        for title in ["No synced lyrics yet", "This song is an instrumental"] {
            for subtitle in [
                "Loading best lyrics source on mobile...",
                "Source: unavailable",
            ] {
                let empty = crate::credits::empty_scene(
                    &crate::live::EmptyState {
                        title: title.into(),
                        subtitle: subtitle.into(),
                    },
                    390,
                    256,
                    1.0,
                    &mut fonts,
                );
                assert!(!empty.encoding().draw_data.is_empty());
                gpu.render_frame(&empty, (0.0, 256.0), true, false, false, false)
                    .unwrap();
                let pixels = gpu.read_pixels().unwrap();
                assert_ne!(
                    pixels, reference,
                    "first static frame must replace credits without a timed row"
                );
                assert!(pixels.chunks_exact(4).any(|p| p[3] > 200));
                // The idle frame is stable, including after prior animated content.
                gpu.render_frame(&empty, (0.0, 256.0), true, false, false, false)
                    .unwrap();
                let repeated = gpu.read_pixels().unwrap();
                let differences = repeated.iter().zip(&pixels).filter(|(a, b)| a != b).count();
                let max_delta = repeated
                    .iter()
                    .zip(&pixels)
                    .map(|(a, b)| a.abs_diff(*b))
                    .max()
                    .unwrap();
                assert!(
                    repeated == pixels,
                    "static text must remain stable: {differences} bytes, max delta {max_delta}"
                );
            }
        }
    }

    #[test]
    #[ignore = "requires a working Vulkan adapter; run explicitly for host proxy proof"]
    fn real_gpu_two_frames_keep_texture_and_buffer_ownership_ordered() {
        use vello::{
            kurbo::{Affine, Rect},
            peniko::Fill,
        };
        let mut gpu = pollster::block_on(Gpu::new(64, 64)).unwrap();
        let mut flight = Flight::default();
        let mut outputs = Vec::new();
        for color in [
            Color::from_rgba8(255, 0, 0, 128),
            Color::from_rgba8(0, 255, 0, 192),
        ] {
            assert!(flight.ready());
            let mut scene = Scene::new();
            scene.fill(
                Fill::NonZero,
                Affine::IDENTITY,
                color,
                None,
                &Rect::new(8.0, 8.0, 56.0, 56.0),
            );
            gpu.render_frame(&scene, (0.0, 64.0), true, false, false, false)
                .unwrap();
            // Preserve each frame with the exact production copy shader before
            // the following Vello render reuses shared textures/buffer pools.
            let output = gpu.device.create_texture(&TextureDescriptor {
                label: Some("two frame ownership proof"),
                size: gpu.target.size(),
                mip_level_count: 1,
                sample_count: 1,
                dimension: TextureDimension::D2,
                format: TextureFormat::Rgba8Unorm,
                usage: TextureUsages::RENDER_ATTACHMENT | TextureUsages::COPY_SRC,
                view_formats: &[],
            });
            let mut encoder = gpu.device.create_command_encoder(&Default::default());
            SurfaceBlit::new(&gpu.device, TextureFormat::Rgba8Unorm, &gpu.target_view)
                .copy(&mut encoder, &output.create_view(&Default::default()));
            gpu.queue.submit([encoder.finish()]);
            let (id, done) = flight.submit();
            gpu.queue.on_submitted_work_done(move || {
                done.fetch_max(id, Ordering::Release);
            });
            assert!(flight.submitted - flight.completed() <= 2);
            outputs.push(output);
        }
        gpu.device.poll(PollType::wait_indefinitely()).unwrap();
        assert_eq!(flight.completed(), 2);
        let first = gpu.read_texture(&outputs[0]).unwrap();
        let second = gpu.read_texture(&outputs[1]).unwrap();
        let offset = (32 * 64 + 32) * 4;
        assert_eq!(&first[offset..offset + 4], &[128, 0, 0, 128]);
        assert_eq!(&second[offset..offset + 4], &[0, 192, 0, 192]);
        gpu.check_error().unwrap();
    }
    #[test]
    #[ignore = "requires a working Vulkan adapter; cached surface inputs and resize proof"]
    fn cached_surface_inputs_match_fresh_bindings_across_frames_and_resize() {
        use vello::{
            kurbo::{Affine, Rect},
            peniko::Fill,
        };
        let mut gpu = pollster::block_on(Gpu::new(64, 64)).unwrap();
        let mut blit = SurfaceBlit::new(&gpu.device, TextureFormat::Rgba8Unorm, &gpu.target_view);
        for (width, height) in [(64, 64), (80, 72), (64, 64)] {
            if (width, height) != (gpu.width, gpu.height) {
                gpu.resize(width, height, 1.0).unwrap();
                blit.set_input(&gpu.device, &gpu.target_view);
            }
            for color in [
                Color::from_rgba8(255, 0, 0, 128),
                Color::from_rgba8(0, 255, 0, 192),
            ] {
                let mut scene = Scene::new();
                scene.fill(
                    Fill::NonZero,
                    Affine::IDENTITY,
                    color,
                    None,
                    &Rect::new(8.0, 8.0, f64::from(width - 8), f64::from(height - 8)),
                );
                gpu.render_frame(&scene, (0.0, height as f32), true, false, false, false)
                    .unwrap();
                let output = gpu.device.create_texture(&TextureDescriptor {
                    label: Some("cached binding proof"),
                    size: gpu.target.size(),
                    mip_level_count: 1,
                    sample_count: 1,
                    dimension: TextureDimension::D2,
                    format: TextureFormat::Rgba8Unorm,
                    usage: TextureUsages::RENDER_ATTACHMENT | TextureUsages::COPY_SRC,
                    view_formats: &[],
                });
                let mut encoder = gpu.device.create_command_encoder(&Default::default());
                blit.copy(&mut encoder, &output.create_view(&Default::default()));
                gpu.queue.submit([encoder.finish()]);
                let cached = gpu.read_texture(&output).unwrap();
                assert_eq!(cached, gpu.surface_pixels().unwrap());
                let center = ((height / 2 * width + width / 2) * 4) as usize;
                let expected = if color == Color::from_rgba8(255, 0, 0, 128) {
                    [128, 0, 0, 128]
                } else {
                    [0, 192, 0, 192]
                };
                assert_eq!(&cached[center..center + 4], &expected);
            }
        }
    }
    #[test]
    fn alpha_selection_confines_locked_metal_workaround() {
        use CompositeAlphaMode::{Opaque, PostMultiplied, PreMultiplied};
        assert_eq!(
            transparent_alpha(Backend::Metal, &[Opaque, PostMultiplied]).unwrap(),
            PostMultiplied
        );
        assert_eq!(
            transparent_alpha(Backend::Metal, &[Opaque, PreMultiplied]).unwrap(),
            PreMultiplied
        );
        assert_eq!(
            transparent_alpha(Backend::Vulkan, &[Opaque, PreMultiplied]).unwrap(),
            PreMultiplied
        );
        assert!(transparent_alpha(Backend::Vulkan, &[Opaque, PostMultiplied]).is_err());
        assert!(transparent_alpha(Backend::Metal, &[Opaque]).is_err());
    }
    #[test]
    fn android_texture_inherits_only_native_vulkan_composition() {
        use CompositeAlphaMode::{Inherit, Opaque, PreMultiplied};
        assert_eq!(
            transparent_alpha_for_platform(Backend::Vulkan, &[Inherit], true).unwrap(),
            Inherit
        );
        assert_eq!(
            transparent_alpha_for_platform(Backend::Vulkan, &[Inherit, PreMultiplied], true)
                .unwrap(),
            PreMultiplied
        );
        assert!(transparent_alpha_for_platform(Backend::Vulkan, &[Inherit], false).is_err());
        assert!(transparent_alpha_for_platform(Backend::Metal, &[Inherit], true).is_err());
        assert!(transparent_alpha_for_platform(Backend::Vulkan, &[Opaque], true).is_err());
    }
    #[test]
    fn burst_capacity_drops_opportunities_without_backlog() {
        let mut flight = Flight::default();
        let mut busy = 0;
        let mut accepted = Vec::new();
        for tick in 0..10000 {
            // Deterministic artificial completion, not a GPU speed model.
            if tick % 7 == 0 {
                flight.completed.store(flight.submitted, Ordering::Release);
            }
            if flight.ready() {
                flight.submit();
                accepted.push(tick);
            } else {
                busy += 1;
            }
            assert!(flight.submitted - flight.completed() <= 2);
        }
        assert_eq!(accepted.len() as u64, flight.submitted);
        assert_eq!(accepted.len() + busy, 10000);
        assert!(accepted.windows(2).all(|t| t[1] > t[0]));
        assert!(busy > 5000);
    }
    #[test]
    fn bounded_completion_ownership_and_retirement() {
        let mut flight = Flight::default();
        let (a, done) = flight.submit();
        let (b, _) = flight.submit();
        assert!(!flight.ready());
        assert_eq!(flight.submitted - flight.completed(), 2);
        done.fetch_max(a, Ordering::Release);
        assert!(flight.ready());
        let (c, _) = flight.submit();
        assert!(!flight.ready());
        done.fetch_max(c, Ordering::Release);
        done.fetch_max(b, Ordering::Release);
        assert_eq!(flight.completed(), 3);
        assert!(flight.ready());
        // callback ownership is independent of owner/resize destruction.
        drop(flight);
        done.fetch_max(c, Ordering::Release);
    }
}

#[cfg(test)]
mod filter_work_tests {
    use super::{LYRIC_BLUR_SIGMA_SCALE, required_blur_tiers};

    #[test]
    fn baked_reference_matches_original_compositor() {
        use sha2::Digest;
        assert_eq!(
            format!("{:x}", sha2::Sha256::digest(super::BAKED_COMPOSITE)),
            "1a41bace61845580713269a071d3b3ad28b697dbea7914f0a204fbd55776a38a"
        );
    }

    #[test]
    fn shipped_compositor_shares_the_baked_production_path() {
        let mut common = String::new();
        let mut tail = super::composite_source();
        while let Some((section, optional)) = tail.split_once("/* DEV_TUNING_BEGIN */") {
            common.push_str(section);
            (_, tail) = optional.split_once("/* DEV_TUNING_END */").unwrap();
        }
        common.push_str(tail);
        assert_eq!(common, super::BAKED_COMPOSITE);
    }

    #[test]
    fn reduced_shared_sigma_cuts_kernel_taps_at_every_supported_scale() {
        for scale in [0.5_f32, 1.0, 2.0, 3.0, 4.0] {
            for sigma in [0.625_f32, 1.5] {
                let before = (sigma * scale * 3.0).ceil() as u32 * 2 + 1;
                let after = (sigma * scale * LYRIC_BLUR_SIGMA_SCALE * 3.0).ceil() as u32 * 2 + 1;
                assert!(after <= before);
                if scale >= 1.0 {
                    assert!(after < before);
                }
            }
        }
        assert!(
            include_str!("composite.wgsl")
                .contains("reconstructed(near,gid.xy).g+reconstructed(far,gid.xy).b")
        );
    }
    #[test]
    fn hw_bilinear_zero_padding_matches_manual_at_even_and_odd_borders() {
        for full_size in [1u32, 2, 3, 4, 5, 541, 963, 1080, 1081, 1920, 1921] {
            let t_size = full_size.div_ceil(4) as f32;
            let tex: Vec<f32> = (0..t_size as usize)
                .map(|i| (i as f32 + 1.0) * 0.13)
                .collect();
            let padded = |idx: i32| -> f32 {
                if idx < 0 || idx >= t_size as i32 {
                    0.0
                } else {
                    tex[idx as usize]
                }
            };
            for p in [
                0u32,
                1,
                2,
                3,
                full_size.saturating_sub(4),
                full_size.saturating_sub(3),
                full_size.saturating_sub(2),
                full_size.saturating_sub(1),
            ] {
                let q = (p as f32 + 0.5) * 0.25 - 0.5;
                let lo = q.floor() as i32;
                let f = q - q.floor();
                let manual = padded(lo) * (1.0 - f) + padded(lo + 1) * f;
                // Simulate hardware ClampToEdge linear sample at uv = (q + 0.5) / t_size
                let q_clamped = q.clamp(0.0, (t_size - 1.0).max(0.0));
                let clo = q_clamped.floor() as i32;
                let cf = q_clamped - q_clamped.floor();
                let hw_raw =
                    padded(clo) * (1.0 - cf) + padded((clo + 1).min(t_size as i32 - 1)) * cf;
                let w = (1.0 + q).clamp(0.0, 1.0) * (t_size - q).clamp(0.0, 1.0);
                let hw_padded = hw_raw * w;
                assert!(
                    (manual - hw_padded).abs() < 1e-5,
                    "mismatch full_size={full_size} p={p} q={q}: manual={manual} hw={hw_padded}"
                );
            }
        }
        assert!(
            super::composite_hw_bilinear_source()
                .contains("textureSampleLevel(t, linear_sampler, uv, 0.0) * (wx * wy)")
        );
    }

    #[test]
    fn only_skip_gaussian_bases_that_composite_cannot_sample() {
        assert_eq!(
            required_blur_tiers(900, (350.0, 500.0), 1.0, false, false),
            0
        );
        assert_eq!(required_blur_tiers(900, (0.0, 899.0), 1.0, true, false), 0);
        assert_eq!(
            required_blur_tiers(900, (140.0, 760.0), 1.0, true, false),
            1
        );
        assert_eq!(
            required_blur_tiers(900, (160.0, 739.0), 1.0, true, false),
            1
        );
        assert_eq!(
            required_blur_tiers(900, (160.1, 739.0), 1.0, true, false),
            2
        );
        assert_eq!(
            required_blur_tiers(900, (280.0, 620.0), 2.0, true, false),
            1
        );
        assert_eq!(required_blur_tiers(900, (0.0, 899.0), 1.0, false, true), 2);
    }

    #[test]
    #[ignore = "requires a working Vulkan adapter; run explicitly for retained-frame reuse GPU proof"]
    fn gpu_reuse_permit_overlay_tuning_and_default_off() {
        let mut gpu = pollster::block_on(super::Gpu::new_scaled(256, 256, 1.0))
            .expect("create Vulkan GPU for reuse proof");
        let has_ts = (gpu.capabilities & 16) != 0;
        let mut sc = vello::Scene::new();
        sc.fill(
            vello::peniko::Fill::NonZero,
            vello::kurbo::Affine::IDENTITY,
            vello::peniko::Color::WHITE,
            None,
            &vello::kurbo::Rect::new(40.0, 40.0, 120.0, 120.0),
        );
        let mut ov1 = vello::Scene::new();
        ov1.fill(
            vello::peniko::Fill::NonZero,
            vello::kurbo::Affine::IDENTITY,
            vello::peniko::Color::from_rgba8(220, 220, 220, 255),
            None,
            &vello::kurbo::Rect::new(10.0, 200.0, 240.0, 220.0),
        );
        let mut ov2 = vello::Scene::new();
        ov2.fill(
            vello::peniko::Fill::NonZero,
            vello::kurbo::Affine::IDENTITY,
            vello::peniko::Color::from_rgba8(120, 255, 180, 255),
            None,
            &vello::kurbo::Rect::new(10.0, 200.0, 240.0, 220.0),
        );

        // 1. Standalone Gpu defaults to frame_reuse_enabled == false.
        let _ = gpu
            .render_appearance(&sc, (30.0, 130.0), true, true)
            .unwrap();
        let _ = gpu
            .render_appearance(&sc, (30.0, 130.0), true, true)
            .unwrap();
        assert!(
            !gpu.last_frame_reused(),
            "standalone Gpu must not reuse by default"
        );

        // 2. Opt in: identical last active (allow_reuse=false) -> first settled -> second settled.
        gpu.set_frame_reuse_enabled(true);
        let st_act = gpu
            .render_frame_with_overlay_reusable(
                &sc,
                None,
                (30.0, 130.0),
                1.0,
                true,
                true,
                true,
                false,
            )
            .unwrap();
        assert!(!gpu.last_frame_reused());
        if has_ts {
            assert!(st_act.gpu_interval_ms.is_some());
        }
        let st_s1 = gpu
            .render_frame_with_overlay_reusable(
                &sc,
                None,
                (30.0, 130.0),
                1.0,
                true,
                true,
                true,
                true,
            )
            .unwrap();
        assert!(
            !gpu.last_frame_reused(),
            "first settled frame must draw even with identical bytes"
        );
        if has_ts {
            assert!(st_s1.gpu_interval_ms.is_some());
        }
        let st_s2 = gpu
            .render_frame_with_overlay_reusable(
                &sc,
                None,
                (30.0, 130.0),
                1.0,
                true,
                true,
                true,
                true,
            )
            .unwrap();
        assert!(
            gpu.last_frame_reused(),
            "second identical settled frame must reuse"
        );
        assert!(st_s2.gpu_interval_ms.is_none());
        assert_eq!(st_s2.cpu_encode_ms, gpu.last_reuse_check_ms());
        let h_no_ov = gpu.read_pixels().unwrap();

        // 3. Real nonempty overlay add -> repeat -> change -> remove.
        let _ = gpu
            .render_frame_with_overlay_reusable(
                &sc,
                Some(&ov1),
                (30.0, 130.0),
                1.0,
                true,
                true,
                true,
                true,
            )
            .unwrap();
        assert!(!gpu.last_frame_reused(), "overlay add must draw");
        let h_ov1 = gpu.read_pixels().unwrap();
        assert_ne!(h_ov1, h_no_ov);
        let _ = gpu
            .render_frame_with_overlay_reusable(
                &sc,
                Some(&ov1),
                (30.0, 130.0),
                1.0,
                true,
                true,
                true,
                true,
            )
            .unwrap();
        assert!(
            gpu.last_frame_reused(),
            "identical overlay repeat must reuse"
        );
        let _ = gpu
            .render_frame_with_overlay_reusable(
                &sc,
                Some(&ov2),
                (30.0, 130.0),
                1.0,
                true,
                true,
                true,
                true,
            )
            .unwrap();
        assert!(!gpu.last_frame_reused(), "overlay change must draw");
        let h_ov2 = gpu.read_pixels().unwrap();
        assert_ne!(h_ov2, h_ov1);
        let _ = gpu
            .render_frame_with_overlay_reusable(
                &sc,
                None,
                (30.0, 130.0),
                1.0,
                true,
                true,
                true,
                true,
            )
            .unwrap();
        assert!(!gpu.last_frame_reused(), "overlay removal must draw");
        let h_removed = gpu.read_pixels().unwrap();
        assert_eq!(h_removed, h_no_ov);

        // 4. Tuning change invalidates retained key and changes pixels (rect extends outside band).
        let _ = gpu
            .render_frame_with_overlay_reusable(
                &sc,
                None,
                (70.0, 90.0),
                1.0,
                true,
                true,
                true,
                true,
            )
            .unwrap();
        let h_band = gpu.read_pixels().unwrap();
        let ef = crate::dev_tuning::Effects {
            blur_strength: 0.25,
            ..Default::default()
        };
        gpu.set_tuning(ef, crate::dev_tuning::Colors::default());
        let _ = gpu
            .render_frame_with_overlay_reusable(
                &sc,
                None,
                (70.0, 90.0),
                1.0,
                true,
                true,
                true,
                true,
            )
            .unwrap();
        assert!(!gpu.last_frame_reused(), "tuning change must draw");
        let h_tuned = gpu.read_pixels().unwrap();
        assert_ne!(h_tuned, h_band);
    }
}
