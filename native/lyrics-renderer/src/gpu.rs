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
const LYRIC_BLUR_SIGMA_SCALE: f32 = 0.4;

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

struct Filter {
    downsample: ComputePipeline,
    downsample_group: BindGroup,
    extent: (u32, u32),
    pipeline: ComputePipeline,
    groups: Vec<BindGroup>,
    composite: ComputePipeline,
    composite_group: BindGroup,
    band: Buffer,
    blur: Buffer,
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
    timestamps: Option<Timestamps>,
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
    fn new(
        device: &Device,
        sharp: &Texture,
        overlay: &Texture,
        target: &Texture,
        width: u32,
        height: u32,
        scale: f32,
    ) -> Self {
        let pipeline = pipeline(
            device,
            "shared separable blur",
            include_str!("blur.wgsl"),
            "blur",
        );
        let composite = crate::gpu::pipeline(
            device,
            "protected composite",
            include_str!("composite.wgsl"),
            "composite",
        );
        let downsample = crate::gpu::pipeline(
            device,
            "linear premultiplied box downsample",
            include_str!("downsample.wgsl"),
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
        let downsample_group = device.create_bind_group(&BindGroupDescriptor {
            label: Some("downsample inputs"),
            layout: &downsample.get_bind_group_layout(0),
            entries: &[view_entry(0, &sharp_view), view_entry(1, &views[0])],
        });
        let near_sigma = 0.625 * scale * LYRIC_BLUR_SIGMA_SCALE;
        let far_sigma = 1.5 * scale * LYRIC_BLUR_SIGMA_SCALE;
        let specs = [
            (&views[0], &views[1], [1.0, 0.0, near_sigma, 0.0]),
            (&views[1], &views[2], [0.0, 1.0, near_sigma, 0.0]),
            (&views[0], &views[3], [1.0, 0.0, far_sigma, 0.0]),
            (&views[3], &views[4], [0.0, 1.0, far_sigma, 0.0]),
        ];
        let groups = specs
            .into_iter()
            .map(|(input, output, values)| {
                // Gaussian weights are invariant until resize, not exp() per GPU sample.
                let radius = (values[2] * 3.0).ceil() as usize;
                let mut weights = [0.0f32; 40];
                for (i, weight) in weights.iter_mut().enumerate().take(radius + 1) {
                    *weight = (-((i * i) as f32) / (2.0 * values[2] * values[2])).exp();
                }
                let total = weights[0] + 2.0 * weights[1..=radius].iter().sum::<f32>();
                let mut data: Vec<u8> = values.into_iter().flat_map(f32::to_le_bytes).collect();
                for weight in weights {
                    for value in [weight / total, 0.0, 0.0, 0.0] {
                        data.extend(value.to_le_bytes());
                    }
                }
                let params = device.create_buffer_init(&util::BufferInitDescriptor {
                    label: Some("cached normalized Gaussian weights"),
                    contents: &data,
                    usage: BufferUsages::UNIFORM,
                });
                device.create_bind_group(&BindGroupDescriptor {
                    label: Some("shared blur"),
                    layout: &pipeline.get_bind_group_layout(0),
                    entries: &[
                        view_entry(0, input),
                        view_entry(1, output),
                        BindGroupEntry {
                            binding: 2,
                            resource: params.as_entire_binding(),
                        },
                    ],
                })
            })
            .collect();
        let band = uniform(device, "protected active and next band", [0.0; 4]);
        let blur = uniform(device, "inactive line blur strength", [1.0, 0.0, 0.0, 0.0]);
        let composite_group = device.create_bind_group(&BindGroupDescriptor {
            label: Some("composite inputs"),
            layout: &composite.get_bind_group_layout(0),
            entries: &[
                view_entry(0, &sharp_view),
                view_entry(1, &views[2]),
                view_entry(2, &views[4]),
                view_entry(3, &target_view),
                view_entry(5, &overlay.create_view(&Default::default())),
                BindGroupEntry {
                    binding: 4,
                    resource: band.as_entire_binding(),
                },
                BindGroupEntry {
                    binding: 6,
                    resource: blur.as_entire_binding(),
                },
            ],
        });
        Self {
            downsample,
            downsample_group,
            extent,
            pipeline,
            groups,
            composite,
            composite_group,
            band,
            blur,
            _textures: textures,
        }
    }
    fn encode(&self, encoder: &mut CommandEncoder, width: u32, height: u32, tiers: usize) {
        if tiers > 0 {
            let mut pass = encoder.begin_compute_pass(&ComputePassDescriptor {
                label: Some("quarter-resolution 4x4 box"),
                timestamp_writes: None,
            });
            pass.set_pipeline(&self.downsample);
            pass.set_bind_group(0, &self.downsample_group, &[]);
            pass.dispatch_workgroups(self.extent.0.div_ceil(8), self.extent.1.div_ceil(8), 1);
        }
        for group in self.groups.iter().take(tiers * 2) {
            let mut pass = encoder.begin_compute_pass(&ComputePassDescriptor {
                label: Some("shared blur tier/axis"),
                timestamp_writes: None,
            });
            pass.set_pipeline(&self.pipeline);
            pass.set_bind_group(0, group, &[]);
            pass.dispatch_workgroups(self.extent.0.div_ceil(8), self.extent.1.div_ceil(8), 1);
        }
        let mut pass = encoder.begin_compute_pass(&ComputePassDescriptor {
            label: Some("protected composite"),
            timestamp_writes: None,
        });
        pass.set_pipeline(&self.composite);
        pass.set_bind_group(0, &self.composite_group, &[]);
        pass.dispatch_workgroups(width.div_ceil(8), height.div_ceil(8), 1);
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
        let filter = Filter::new(&device, &sharp, &overlay, &target, width, height, scale);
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
            timestamps,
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
        );
        self.check_error()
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
        self.check_error()?;
        let start = Instant::now();
        let timestamps = self.timestamps.as_ref().filter(|_| profile);
        if let Some(ts) = timestamps {
            let mut encoder = self.device.create_command_encoder(&Default::default());
            encoder.write_timestamp(&ts.queries, 0);
            self.queue.submit([encoder.finish()]);
        }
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
        let overlay = overlay.filter(|scene| !scene.encoding().is_empty());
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
        let values = [
            protection.0,
            protection.1,
            if blur > 0.0 { 1.0 } else { 0.0 }
                + if appearance { 2.0 } else { 0.0 }
                + if glow { 4.0 } else { 0.0 },
            self.scale,
        ];
        let band: [u8; 16] = std::array::from_fn(|i| values[i / 4].to_le_bytes()[i % 4]);
        self.queue.write_buffer(&self.filter.band, 0, &band);
        let blur_strength = blur.clamp(0.0, 1.0).to_le_bytes();
        self.queue
            .write_buffer(&self.filter.blur, 0, &blur_strength);
        let mut encoder = self.device.create_command_encoder(&Default::default());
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
            &mut encoder,
            self.width,
            self.height,
            required_blur_tiers(
                self.height,
                protection,
                self.scale,
                blur > 0.0,
                appearance && glow,
            ),
        );
        if let Some(ts) = timestamps {
            encoder.write_timestamp(&ts.queries, 1);
            encoder.resolve_query_set(&ts.queries, 0..2, &ts.resolve, 0);
            encoder.copy_buffer_to_buffer(&ts.resolve, 0, &ts.readback, 0, 16);
        }
        self.queue.submit([encoder.finish()]);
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
        self.check_error()?;
        Ok(FrameStats {
            cpu_encode_ms,
            wait_readback_ms: wait.elapsed().as_secs_f64() * 1000.0,
            gpu_interval_ms,
        })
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
    history: Option<BlendHistory>,
    last_composite: Option<CompositeImage>,
    fade: Option<CompositeFade>,
    history_retired_at: u64,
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
        let gpu = Gpu::create(&instance, Some(&surface), width, height, scale).await?;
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
            history: None,
            last_composite: None,
            fade: None,
            history_retired_at: 0,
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
        self.gpu.resize(width, height, scale)?;
        self.last_composite = None;
        self.fade = None;
        if self.history.take().is_some() {
            self.history_retired_at = self.flight.submitted;
        }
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
            CurrentSurfaceTexture::Timeout | CurrentSurfaceTexture::Occluded => return Ok(None),
            CurrentSurfaceTexture::Outdated => {
                self.surface.configure(&self.gpu.device, &self.config);
                return Ok(None);
            }
            other => {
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
        self.render_surface(scene, None, band, frame, false, false, 1.0, content)
    }
    #[allow(
        clippy::too_many_arguments,
        reason = "Explicit render pass configuration"
    )]
    pub(crate) fn render_overlay_scaled(
        &mut self,
        scene: &Scene,
        overlay: &Scene,
        band: (f32, f32),
        frame: SurfaceTexture,
        glow: bool,
        blur: f32,
        content: ContentFrame,
    ) -> Result<(FrameStats, f64), Error> {
        self.render_surface(scene, Some(overlay), band, frame, true, glow, blur, content)
    }
    pub(crate) fn blending_content(&self) -> bool {
        self.fade.is_some()
    }
    fn prepare_blend(&mut self, content: ContentFrame) -> Option<CompositeFade> {
        match content.update {
            ContentUpdate::Keep => self.fade,
            ContentUpdate::Clear => None,
            ContentUpdate::Fade => {
                let last = self.last_composite?;
                if self.history.is_none() {
                    if self.completed() < self.history_retired_at
                        || !blend_extent_fits(self.gpu.width, self.gpu.height)
                    {
                        return None;
                    }
                    self.history = Some(BlendHistory::new(&self.gpu, &self.blitter));
                }
                let outgoing = match last {
                    CompositeImage::History(index) => index,
                    CompositeImage::Current => {
                        // Capture before Vello and the filter overwrite the current target.
                        let history = self.history.as_ref().expect("allocated blend history");
                        let mut encoder =
                            self.gpu.device.create_command_encoder(&Default::default());
                        encoder.copy_texture_to_texture(
                            self.gpu.target.as_image_copy(),
                            history.textures[0].as_image_copy(),
                            self.gpu.target.size(),
                        );
                        self.gpu.queue.submit([encoder.finish()]);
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
    #[allow(
        clippy::too_many_arguments,
        reason = "Explicit render pass configuration"
    )]
    fn render_surface(
        &mut self,
        scene: &Scene,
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
        let mut fade = self.prepare_blend(content);
        let stats = self
            .gpu
            .render_frame_with_overlay(scene, overlay, band, blur, false, appearance, glow)?;
        let start = Instant::now();
        let mut encoder = self.gpu.device.create_command_encoder(&Default::default());
        let output = frame.texture.create_view(&Default::default());
        let mut last = CompositeImage::Current;
        if let Some(active) = fade {
            let amount = active.amount(content.native_ms);
            if amount < 1.0 {
                let history = self.history.as_ref().expect("active blend history");
                let index = history.encode(&mut encoder, active.outgoing, amount);
                self.blitter
                    .copy_from(&mut encoder, &output, &history.blit[index]);
                last = CompositeImage::History(index);
            } else {
                fade = None;
            }
        }
        if matches!(last, CompositeImage::Current) {
            self.blitter.copy(&mut encoder, &output);
        }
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
        self.gpu.queue.submit([commands]);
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
        self.gpu.check_error()?;
        self.last_composite = Some(last);
        self.fade = fade;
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
}

impl BlendHistory {
    fn new(gpu: &Gpu, blitter: &SurfaceBlit) -> Self {
        let device = &gpu.device;
        let textures = std::array::from_fn(|_| {
            device.create_texture(&TextureDescriptor {
                label: Some("lyric content blend history"),
                size: gpu.target.size(),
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
        let pipeline = surface_pipeline(
            device,
            TextureFormat::Rgba8Unorm,
            "lyric content blend",
            "vs_blend",
            "fs_blend",
        );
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
        let blit = views
            .each_ref()
            .map(|view| SurfaceBlit::input_group(device, &blitter.layout, view));
        Self {
            textures,
            views,
            blit,
            groups,
            pipeline,
        }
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
    let shader = device.create_shader_module(ShaderModuleDescriptor {
        label: Some("lyric surface compositing"),
        source: ShaderSource::Wgsl(include_str!("surface.wgsl").into()),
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
        let mut pass = encoder.begin_render_pass(&RenderPassDescriptor {
            label: Some("premultiplied sRGB copy, no blending"),
            color_attachments: &[Some(surface_attachment(output))],
            ..Default::default()
        });
        pass.set_pipeline(&self.pipeline);
        pass.set_bind_group(0, input, &[]);
        pass.draw(0..3, 0..1);
    }
}
#[cfg(test)]
mod ownership_tests {
    use super::*;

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
    #[ignore = "requires a working Vulkan adapter; run explicitly for host pixel proof"]
    fn credits_pixels_bypass_glow_and_blur_and_static_empty_replaces_prior_frame() {
        let mut fonts = crate::typography::Fonts::default();
        fonts
            .register(
                &std::fs::read(concat!(
                    env!("CARGO_MANIFEST_DIR"),
                    "/../../ExpoLyrics/assets/fonts/SF-Pro-Display-Regular.otf"
                ))
                .unwrap(),
                &std::fs::read(concat!(
                    env!("CARGO_MANIFEST_DIR"),
                    "/../../ExpoLyrics/assets/fonts/SF-Pro-Display-Bold.otf"
                ))
                .unwrap(),
            )
            .unwrap();
        let settings = crate::typography::Settings {
            style: crate::typography::Style::Spicy,
            font_scale: 1.0,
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
}
