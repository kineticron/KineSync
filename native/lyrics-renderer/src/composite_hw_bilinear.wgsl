@group(0) @binding(0) var sharp: texture_2d<f32>;
@group(0) @binding(1) var near: texture_2d<f32>;
@group(0) @binding(2) var far: texture_2d<f32>;
@group(0) @binding(3) var output: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(4) var<uniform> band: vec4<f32>;
@group(0) @binding(5) var overlay: texture_2d<f32>;
@group(0) @binding(6) var<uniform> blur: vec4<f32>;
/* DEV_TUNING_BEGIN */struct LyricTint { foreground: vec4<f32>, glow: vec4<f32> }
@group(0) @binding(7) var<uniform> tint: LyricTint;
/* DEV_TUNING_END */@group(0) @binding(8) var linear_sampler: sampler;
fn linear(c: vec3<f32>) -> vec3<f32> {
    return select(pow((c + 0.055) / 1.055, vec3<f32>(2.4)), c / 12.92, c <= vec3<f32>(0.04045));
}
// Hardware bilinear reconstruction matching composite.wgsl's zero-padded
// quarter-resolution coordinates exactly, including odd sizes and all borders.
fn reconstructed(t: texture_2d<f32>, p: vec2<u32>) -> vec4<f32> {
    let t_size = vec2<f32>(textureDimensions(t));
    let q = (vec2<f32>(p) + 0.5) * 0.25 - 0.5;
    let uv = (q + 0.5) / t_size;
    let wx = clamp(1.0 + q.x, 0.0, 1.0) * clamp(t_size.x - q.x, 0.0, 1.0);
    let wy = clamp(1.0 + q.y, 0.0, 1.0) * clamp(t_size.y - q.y, 0.0, 1.0);
    return textureSampleLevel(t, linear_sampler, uv, 0.0) * (wx * wy);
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
        if (flags & 4u) != 0u && d <= 24.0 * band.w/* DEV_TUNING_BEGIN */ + blur.y/* DEV_TUNING_END */ {
            let glow=clamp(reconstructed(near,gid.xy).g+reconstructed(far,gid.xy).b,0.0,1.0);
            alpha=alpha+glow*(1.0-alpha);
        }
/* DEV_TUNING_BEGIN */        if tint.foreground.a > 0.0 {
            let coverage=color.r;
            let glow_coverage=alpha-coverage;
            color=vec4<f32>(linear(tint.foreground.rgb)*coverage + linear(tint.glow.rgb)*glow_coverage, alpha);
            if tint.glow.a > 0.0 {
                // Quieter voices retain the reveal hue at lower saturation.
                // Row opacity is already encoded before blur and compositing.
                let hue = linear(tint.foreground.rgb);
                let luma = dot(hue, vec3<f32>(0.2126, 0.7152, 0.0722));
                let softness = 0.22 * (1.0 - smoothstep(0.60, 0.85, coverage));
                color = vec4<f32>(mix(hue, vec3<f32>(luma), softness) * alpha, alpha);
            }
        } else {
/* DEV_TUNING_END */        color=vec4<f32>(alpha);
/* DEV_TUNING_BEGIN */        }
/* DEV_TUNING_END */    }
    // Attribution is ordinary RGBA, outside the lyric emission and blur passes.
    let footer = textureLoad(overlay, gid.xy, 0);
    let foreground = vec4<f32>(linear(footer.rgb) * footer.a, footer.a);
    color = foreground + color * (1.0 - foreground.a);
    let edge = min(f32(gid.y), f32(size.y - 1u - gid.y));
    // Fade alpha AND RGB together: no arbitrary left-edge background sample.
    textureStore(output, gid.xy, color * clamp(edge / 30.0, 0.0, 1.0));
}
