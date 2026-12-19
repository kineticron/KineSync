// Full-fixture glyph atlas shader matching timed_scene::encoded() and LinearSrgb gradients.
// Supports arbitrary affine transforms, per-instance local-space AA rectangular clipping,
// RTL/negative gradient spans, and non-erasing painter-order blending for overlapping glyphs.
struct Globals {
    viewport_size: vec2<f32>,
    atlas_size: vec2<f32>,
    // x: 0.0 = white RGBA, 1.0 = encoded appearance (srgb(a), srgb(gn), srgb(gf), cov),
    //    2.0 = inactive red (1, 0, 0, a * cov)
    // y: unused (reserved)
    encode_mode: vec4<f32>,
}

@group(0) @binding(0) var<uniform> globals: Globals;
@group(0) @binding(1) var atlas_tex: texture_2d<f32>;
@group(0) @binding(2) var atlas_samp: sampler;

struct VertexIn {
    @location(0) corner: vec2<f32>,
    @location(1) dst_origin: vec2<f32>,
    @location(2) dst_size: vec2<f32>,
    @location(3) uv_origin: vec2<f32>,
    @location(4) uv_size: vec2<f32>,
    @location(5) xform_0: vec3<f32>,     // (a, c, tx)
    @location(6) xform_1: vec3<f32>,     // (b, d, ty)
    @location(7) grad_params: vec4<f32>, // (grad_x0, grad_x1, bright_alpha, dark_alpha)
    @location(8) glow_params: vec4<f32>, // (gb_near, gb_far, gd_near, gd_far)
    @location(9) clip_rect: vec4<f32>,   // local (x0, y0, x1, y1); x1 <= x0 means unclipped
    @location(10) mode: f32,            // 0.0=white, 1.0=encoded appearance, 2.0=inactive red
}

struct VertexOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) uv: vec2<f32>,
    @location(1) local_pos: vec2<f32>,
    @location(2) grad_params: vec4<f32>,
    @location(3) glow_params: vec4<f32>,
    @location(4) clip_rect: vec4<f32>,
    @location(5) mode: f32,
}

fn to_srgb(x: f32) -> f32 {
    let c = clamp(x, 0.0, 1.0);
    if c <= 0.0031308 {
        return c * 12.92;
    }
    return 1.055 * pow(c, 1.0 / 2.4) - 0.055;
}

@vertex
fn vs_main(in: VertexIn) -> VertexOut {
    let local = in.dst_origin + in.corner * in.dst_size;
    let sx = in.xform_0.x * local.x + in.xform_0.y * local.y + in.xform_0.z;
    let sy = in.xform_1.x * local.x + in.xform_1.y * local.y + in.xform_1.z;
    let ndc = vec2<f32>(
        sx / globals.viewport_size.x * 2.0 - 1.0,
        1.0 - sy / globals.viewport_size.y * 2.0,
    );
    var out: VertexOut;
    out.pos = vec4<f32>(ndc, 0.0, 1.0);
    out.uv = (in.uv_origin + in.corner * in.uv_size) / globals.atlas_size;
    out.local_pos = local;
    out.grad_params = in.grad_params;
    out.glow_params = in.glow_params;
    out.clip_rect = in.clip_rect;
    out.mode = in.mode;
    return out;
}

@fragment
fn fs_main(in: VertexOut) -> @location(0) vec4<f32> {
    var cov = textureSampleLevel(atlas_tex, atlas_samp, in.uv, 0.0).r;

    // Derivatives must be evaluated in uniform control flow.
    let fw = max(fwidth(in.local_pos), vec2<f32>(1e-5));
    if in.clip_rect.z > in.clip_rect.x {
        let dx = min(in.local_pos.x - in.clip_rect.x, in.clip_rect.z - in.local_pos.x);
        let dy = min(in.local_pos.y - in.clip_rect.y, in.clip_rect.w - in.local_pos.y);
        let cx = clamp(dx / fw.x + 0.5, 0.0, 1.0);
        let cy = clamp(dy / fw.y + 0.5, 0.0, 1.0);
        cov = cov * cx * cy;
    }

    if cov <= 0.0 {
        discard;
    }

    let x0 = in.grad_params.x;
    let x1 = in.grad_params.y;
    var t: f32 = 0.0;
    if abs(x1 - x0) > 1e-5 {
        t = clamp((in.local_pos.x - x0) / (x1 - x0), 0.0, 1.0);
    }

    let lin_a = mix(in.grad_params.z, in.grad_params.w, t);
    if in.mode > 1.5 {
        // Inactive row: premultiplied red for exact Porter-Duff OVER (resolved to straight RGBA).
        let a = lin_a * cov;
        return vec4<f32>(a, 0.0, 0.0, a);
    } else if in.mode > 0.5 {
        // Active row: premultiplied encoded appearance matching timed_scene::encoded().
        let lin_gn = mix(in.glow_params.x, in.glow_params.z, t);
        let lin_gf = mix(in.glow_params.y, in.glow_params.w, t);
        return vec4<f32>(to_srgb(lin_a) * cov, to_srgb(lin_gn) * cov, to_srgb(lin_gf) * cov, cov);
    }
    let a = lin_a * cov;
    return vec4<f32>(a, a, a, a);
}
