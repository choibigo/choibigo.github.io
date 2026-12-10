/* ============================================================
   Viscous fluid backdrop — Stam-style incompressible solver.

   Per frame: splat -> curl -> vorticity -> divergence -> pressure
              -> gradient subtract -> advect velocity -> advect dye.

   The dye starts as the site's colour field and is then transported by the
   velocity field, so the pointer bends individual streams instead of
   warping the whole image at once.
   ============================================================ */

window.initFluidBackdrop = function (canvas, onReady) {

    const gl = canvas.getContext('webgl2', {
        alpha: false, depth: false, stencil: false,
        antialias: false, powerPreference: 'high-performance'
    });
    if (!gl) return null;

    // Float render targets are required for the simulation state.
    const ext = gl.getExtension('EXT_color_buffer_float');
    if (!ext) return null;
    gl.getExtension('OES_texture_float_linear');

    const CONF = {
        SIM_RES: 160,
        DYE_RES: 512,             // the paint itself
        /* Transport is now the only visible channel, so the flow has to
           actually carry the paint: enough force and enough persistence to
           move it, but low curl so it never churns. */
        VEL_DISSIPATION: 0.55,
        DYE_DISSIPATION: 0.0,     // no loss — this is what was dimming it
        PRESSURE: 0.80,
        PRESSURE_ITERATIONS: 18,
        CURL: 4,                  // minimal: curl is what made it chaotic
        SPLAT_RADIUS: 0.0030,
        SPLAT_FORCE: 600,
        /* Slow enough that a stroke stays readable before the paint drifts
           back to its original layout. */
        RESEED: 0.003,
        COORD_RELAX: 0.004,       // how fast the water surface un-distorts
        MAX_STROKE: 0.030,        // caps how hard one frame's stroke can hit
        INTRO_SECONDS: 1.0,       // droplets of paint land until the canvas fills
        /* Smaller drops need more of them to cover the canvas. That is fine
           now that painted ground is masked out — the glare came from
           overlapping repaints, not from the number of drops. */
        DROP_COUNT: 6,
        INK_RADIUS: 0.085,        // logo-click drop; randomised 0.5x .. 1.5x

        /* ---- parting the water (left button held) ----
           The mask is a height, not an on/off flag. The hand stamps a cone
           (peak on its path, zero at PART_RADIUS) and the surface is cut open
           wherever the cone stands above PART_LEVEL, so as the mask sinks the
           shore walks in from both sides and the opening behind the hand
           tapers to a point instead of fading as one piece.

           How high the cone gets is what makes it behave like a hand:
           passing through only reaches PART_SWIPE (a narrow slit that closes
           in about a second), while lingering keeps adding PART_GAIN per
           second up to 1 (a wide round hole that takes a few seconds).

           All of it advances in fixed steps of PART_STEP, however often the
           display refreshes, so the per-step figures below mean the same
           thing at 30, 60 and 144 Hz. */
        PART_RES: 256,            // mask resolution on the short side
        PART_STEP: 1 / 60,        // seconds per mask step
        PART_RADIUS: 0.052,       // cone half-width, in viewport heights
        PART_LEVEL: 0.30,         // height above which the surface is cut open
        PART_SWIPE: 0.56,         // height a moving hand stamps outright
        PART_GAIN: 1.5,           // height per second added under a resting hand
        /* A press eases in: full PART_SWIPE only after this many seconds or
           this much travel (in cone radii), whichever comes first. Time alone
           would leave a quick flick barely open; travel alone would let the
           tremor in a plain click punch a hole. */
        PART_RAMP: 0.22,
        PART_RAMP_TRAVEL: 0.6,
        PART_TAP: 0.24,           // height the press itself lands with: below
                                  // PART_LEVEL, so a dent and a ripple, no hole
        /* Sinking, per second: DECAY + DECAY_K * height. The proportional
           part makes a deep hole start closing briskly and a shallow trace
           linger less. With these: a swipe's slit closes in ~0.9 s, a fully
           opened hole in ~2.2 s, and the last dent is gone ~1.5 s after. */
        PART_DECAY: 0.123,
        PART_DECAY_K: 0.192,
        PART_BLUR: 0.10,          // per-step diffusion: rounds the shore and
                                  // closes small holes sooner
        PART_DRIFT: 0.35,         // share of the current the opening rides on:
                                  // enough to bend the banks, not to carry a
                                  // hole away from the hand that holds it
        PART_PUSH: 0.55,          // sideways shove, as a share of SPLAT_FORCE
        /* The water's return once the hand has left: acceleration up the
           mask's slope, but never past INFLOW_MAX. Uncapped, it kept feeding
           the velocity field for as long as a gap existed. */
        PART_INFLOW: 60,
        PART_INFLOW_MAX: 5,
        PART_SHIFT: 0.020,        // how far paint is squeezed aside at the
                                  // shore, in viewport heights
        /* Displaced water: whatever height the hand adds to the mask is fed
           into a small wave equation as a swell, which leaves the stroke as
           a bow wave and a few ripples. */
        PART_WAVE: 0.80,          // swell per unit of mask raised
        PART_WAVE_C2: 0.20,       // (speed in texels/step)^2; must stay < 0.5
        PART_WAVE_DAMP: 0.972,    // per step
        PART_WAVE_SMOOTH: 0.06,   // per-step smoothing of the swell: removes
                                  // the grid-scale chatter that showed up as
                                  // dashed streaks in the ripples
        PART_SLOSH: 0.012,        // bump raised where the closing shore passes;
                                  // two of them meeting is the seam

        /* ---- music ----
           While the track plays, script.js reduces its spectrum to a few
           numbers and hands them over (setMusic / beat). None of this is
           understanding of the music: it is loudness, where the weight of
           the spectrum sits, and when the kick lands. With the music off
           every one of these inputs is exactly zero and the water is
           computed as it always was. */
        MUSIC_FLOW: 1.2,          // extra drift speed at full bass, as a multiple
                                  // of the water's own pace
        MUSIC_HUE: 0.42,          // radians the palette leans at tone = +-1
                                  // (about 24 degrees: a lean, not a recolour)
        MUSIC_SAT: 0.22,          // extra saturation at full mood
        MUSIC_GLOW: 0.07,         // extra brightness at full mood
        MUSIC_RIPPLE: 0.50,       // swell a full-strength beat raises
        MUSIC_RIPPLE_R: 0.050,    // radius of that bump, in viewport heights
        MUSIC_RIPPLE_LIFE: 2.2    // seconds a beat's ring needs to die away
    };

    /* ---------- program helper ---------- */

    function compile(type, src) {
        const s = gl.createShader(type);
        gl.shaderSource(s, src);
        gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
            console.warn('fluid shader:', gl.getShaderInfoLog(s), src.slice(0, 200));
            return null;
        }
        return s;
    }

    function program(vsSrc, fsSrc) {
        const vs = compile(gl.VERTEX_SHADER, vsSrc);
        const fs = compile(gl.FRAGMENT_SHADER, fsSrc);
        if (!vs || !fs) return null;
        const p = gl.createProgram();
        gl.attachShader(p, vs);
        gl.attachShader(p, fs);
        gl.linkProgram(p);
        if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
            console.warn('fluid link:', gl.getProgramInfoLog(p));
            return null;
        }
        // cache uniform locations by name
        const u = {};
        const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
        for (let i = 0; i < n; i++) {
            const name = gl.getActiveUniform(p, i).name.replace('[0]', '');
            u[name] = gl.getUniformLocation(p, name);
        }
        return { p, u };
    }

    /* ---------- fullscreen triangle ---------- */

    const quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    function blit(target) {
        if (target) {
            gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
            gl.viewport(0, 0, target.w, target.h);
        } else {
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            gl.viewport(0, 0, canvas.width, canvas.height);
        }
        gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    /* ---------- render targets ---------- */

    function makeFBO(w, h, internal, format, type, filter) {
        const tex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, format, type, null);

        const fbo = gl.createFramebuffer();
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
        gl.viewport(0, 0, w, h);
        gl.clear(gl.COLOR_BUFFER_BIT);

        return {
            tex, fbo, w, h,
            texelX: 1 / w, texelY: 1 / h,
            attach(id) {
                gl.activeTexture(gl.TEXTURE0 + id);
                gl.bindTexture(gl.TEXTURE_2D, tex);
                return id;
            }
        };
    }

    function makeDoubleFBO(w, h, internal, format, type, filter) {
        let a = makeFBO(w, h, internal, format, type, filter);
        let b = makeFBO(w, h, internal, format, type, filter);
        return {
            w, h, texelX: a.texelX, texelY: a.texelY,
            get read() { return a; },
            get write() { return b; },
            swap() { const t = a; a = b; b = t; }
        };
    }

    /* ================= shaders ================= */

    const VERT = `#version 300 es
    precision highp float;
    layout(location = 0) in vec2 a_pos;
    out vec2 vUv; out vec2 vL; out vec2 vR; out vec2 vT; out vec2 vB;
    uniform vec2 u_texel;
    void main() {
        vUv = a_pos * 0.5 + 0.5;
        vL = vUv - vec2(u_texel.x, 0.0);
        vR = vUv + vec2(u_texel.x, 0.0);
        vT = vUv + vec2(0.0, u_texel.y);
        vB = vUv - vec2(0.0, u_texel.y);
        gl_Position = vec4(a_pos, 0.0, 1.0);
    }`;

    const HEAD = `#version 300 es
    precision highp float; precision highp sampler2D;
    in vec2 vUv; in vec2 vL; in vec2 vR; in vec2 vT; in vec2 vB;
    out vec4 o;`;

    /* Inject along the segment prev->point so fast strokes stay continuous. */
    const SPLAT = HEAD + `
    uniform sampler2D u_target;
    uniform float u_aspect, u_radius, u_segment;
    uniform vec3  u_color;
    uniform vec2  u_point, u_prev;

    float sdSeg(vec2 p, vec2 a, vec2 b) {
        vec2 pa = p - a, ba = b - a;
        float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-6), 0.0, 1.0);
        return length(pa - ba * h);
    }
    void main() {
        vec2 p = vUv;      p.x *= u_aspect;
        vec2 a = u_prev;   a.x *= u_aspect;
        vec2 b = u_point;  b.x *= u_aspect;
        float d = mix(length(p - b), sdSeg(p, a, b), u_segment);
        float s = exp(-d * d / max(u_radius, 1e-6));
        o = vec4(texture(u_target, vUv).xyz + s * u_color, 1.0);
    }`;

    /* A single point vortex: rotational velocity around a centre, falling off
       as a Gaussian. Superposing several of these with random signs is what
       lets an arbitrary swirl emerge, instead of picking from a few presets. */
    const VORTEX = HEAD + `
    uniform sampler2D u_target;
    uniform vec2  u_center;
    uniform float u_strength, u_radius, u_aspect;
    void main() {
        vec2 p = vUv;       p.x *= u_aspect;
        vec2 c = u_center;  c.x *= u_aspect;
        vec2 d = p - c;
        vec2 rot = vec2(-d.y, d.x) * (u_strength * exp(-dot(d, d) / max(u_radius, 1e-6)));
        o = vec4(texture(u_target, vUv).xy + rot, 0.0, 1.0);
    }`;

    /* The impact itself: shove the surrounding water outward.

       This has to act on the dye directly. An outward push in the velocity
       field is pure divergence, and the pressure solve exists precisely to
       remove that — the splash would be cancelled before it was ever drawn.
       Gathering each pixel from further in moves the paint outward, so a
       crater opens and the displaced paint piles into a rim. */
    const SPLASH = HEAD + `
    uniform sampler2D u_src;
    uniform vec2  u_point;
    uniform float u_radius, u_aspect, u_strength;
    void main() {
        vec2 d = vUv - u_point;
        vec2 s = d * vec2(u_aspect, 1.0);
        float dist = length(s) + 1e-6;

        // Strongest just off centre, fading out — the shape of a real crown.
        float k = dist / u_radius;
        float push = u_strength * k * exp(1.0 - k * k);

        o = texture(u_src, vUv - (d / dist) * push);
    }`;

    /* Damp the velocity inside a patch. A drop landing on water that is
       already moving gets wound into a spiral no matter how little vorticity
       it adds itself, so stilling the water first is what lets it stay a
       droplet. */
    const CALM = HEAD + `
    uniform sampler2D u_target;
    uniform vec2  u_point;
    uniform float u_radius, u_aspect, u_amount;
    void main() {
        vec2 p = vUv;      p.x *= u_aspect;
        vec2 c = u_point;  c.x *= u_aspect;
        float g = exp(-dot(p - c, p - c) / max(u_radius, 1e-6));
        o = vec4(texture(u_target, vUv).xy * (1.0 - u_amount * g), 0.0, 1.0);
    }`;

    /* ---- parting ----------------------------------------------------------
       One pass keeps the whole state, in one texture:
           r  the opening's height   g  swell height   b  swell velocity
       Folding transport, sinking, the hand's stamp and the wave step
       together means a drag costs no more than a refill does. */
    const PART = HEAD + `
    uniform sampler2D u_mask, u_velocity;
    uniform vec2  u_velTexel, u_point, u_prev;
    uniform float u_dt, u_blur, u_decay, u_decayK, u_level;
    uniform float u_stamp, u_amp, u_age, u_gain, u_aspect, u_radius;
    uniform float u_wave, u_c2, u_damp, u_smooth, u_slosh, u_pulseR;
    uniform vec3  u_pulse;          // x, y, strength: a beat landing on the water
    void main() {
        vec3 c = texture(u_mask, vUv).xyz;
        vec2 L = texture(u_mask, vL).xy;
        vec2 R = texture(u_mask, vR).xy;
        vec2 T = texture(u_mask, vT).xy;
        vec2 B = texture(u_mask, vB).xy;

        /* The opening rides the current like the paint does. That is what
           shapes the banks: where the water is moving, the shore is dragged
           and bent with it instead of staying an offset of the stroke. */
        vec2  vel = texture(u_velocity, vUv).xy;
        float m = texture(u_mask, vUv - u_dt * vel * u_velTexel).x;
        m = mix(m, 0.25 * (L.x + R.x + T.x + B.x), u_blur);
        // Clamped at zero so an idle mask is exactly empty and its passes
        // can be skipped.
        m = max(m - u_decay - u_decayK * m, 0.0);

        float raised = 0.0;
        if (u_stamp > 0.5) {
            vec2 p = vUv;      p.x *= u_aspect;
            vec2 a = u_prev;   a.x *= u_aspect;
            vec2 b = u_point;  b.x *= u_aspect;
            vec2 pa = p - a, ba = b - a;
            float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-8), 0.0, 1.0);
            float cone = max(1.0 - length(pa - ba * h) / u_radius, 0.0);

            /* The far end of the segment was passed a frame ago, so stamp it
               already sunk by a frame's worth. Without this every segment
               lands at one height and the taper behind a fast or low-fps
               drag comes out as a staircase, one step per frame. */
            float amp = max(u_amp - u_age * (1.0 - h), 0.0);

            // max for the pass-through part: re-crossing an open gap must not
            // deepen it. Only time spent under the hand accumulates.
            float s = min(max(m, amp * cone) + u_gain * cone, 1.0);
            raised = max(s - m, 0.0);
            m = max(m, s);
        }

        /* Swell: a damped wave equation, fed by the water the hand has just
           pushed out of the way, plus a small bump wherever the returning
           shore passes — the two banks' bumps arrive at the centre line
           together, which is the slosh when the gap shuts. */
        float w  = c.y;
        float around = L.y + R.y + T.y + B.y;
        float wv = (c.z + u_c2 * (around - 4.0 * w)) * u_damp;
        w = (mix(w, 0.25 * around, u_smooth) + wv) * u_damp;
        w += raised * u_wave;
        w += u_slosh * step(u_level, c.x) * step(m, u_level);

        /* A beat: a bump in the swell and nothing else. The opening is not
           touched, so no floor shows — the wave step above turns the bump
           into a ring that spreads and dies, like a drop landing. */
        if (u_pulse.z > 0.0) {
            vec2 d = vUv - u_pulse.xy;
            d.x *= u_aspect;
            float k = max(1.0 - length(d) / u_pulseR, 0.0);
            w += u_pulse.z * k * k;
        }

        o = vec4(m, w, wv, 1.0);
    }`;

    /* What the parting does to the current, in one small pass.

       Jets: shove the water off both sides of the hand — only around the
       segment drawn this frame, never along the whole gap. An outward push
       from a long line is pure divergence and the pressure solve would cancel
       it (see SPLASH); two short opposed jets are not, and what survives is
       water leaving sideways and being drawn in along the channel behind.

       Inflow: accelerate the water up the mask's slope, i.e. into the gap.
       Along a straight stretch the solve cancels most of this too, but the
       gap is a taper with ends, and there it leaves a real current that
       carries paint — and the mask itself — back toward the centre line. */
    const PART_FLOW = HEAD + `
    uniform sampler2D u_target, u_mask;
    uniform float u_aspect, u_radius, u_strength, u_inflow, u_inflowMax;
    uniform vec2  u_point, u_prev, u_normal, u_reach;
    void main() {
        vec2 v = texture(u_target, vUv).xy;

        // Slope in units of the cone's own (about 1 on a fresh bank), capped
        // so a shore sharpened by the current cannot kick harder than that.
        vec2 g = vec2(texture(u_mask, vUv + vec2(u_reach.x, 0.0)).x
                    - texture(u_mask, vUv - vec2(u_reach.x, 0.0)).x,
                      texture(u_mask, vUv + vec2(0.0, u_reach.y)).x
                    - texture(u_mask, vUv - vec2(0.0, u_reach.y)).x)
               * (u_radius / (2.0 * u_reach.y));
        float steep = length(g);
        vec2  into  = g / max(steep, 1e-4);
        float want  = min(steep, 1.0);
        // Tops the inward speed up toward a ceiling rather than adding to it
        // without limit; water already heading in is left alone.
        v += into * min(u_inflow * want, max(u_inflowMax * want - dot(v, into), 0.0));

        if (u_strength > 0.0) {
            vec2 p = vUv;      p.x *= u_aspect;
            vec2 a = u_prev;   a.x *= u_aspect;
            vec2 b = u_point;  b.x *= u_aspect;
            vec2 pa = p - a, ba = b - a;
            float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-8), 0.0, 1.0);
            vec2  q = pa - ba * h;

            // Zero on the centre line, strongest on the banks, gone a little
            // further out: the lobes sit where the water is, not on the floor.
            float r = u_radius * 0.7;
            float s = dot(q, u_normal) / r;
            float lobe = s * exp(0.5 - 0.5 * s * s);
            float along = exp(-dot(q, q) / (6.0 * r * r));
            v += u_normal * (lobe * along * u_strength);
        }
        o = vec4(v, 0.0, 1.0);
    }`;

    /* Semi-Lagrangian transport: walk backwards along the velocity field. */
    const ADVECT = HEAD + `
    uniform sampler2D u_velocity, u_source;
    uniform vec2  u_texelSource;
    uniform float u_dt, u_dissipation;
    void main() {
        vec2 coord = vUv - u_dt * texture(u_velocity, vUv).xy * u_texelSource;
        vec4 result = texture(u_source, coord);
        o = result / (1.0 + u_dissipation * u_dt);
    }`;

    const CURL = HEAD + `
    uniform sampler2D u_velocity;
    void main() {
        float L = texture(u_velocity, vL).y;
        float R = texture(u_velocity, vR).y;
        float T = texture(u_velocity, vT).x;
        float B = texture(u_velocity, vB).x;
        o = vec4(0.5 * ((R - L) - (T - B)), 0.0, 0.0, 1.0);
    }`;

    /* Vorticity confinement — puts back the small eddies the solver damps,
       which is what keeps individual filaments legible. */
    const VORTICITY = HEAD + `
    uniform sampler2D u_velocity, u_curl;
    uniform float u_curlStrength, u_dt;
    void main() {
        float L = texture(u_curl, vL).x;
        float R = texture(u_curl, vR).x;
        float T = texture(u_curl, vT).x;
        float B = texture(u_curl, vB).x;
        float C = texture(u_curl, vUv).x;

        vec2 force = 0.5 * vec2(abs(T) - abs(B), abs(R) - abs(L));
        force /= length(force) + 1e-4;
        force *= u_curlStrength * C;
        force.y *= -1.0;

        vec2 vel = texture(u_velocity, vUv).xy + force * u_dt;
        o = vec4(clamp(vel, -1000.0, 1000.0), 0.0, 1.0);
    }`;

    const DIVERGENCE = HEAD + `
    uniform sampler2D u_velocity;
    void main() {
        float L = texture(u_velocity, vL).x;
        float R = texture(u_velocity, vR).x;
        float T = texture(u_velocity, vT).y;
        float B = texture(u_velocity, vB).y;
        vec2 C = texture(u_velocity, vUv).xy;
        if (vL.x < 0.0) L = -C.x;
        if (vR.x > 1.0) R = -C.x;
        if (vT.y > 1.0) T = -C.y;
        if (vB.y < 0.0) B = -C.y;
        o = vec4(0.5 * (R - L + T - B), 0.0, 0.0, 1.0);
    }`;

    const CLEAR = HEAD + `
    uniform sampler2D u_tex;
    uniform float u_value;
    void main() { o = u_value * texture(u_tex, vUv); }`;

    const PRESSURE = HEAD + `
    uniform sampler2D u_pressure, u_divergence;
    void main() {
        float L = texture(u_pressure, vL).x;
        float R = texture(u_pressure, vR).x;
        float T = texture(u_pressure, vT).x;
        float B = texture(u_pressure, vB).x;
        float div = texture(u_divergence, vUv).x;
        o = vec4((L + R + B + T - div) * 0.25, 0.0, 0.0, 1.0);
    }`;

    const GRADIENT = HEAD + `
    uniform sampler2D u_pressure, u_velocity;
    void main() {
        float L = texture(u_pressure, vL).x;
        float R = texture(u_pressure, vR).x;
        float T = texture(u_pressure, vT).x;
        float B = texture(u_pressure, vB).x;
        vec2 vel = texture(u_velocity, vUv).xy - vec2(R - L, T - B);
        o = vec4(vel, 0.0, 1.0);
    }`;

    /* ---- pigment space ----------------------------------------------------
       The dye is NOT stored as RGB. Advection and reseeding blend texels
       linearly, and linearly averaging two RGB colours desaturates toward
       grey instead of producing a new colour. Instead each texel holds
       (chroma.x, chroma.y, value), where chroma is the hue angle on the
       colour wheel scaled by saturation. Averaging that vector walks the hue
       around the wheel, so two pigments meeting yield the colour between
       them — the way yellow and blue give green. */
    const COLOR_LIB = `
    const float TAU = 6.28318530718;

    vec3 rgb2hsv(vec3 c) {
        vec4 K = vec4(0.0, -1.0 / 3.0, 2.0 / 3.0, -1.0);
        vec4 p = mix(vec4(c.bg, K.wz), vec4(c.gb, K.xy), step(c.b, c.g));
        vec4 q = mix(vec4(p.xyw, c.r), vec4(c.r, p.yzx), step(p.x, c.r));
        float d = q.x - min(q.w, q.y);
        return vec3(abs(q.z + (q.w - q.y) / (6.0 * d + 1e-10)), d / (q.x + 1e-10), q.x);
    }
    vec3 hsv2rgb(vec3 c) {
        vec4 K = vec4(1.0, 2.0 / 3.0, 1.0 / 3.0, 3.0);
        vec3 p = abs(fract(c.xxx + K.xyz) * 6.0 - K.www);
        return c.z * mix(K.xxx, clamp(p - K.xxx, 0.0, 1.0), c.y);
    }
    vec3 rgbToPigment(vec3 rgb) {
        vec3 hsv = rgb2hsv(rgb);
        float a = hsv.x * TAU;
        return vec3(cos(a) * hsv.y, sin(a) * hsv.y, hsv.z);
    }
    vec3 pigmentToRgb(vec3 pig) {
        float s = length(pig.xy);
        float h = atan(pig.y, pig.x) / TAU;
        // Mixing shortens the chroma vector; lift it a little so blends stay
        // colourful rather than sliding toward grey.
        return hsv2rgb(vec3(fract(h + 1.0), clamp(s * 1.18, 0.0, 1.0), pig.z));
    }`;

    /* The paint's original layout: purple left, teal right, magenta low. */
    const BASE = HEAD + COLOR_LIB + `
    void main() {
        vec3 col = vec3(0.014, 0.018, 0.036);
        col += smoothstep(0.80, 0.0, length((vUv - vec2(0.24, 0.30)) * vec2(1.5, 1.0))) * vec3(0.42, 0.06, 0.72);
        col += smoothstep(0.76, 0.0, length((vUv - vec2(0.78, 0.36)) * vec2(1.5, 1.0))) * vec3(0.00, 0.46, 0.60);
        col += smoothstep(0.84, 0.0, length((vUv - vec2(0.52, 0.80)) * vec2(1.5, 1.0))) * vec3(0.50, 0.04, 0.24);
        o = vec4(rgbToPigment(col), 1.0);
    }`;

    /* Loading: the canvas starts empty and droplets of paint land on it,
       each one soft-edged so it reads as ink soaking in rather than a stamp. */
    /* A blot outline. The radius is perturbed by angle; the amplitudes and
       frequencies come in per drop, so drops differ in *shape* and not only
       in rotation. Frequencies must stay whole numbers or the outline does
       not close on itself. */
    const BLOB_LIB = `
    uniform vec2  u_point;
    uniform vec3  u_wobAmp, u_wobFreq;
    uniform float u_radius, u_aspect, u_strength, u_seed, u_soft;

    float blobMask(vec2 uv) {
        vec2 p = uv;       p.x *= u_aspect;
        vec2 c = u_point;  c.x *= u_aspect;

        vec2  d   = p - c;
        float ang = atan(d.y, d.x);
        float wob = sin(ang * u_wobFreq.x + u_seed)         * u_wobAmp.x
                  + sin(ang * u_wobFreq.y - u_seed * 1.7)   * u_wobAmp.y
                  + sin(ang * u_wobFreq.z + u_seed * 2.6)   * u_wobAmp.z;

        float r = u_radius * (1.0 + wob);
        return smoothstep(r, r * u_soft, length(d)) * u_strength;
    }`;

    const DROP = HEAD + BLOB_LIB + `
    uniform sampler2D u_dye, u_base;
    void main() {
        vec3 cur  = texture(u_dye, vUv).xyz;
        vec3 base = texture(u_base, vUv).xyz;

        /* Paint straight to the finished value.

           This used to be gated by how full the pixel already was, which
           capped the intro around 60% of the palette's brightness. The reseed
           pass then took over once loading ended and lifted the whole canvas
           to 100% — the screen visibly brightening a moment after load.

           No gate is needed: mixing toward a fixed target is idempotent, so
           re-covering finished ground changes nothing, and intro drops do not
           stir, so there is no mixed colour for a repaint to undo. */
        o = vec4(mix(cur, base, blobMask(vUv)), 1.0);
    }`;

    /* A single drop of an arbitrary colour. Same uneven outline as the intro
       drops, but it stains toward a given ink rather than the palette — the
       reseed pass then dissolves it back over the next few seconds. */
    const INK = HEAD + COLOR_LIB + BLOB_LIB + `
    uniform sampler2D u_dye;
    uniform vec3 u_ink;
    void main() {
        float m = blobMask(vUv);
        o = vec4(mix(texture(u_dye, vUv).xyz, rgbToPigment(u_ink), m), 1.0);
    }`;

    /* ---- flowing surface coordinates --------------------------------------
       The glass pattern is drawn from a coordinate field that is itself
       carried by the current, exactly like the paint. Transporting the
       coordinates makes the surface stretch and swirl with the water.
       (Offsetting them by the velocity instead would raise a lens under the
       cursor — that was the bulge.) */
    const COORD_INIT = HEAD + `
    void main() { o = vec4(vUv, 0.0, 1.0); }`;

    /* Relax the surface back toward an undistorted grid. */
    const COORD_RELAX = HEAD + `
    uniform sampler2D u_coord;
    uniform float u_amount;
    void main() {
        o = vec4(mix(texture(u_coord, vUv).xy, vUv, u_amount), 0.0, 1.0);
    }`;

    /* Ease the paint a hair back toward its original layout each frame. */
    const RESEED = HEAD + `
    uniform sampler2D u_dye, u_base;
    uniform float u_amount;
    void main() {
        o = vec4(mix(texture(u_dye, vUv).rgb, texture(u_base, vUv).rgb, u_amount), 1.0);
    }`;

    /* The approved refraction backdrop — but the colour now comes from the
       advected dye texture instead of a procedural function, so stirring
       genuinely mixes the pigments rather than displacing a fixed pattern. */
    const DISPLAY = HEAD + COLOR_LIB + `
    uniform sampler2D u_dye, u_coord, u_part;
    uniform vec2  u_res;
    uniform float u_time, u_energy, u_partOn, u_partLevel, u_partRadius, u_partShift;
    uniform float u_tone, u_mood, u_hue, u_sat, u_glow;
    uniform vec2  u_partTexel;

    vec3 paint(vec2 uv) { return pigmentToRgb(texture(u_dye, uv).xyz); }

    float hash(vec2 p) {
        p = fract(p * vec2(123.34, 456.21));
        p += dot(p, p + 45.32);
        return fract(p.x * p.y);
    }
    float noise(vec2 p) {
        vec2 i = floor(p), f = fract(p);
        vec2 u = f * f * (3.0 - 2.0 * f);
        return mix(mix(hash(i),                 hash(i + vec2(1.0, 0.0)), u.x),
                   mix(hash(i + vec2(0.0,1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
    }
    float fbm(vec2 p) {
        float v = 0.0, a = 0.5;
        mat2 rot = mat2(0.80, 0.60, -0.60, 0.80);
        for (int i = 0; i < 5; i++) { v += a * noise(p); p = rot * p * 2.02; a *= 0.5; }
        return v;
    }
    float glassHeight(vec2 p, float t) {
        vec2 q = vec2(fbm(p + vec2(0.0, t * 0.12)),
                      fbm(p + vec2(3.7, 1.3) - t * 0.09));
        vec2 r = vec2(fbm(p + 2.4 * q + vec2(1.7, 9.2) + t * 0.10),
                      fbm(p + 2.4 * q + vec2(8.3, 2.8) - t * 0.07));
        return fbm(p + 2.6 * r);
    }
    void main() {
        /* vUv and the original gl_FragCoord-based uv are both bottom-up. */
        vec2 uv = vUv;
        float m = min(u_res.x, u_res.y);
        vec2 p  = (vUv - 0.5) * (u_res / m);
        float t = u_time * 0.09;

        /* Draw the surface from coordinates the current has carried, so the
           water stretches and swirls where it was stirred. This is transport,
           not a local offset, so no lens forms under the cursor. */
        /* ---- parted water, part 1: what it does to the water ---------------
           Everything about the parting sits behind u_partOn. It is a uniform,
           so while no gap exists the page pays a predictable branch and no
           texture taps, and the water is computed exactly as it always was.

           pm.x is the opening's height, pm.y the swell. Their slopes are
           taken across a few mask texels: the mask is coarser than the
           screen, and a tight difference would show its grid in the
           highlights. */
        vec3 pm = vec3(0.0);
        vec2 pg = vec2(0.0), wg = vec2(0.0);
        if (u_partOn > 0.0) {
            pm = texture(u_part, vUv).xyz;
            vec2 pl = texture(u_part, vUv - vec2(u_partTexel.x, 0.0)).xy;
            vec2 pr = texture(u_part, vUv + vec2(u_partTexel.x, 0.0)).xy;
            vec2 pb = texture(u_part, vUv - vec2(0.0, u_partTexel.y)).xy;
            vec2 pt = texture(u_part, vUv + vec2(0.0, u_partTexel.y)).xy;
            // Mask texels are square on screen, so one scale serves both axes.
            // In units of the cone's own slope: |pg| is about 1 on a bank.
            float k = u_partRadius / (2.0 * u_partTexel.y);
            pg = vec2(pr.x - pl.x, pt.x - pb.x) * k;
            wg = vec2(pr.y - pl.y, pt.y - pb.y) * k;

            /* The water that used to be in the gap is squeezed against the
               banks: look the paint and the surface up from nearer the centre
               line, the more so the closer to the shore. It is tied to the
               mask, so as the gap sinks shut the same paint is carried back
               in. Scaled by the height so it fades to nothing at the cone's
               foot rather than ending in a crease. */
            vec2 squeeze = pg / max(1.0, length(pg)) * (min(pm.x, u_partLevel) * u_partShift / u_partLevel);
            uv += squeeze * vec2(u_res.y / u_res.x, 1.0);
        }

        vec2 fuv = texture(u_coord, uv).xy;
        vec2 sp  = (fuv - 0.5) * (u_res / m) * 1.7;

        float e  = 2.0 / m;
        float h  = glassHeight(sp, t);
        float hx = glassHeight(sp + vec2(e, 0.0), t);
        float hy = glassHeight(sp + vec2(0.0, e), t);

        vec3 n = normalize(vec3(-(hx - h) / e * 0.05, -(hy - h) / e * 0.05, 1.0));

        /* The sheet has a shape now, so tilt its normal. The water that left
           the gap stands beside it as a ridge: rising from undisturbed water
           to a crest, then rolling over and down to the shore. On top of
           that comes the travelling swell. The refraction, glint and fresnel
           below then light the displaced water without any help — which is
           what makes it read as volume and not as a tint or an outline. */
        float ridge = 0.0;
        if (u_partOn > 0.0) {
            float s = pm.x / u_partLevel;                  // 0 open water .. 1 shore
            ridge = sin(3.14159 * min(s, 1.0)) * smoothstep(0.0, 0.25, s);
            // Slope of that profile toward the gap: up, over the crest, down,
            // and past the shore simply down the cut face.
            float slope = (s < 1.0 ? cos(3.14159 * s) : -1.0) * smoothstep(0.0, 0.25, s);
            // Taller where the swell says water has just been pushed.
            float tall = 0.14 + 0.22 * clamp(pm.y * 4.0, 0.0, 1.0);
            n = normalize(vec3(n.xy - pg / max(1.0, length(pg)) * slope * tall
                                    - clamp(wg, -1.5, 1.5) * u_partOn * 0.60, n.z));
        }

        /* Refract the paint, with per-channel dispersion. Each tap has to be
           decoded out of pigment space before its channel is taken. */
        vec2 off = n.xy * (0.17 + u_energy * 0.06);
        vec3 col;
        col.r = paint(uv + off * 1.00).r;
        col.g = paint(uv + off * 1.11).g;
        col.b = paint(uv + off * 1.24).b;

        vec3 L = normalize(vec3(0.45, 0.80, 0.70));
        col += pow(max(dot(n, L), 0.0), 40.0) * 0.42;
        col += pow(1.0 - n.z, 2.2) * vec3(0.34, 0.42, 0.62) * 0.62;
        col += pow(abs(sin(h * 9.0 + t * 1.5)), 12.0)
             * vec3(0.52, 0.60, 0.86) * (0.26 + u_energy * 0.3);

        float vig = 1.0 - 0.315 * pow(length(p) * 0.78, 2.0);
        col = pow(max(col * vig, 0.0), vec3(0.88));

        /* ---- music -----------------------------------------------------
           The palette leans with the track: toward the warm side when the
           spectrum sits low, toward the cool side when it brightens (a
           rotation about the grey axis, so light and dark are untouched),
           and the paint deepens a little as the track builds. Behind a
           branch on its own inputs, which are exactly zero without music. */
        if (u_tone != 0.0 || u_mood > 0.0) {
            float a  = u_tone * u_hue;
            float ca = cos(a), sa = sin(a);
            vec3  k  = vec3(0.57735);
            col = col * ca + cross(k, col) * sa + k * dot(k, col) * (1.0 - ca);
            float lum = dot(col, vec3(0.299, 0.587, 0.114));
            col = max(mix(vec3(lum), col, 1.0 + u_sat * u_mood) * (1.0 + u_glow * u_mood), 0.0);
        }

        /* ---- parted water, part 2: the gap itself --------------------------
           Composited after the water is completely finished (lighting, music
           energy, vignette, gamma), so none of that can wash the bed out and
           its colour is the colour written below. */
        if (u_partOn > 0.0) {
            /* Piled-up water is thicker paint: a little richer along the
               ridge and where the swell stands, thinner in its troughs. Kept
               modest — the shape is carried by the lighting above, and more
               here turns the closing seam into a patch of fog. */
            col *= 1.0 + (clamp(pm.y, -0.25, 0.60) * 0.45 + ridge * 0.10) * u_partOn;

            /* Let the surface lap at the shore. Smooth, screen-anchored
               noise on purpose: the refraction offset and the flow-carried
               coordinates both have creases in them, and feeding either into
               a threshold combs the edge into bristles. The current already
               bends the mask itself; this only keeps the edge breathing —
               and gently, or it pinches a thin closing tail into beads.
               Faded out with the mask, so it can shift an existing shore but
               never conjure one on undisturbed water. */
            float lap = (noise(p * 9.0 + vec2(t * 2.2, -t * 1.7)) * 0.62
                       + noise(p * 23.0 - vec2(t * 2.9, t * 2.3)) * 0.38 - 0.5)
                      * 0.10 * smoothstep(0.0, 0.25, pm.x);
            float ph = pm.x + lap;

            /* One more tap, a short way toward the light: does a bank of
               water stand between this bit of the bed and the light? */
            vec2  toL = normalize(L.xy) * (u_partRadius * 0.34) * vec2(u_res.y / u_res.x, 1.0);
            float phL = texture(u_part, vUv + toL).x + lap;

            /* Kept close to the surface edge: the strip between the two is
               the water's cut face, and a wide one fills a narrow slit with
               darkened water instead of bed. */
            float foot = u_partLevel + 0.05;       // where the bank meets the bed
            float aa   = clamp(fwidth(ph), 0.008, 0.05);
            float wet  = smoothstep(u_partLevel - aa, u_partLevel + aa, ph);   // past the surface edge
            float bare = smoothstep(foot - aa, foot + aa, ph);                 // actual bed

            // 1 where the bank's cut face is turned to the light, 0 where it
            // is turned away. pg points into the gap, as that face does.
            float facing = clamp(0.5 + 0.8 * dot(pg, normalize(L.xy)), 0.0, 1.0);

            /* The bed: midnight indigo. Dark enough that the paint still
               reads as the bright thing lying on top of it, coloured enough
               to belong to the scene instead of punching a hole in it. */
            vec3 bed = vec3(0.098, 0.106, 0.290);                    // #191b4a

            /* The bed takes on the colour of its part of the scene: violet
               on the left, bluer toward the teal, warmer up in the magenta.
               This is the paint's resting layout written out as a fixed
               gradient, NOT a tap of the paint itself. Anything sampled from
               the moving water (its colour, its bands, its glint) keeps
               swirling inside the opening, and the eye then reads the gap as
               a dark film lying on top of the water instead of a hole
               through it. Nothing on the bed may move with the surface. */
            vec3 hue = smoothstep(0.62, 0.0, length((vUv - vec2(0.24, 0.30)) * vec2(1.5, 1.0))) * vec3(0.42, 0.06, 0.72)
                     + smoothstep(0.58, 0.0, length((vUv - vec2(0.78, 0.36)) * vec2(1.5, 1.0))) * vec3(0.00, 0.46, 0.60)
                     + smoothstep(0.66, 0.0, length((vUv - vec2(0.52, 0.80)) * vec2(1.5, 1.0))) * vec3(0.50, 0.04, 0.24);
            bed = bed * 0.90 + hue * 0.17;

            // Gentle mottling, anchored to the screen: the bed must stay put
            // while the water above it moves.
            float slab = noise(p * 5.0 + 11.0) * 0.65 + noise(p * 14.0) * 0.35;
            bed *= 0.86 + 0.28 * slab;

            /* Depth: lightest out in the middle of a wide opening, a contact
               shadow hugging the foot of both banks, and the longer shadow
               thrown by the bank on the light's side. */
            float contact = smoothstep(foot, foot + 0.14, ph);
            float thrown  = smoothstep(foot - 0.06, foot + 0.24, phL);
            bed *= 0.86 + 0.26 * smoothstep(foot + 0.10, foot + 0.55, ph);
            bed *= (0.48 + 0.52 * contact) * (0.66 + 0.34 * thrown);
            // Only part of the vignette: in the dark corners the water falls
            // to near black, and the bed must not vanish into it.
            bed *= mix(1.0, vig, 0.55);
            // Fine grain, so the dark gradient does not band.
            bed += (hash(gl_FragCoord.xy) - 0.5) * 0.008;

            /* Depth on the water: the cut face of the sheet. Between the
               surface edge and the bed you look into the water's side —
               its own colour, deep and unlit, brighter on the bank that
               faces the light. This strip is what gives the sheet a
               thickness. */
            float drop = smoothstep(u_partLevel, foot, ph);          // 0 top .. 1 foot
            /* Mostly the bed's own colour in shadow, with only a trace of
               the paint above: a darkened copy of the water here would show
               its ripples still running under the dark. */
            vec3  bank = mix(bed * mix(0.55, 1.05, facing), col * mix(0.20, 0.55, facing), 0.22 * (1.0 - drop));

            /* A meniscus along the top edge, catching the light hardest on
               the bank turned away from it, where the lip curls over. Thin,
               so that when the gap shuts the two lips meet as a brief seam
               and are gone a fraction of a second later. */
            float lip = smoothstep(u_partLevel - 0.07, u_partLevel, ph) * (1.0 - wet);
            col += vec3(0.70, 0.78, 0.97) * lip * lip * (0.14 + 0.40 * (1.0 - facing));

            col = mix(col, bank, wet);
            col = mix(col, bed, bare);
        }

        o = vec4(col, 1.0);
    }`;

    /* ================= simulation ================= */

    const progs = {
        splat:      program(VERT, SPLAT),
        part:       program(VERT, PART),
        partFlow:   program(VERT, PART_FLOW),
        advect:     program(VERT, ADVECT),
        curl:       program(VERT, CURL),
        vorticity:  program(VERT, VORTICITY),
        divergence: program(VERT, DIVERGENCE),
        clear:      program(VERT, CLEAR),
        pressure:   program(VERT, PRESSURE),
        gradient:   program(VERT, GRADIENT),
        base:       program(VERT, BASE),
        reseed:     program(VERT, RESEED),
        drop:       program(VERT, DROP),
        ink:        program(VERT, INK),
        vortex:     program(VERT, VORTEX),
        calm:       program(VERT, CALM),
        splash:     program(VERT, SPLASH),
        coordInit:  program(VERT, COORD_INIT),
        coordRelax: program(VERT, COORD_RELAX),
        display:    program(VERT, DISPLAY)
    };
    for (const k in progs) if (!progs[k]) return null;

    const RG = [gl.RG16F, gl.RG, gl.HALF_FLOAT];
    const R  = [gl.R16F, gl.RED, gl.HALF_FLOAT];
    const RGBA = [gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT];

    let dye, baseFBO, coord, velocity, divergenceFBO, curlFBO, pressure, partMask;
    let introDone = false;
    let dropped = 0;

    /* The parting stroke. x/y is where the pointer is, px/py where the mask
       was last stamped — kept apart from ptr's own pair because the stir
       consumes that one on its own schedule. life is the seconds left until
       the mask is certain to be empty again. */
    /* What the music is doing, as script.js last reported it; and the next
       beat waiting to land. flow is extra time the drift has been run on by. */
    const music = { low: 0, tone: 0, mood: 0, flow: 0 };
    const pulse = { x: 0.5, y: 0.5, amp: 0 };

    const part = { on: false, x: 0.5, y: 0.5, px: 0.5, py: 0.5, life: 0, held: 0, travel: 0, acc: 0 };

    /* Seconds from a full-height mask to an empty one (the sinking law
       integrated), plus time for the swell to die away. Blurring and
       transport can only lower a peak, so once this long has passed since
       the last stamp nothing is left and the passes stop. */
    const PART_LIFE = Math.log((CONF.PART_DECAY + CONF.PART_DECAY_K) / CONF.PART_DECAY)
                    / CONF.PART_DECAY_K + 1.4;

    /* Where the drops land.

       A jittered grid still reads as a grid — the eye finds the rows, and the
       seams between filled patches line up. Best-candidate sampling instead
       picks, for each new drop, whichever of several random tries sits
       furthest from everything placed so far. The result covers as evenly as
       a grid but has no lattice in it.

       Arrival times are jittered too, so drops do not tick down like a metre. */
    const dropPlan = (() => {
        const n = CONF.DROP_COUNT;
        const ar = canvas.width / canvas.height || 1.6;
        const pts = [];

        for (let i = 0; i < n; i++) {
            let best = null;
            let bestDist = -1;
            for (let t = 0; t < 14; t++) {
                const c = { x: Math.random(), y: Math.random() };
                let d = Infinity;
                for (const p of pts) {
                    const dx = (c.x - p.x) * ar;
                    const dy = c.y - p.y;
                    d = Math.min(d, dx * dx + dy * dy);
                }
                if (!pts.length || d > bestDist) { bestDist = d; best = c; }
            }
            pts.push(best);
        }

        return pts.map((p, i) => ({
            x: p.x,
            y: p.y,
            at: Math.min(0.999, (i + (Math.random() - 0.5) * 0.7) / n)
        })).sort((a, b) => a.at - b.at);
    })();
    let simW, simH, dyeW, dyeH;

    function use(prog, texelX, texelY) {
        gl.useProgram(prog.p);
        if (prog.u.u_texel) gl.uniform2f(prog.u.u_texel, texelX, texelY);
        return prog.u;
    }

    function buildTargets() {
        // A viewport can momentarily report zero during a resize; a degenerate
        // aspect ratio there would create zero-size, incomplete framebuffers.
        let ar = canvas.width / canvas.height;
        if (!isFinite(ar) || ar <= 0) ar = 1;

        const px = v => Math.max(2, Math.round(v));
        simW = px(CONF.SIM_RES * (ar > 1 ? ar : 1));
        simH = px(CONF.SIM_RES * (ar > 1 ? 1 : 1 / ar));
        dyeW = px(CONF.DYE_RES * (ar > 1 ? ar : 1));
        dyeH = px(CONF.DYE_RES * (ar > 1 ? 1 : 1 / ar));

        const lin = gl.LINEAR;
        dye      = makeDoubleFBO(dyeW, dyeH, ...RGBA, lin);
        baseFBO  = makeFBO(dyeW, dyeH, ...RGBA, lin);
        velocity = makeDoubleFBO(simW, simH, ...RG, lin);
        pressure = makeDoubleFBO(simW, simH, ...R, gl.NEAREST);
        divergenceFBO = makeFBO(simW, simH, ...R, gl.NEAREST);
        curlFBO       = makeFBO(simW, simH, ...R, gl.NEAREST);

        coord = makeDoubleFBO(dyeW, dyeH, ...RG, lin);

        // Starts cleared, i.e. no gap. A resize therefore drops any gap that
        // was open, which is why part.life is zeroed alongside.
        partMask = makeDoubleFBO(px(CONF.PART_RES * (ar > 1 ? ar : 1)),
                                 px(CONF.PART_RES * (ar > 1 ? 1 : 1 / ar)), ...RGBA, lin);
        part.life = 0;

        // Paint the original layout into the reference target.
        use(progs.base, 1 / dyeW, 1 / dyeH);
        blit(baseFBO);

        // On first load the dye stays empty so the intro can fill it. On a
        // later rebuild (a resize) it is seeded full — no replaying the intro.
        if (introDone) {
            use(progs.base, 1 / dyeW, 1 / dyeH);
            blit(dye.write);
            dye.swap();
        }

        // The surface starts as an undistorted grid.
        use(progs.coordInit, 1 / dyeW, 1 / dyeH);
        blit(coord.write);
        coord.swap();
    }

    function disposeTargets() {
        [dye, coord, velocity, pressure, partMask].forEach(d => {
            if (!d) return;
            [d.read, d.write].forEach(f => { gl.deleteTexture(f.tex); gl.deleteFramebuffer(f.fbo); });
        });
        [divergenceFBO, curlFBO, baseFBO].forEach(f => {
            if (!f) return;
            gl.deleteTexture(f.tex);
            gl.deleteFramebuffer(f.fbo);
        });
    }

    const pick = a => a[Math.floor(Math.random() * a.length)];

    /* One drop's outline: phase, edge softness, and the wobble that gives it
       its shape. Whole-number frequencies keep the outline closed. */
    function randomBlob() {
        return {
            seed: Math.random() * 20,
            soft: 0.20 + Math.random() * 0.34,
            freq: [pick([2, 3]), pick([3, 4, 5]), pick([5, 6, 7, 8])],
            amp: [0.05 + Math.random() * 0.15,
                  0.03 + Math.random() * 0.09,
                  0.02 + Math.random() * 0.06]
        };
    }

    /* A water drop, not an ink blot: mostly round, with one gentle bulge so it
       still looks hand-made rather than stamped. Keeping the high-frequency
       terms near zero is what makes it read as a droplet. */
    function dropletBlob() {
        return {
            seed: Math.random() * 20,
            soft: 0.42 + Math.random() * 0.22,
            freq: [pick([1, 2]), 3, 5],
            amp: [0.05 + Math.random() * 0.09, 0.010 + Math.random() * 0.020, 0.006]
        };
    }

    function setBlob(u, b, x, y, r, strength) {
        gl.uniform2f(u.u_point, x, y);
        gl.uniform1f(u.u_radius, r);
        gl.uniform1f(u.u_aspect, canvas.width / canvas.height);
        gl.uniform1f(u.u_strength, strength);
        gl.uniform1f(u.u_seed, b.seed);
        gl.uniform1f(u.u_soft, b.soft);
        gl.uniform3f(u.u_wobFreq, b.freq[0], b.freq[1], b.freq[2]);
        gl.uniform3f(u.u_wobAmp, b.amp[0], b.amp[1], b.amp[2]);
    }

    /* The disturbance a landing drop leaves.

       A straight jet always rolls up into a counter-rotating PAIR, so
       randomising only its direction and strength still yields the same
       two-sided shape every time. Real variety needs different force
       *arrangements*, so pick between four: a jet, a one-way vortex, a
       radial burst, and a shear band. */
    const TAU = Math.PI * 2;

    function calm(cx, cy, radius, amount) {
        const u = use(progs.calm, velocity.texelX, velocity.texelY);
        gl.uniform1i(u.u_target, velocity.read.attach(0));
        gl.uniform2f(u.u_point, cx, cy);
        gl.uniform1f(u.u_radius, radius);
        gl.uniform1f(u.u_amount, amount);
        gl.uniform1f(u.u_aspect, canvas.width / canvas.height);
        blit(velocity.write);
        velocity.swap();
    }

    function vortex(cx, cy, radius, strength) {
        const u = use(progs.vortex, velocity.texelX, velocity.texelY);
        gl.uniform1i(u.u_target, velocity.read.attach(0));
        gl.uniform2f(u.u_center, cx, cy);
        gl.uniform1f(u.u_radius, radius);
        gl.uniform1f(u.u_strength, strength);
        gl.uniform1f(u.u_aspect, canvas.width / canvas.height);
        blit(velocity.write);
        velocity.swap();
    }

    /* Scatter point vortices with random count, placement, size, strength and
       spin, then let the solver resolve the superposition. The shape is not
       chosen — it emerges — so this samples a continuous space of swirls
       rather than a handful of presets: sometimes one clean spiral, sometimes
       a counter-rotating pair, a chain, or something with no name. */
    function swirl(x, y, spread) {
        const ar = canvas.width / canvas.height;

        // Anywhere from a single eye to a crowded cluster.
        const n = 1 + Math.floor(Math.random() * 9);

        // Each drop gets its own spin bias: near 0 or 1 the vortices nearly all
        // turn the same way and merge into one big swirl; near 0.5 they fight
        // and break into pairs and chains.
        const bias = Math.random();

        // How far the cluster spreads varies per drop as well.
        const reach = spread * (0.6 + Math.random() * 2.4);

        for (let i = 0; i < n; i++) {
            const th = Math.random() * TAU;
            const off = Math.random() * reach;
            const cx = x + Math.cos(th) * off / ar;
            const cy = y + Math.sin(th) * off;

            // random() squared skews small, so most are tight with the
            // occasional wide one — more varied than a flat range.
            const rad = 0.0005 + Math.random() * Math.random() * 0.0130;
            const str = 180 + Math.random() * Math.random() * 3200;
            vortex(cx, cy, rad, str * (Math.random() < bias ? 1 : -1));
        }

        // Often a drift too, so the whole thing travels while it turns.
        if (Math.random() < 0.55) {
            const a = Math.random() * TAU;
            const f = 30 + Math.random() * 150;
            splat(x, y, x, y, Math.cos(a) * f, Math.sin(a) * f,
                  0.0015 + Math.random() * 0.0055, 0.0);
        }
    }

    /* Push the water along prev -> point. No pigment is added: the pointer
       only stirs the paint that is already there. */
    function splat(x, y, px, py, dx, dy, radius, segment) {
        const u = use(progs.splat, velocity.texelX, velocity.texelY);
        gl.uniform1i(u.u_target, velocity.read.attach(0));
        gl.uniform1f(u.u_aspect, canvas.width / canvas.height);
        gl.uniform2f(u.u_point, x, y);
        gl.uniform2f(u.u_prev, px, py);
        gl.uniform1f(u.u_segment, segment);
        gl.uniform1f(u.u_radius, radius);
        gl.uniform3f(u.u_color, dx, dy, 0.0);
        blit(velocity.write);
        velocity.swap();
    }

    /* Upkeep of the parted gap: normally one mask pass and one small velocity
       pass per frame while a gap exists, and nothing at all once it has
       closed.

       The mask advances in fixed steps. Its wave equation moves a set
       distance per step and its gain and decay are per step too, so tying
       steps to frames made ripples run twice as fast, and a held hole open
       differently, on a 120 Hz display. A slow display takes several steps
       in a frame; a fast one skips the frames that owe none. */
    function partStep(wall) {
        const stamping = part.on && accepting && introDone;
        if (!stamping && part.life <= 0) return;

        const h = CONF.PART_STEP;
        part.acc += wall;
        let steps = Math.floor(part.acc / h);
        if (steps < 1) return;
        // After a stall, drop the backlog rather than replaying all of it.
        if (steps > 6) { steps = 6; part.acc = 0; }
        else part.acc -= steps * h;
        const span = steps * h;

        const ar = canvas.width / canvas.height;
        const sx = (part.x - part.px) * ar;
        const sy = part.y - part.py;
        const len = Math.hypot(sx, sy);
        const moved = stamping && len > 1e-5;

        let amp = 0;
        let gain = 0;
        let tap = 0;
        if (stamping) {
            /* Time under the hand is what accumulates, and a hand crossing a
               long segment spends only a fraction of the time over any one
               point of it. Crediting all of it to the whole segment beads a
               fast swipe at every joint, where two segments' round ends
               overlap. */
            gain = CONF.PART_GAIN * h / (1 + len / CONF.PART_RADIUS);
            // The touch-down itself.
            if (part.held === 0) tap = CONF.PART_TAP;
            part.held += span;
            part.travel += len;
            // Only a hand that is travelling stamps outright; one at rest
            // opens the water gradually through PART_GAIN.
            if (moved) {
                amp = CONF.PART_SWIPE * Math.min(1,
                    part.held / CONF.PART_RAMP
                    + part.travel / (CONF.PART_RADIUS * CONF.PART_RAMP_TRAVEL));
            }
        }

        let u = use(progs.part, partMask.texelX, partMask.texelY);
        gl.uniform2f(u.u_velTexel, velocity.texelX, velocity.texelY);
        gl.uniform1f(u.u_dt, h * CONF.PART_DRIFT);
        gl.uniform1f(u.u_blur, CONF.PART_BLUR);
        gl.uniform1f(u.u_decay, CONF.PART_DECAY * h);
        gl.uniform1f(u.u_decayK, CONF.PART_DECAY_K * h);
        gl.uniform1f(u.u_level, CONF.PART_LEVEL);
        gl.uniform1f(u.u_stamp, stamping ? 1 : 0);
        gl.uniform1f(u.u_aspect, ar);
        gl.uniform1f(u.u_radius, CONF.PART_RADIUS);
        gl.uniform2f(u.u_point, part.x, part.y);
        gl.uniform1f(u.u_wave, CONF.PART_WAVE);
        gl.uniform1f(u.u_c2, CONF.PART_WAVE_C2);
        gl.uniform1f(u.u_damp, CONF.PART_WAVE_DAMP);
        gl.uniform1f(u.u_smooth, CONF.PART_WAVE_SMOOTH);
        gl.uniform1f(u.u_slosh, CONF.PART_SLOSH);
        gl.uniform1f(u.u_pulseR, CONF.MUSIC_RIPPLE_R);
        gl.uniform1i(u.u_velocity, velocity.read.attach(1));
        for (let i = 0; i < steps; i++) {
            /* The stroke is laid down once, in the first step, already aged
               along its length by the whole span it covers. Any further
               steps this frame find the hand where it now is, so they only
               add its resting gain there. */
            const first = i === 0;
            gl.uniform1i(u.u_mask, partMask.read.attach(0));
            gl.uniform1f(u.u_amp, first ? amp : 0);
            gl.uniform1f(u.u_age, first ? (CONF.PART_DECAY + CONF.PART_DECAY_K * amp) * span : 0);
            gl.uniform1f(u.u_gain, gain + (first ? tap : 0));
            gl.uniform3f(u.u_pulse, pulse.x, pulse.y, first ? pulse.amp : 0);
            if (first) gl.uniform2f(u.u_prev, part.px, part.py);
            else gl.uniform2f(u.u_prev, part.x, part.y);
            blit(partMask.write);
            partMask.swap();
        }
        pulse.amp = 0;

        u = use(progs.partFlow, velocity.texelX, velocity.texelY);
        gl.uniform1i(u.u_target, velocity.read.attach(0));
        gl.uniform1i(u.u_mask, partMask.read.attach(1));
        gl.uniform1f(u.u_aspect, ar);
        gl.uniform1f(u.u_radius, CONF.PART_RADIUS);
        // The slope is read across three mask texels: the velocity grid is
        // coarser than the mask, and a narrower reach would alias.
        gl.uniform2f(u.u_reach, partMask.texelX * 1.5, partMask.texelY * 1.5);
        /* No inflow while the hand is in the water. It is the hand that
           holds the gap open; pulling the water in against it only winds up
           the current around a hole that is not allowed to close, and that
           current then drags the hole out of shape. */
        gl.uniform1f(u.u_inflow, stamping ? 0 : CONF.PART_INFLOW * span);
        gl.uniform1f(u.u_inflowMax, CONF.PART_INFLOW_MAX);
        /* The shove follows the stroke, under the same per-frame cap as the
           stir, so a hard flick parts the water no more violently than a
           firm drag — no shockwave. A hand held still pushes nothing. */
        gl.uniform1f(u.u_strength, moved
            ? Math.min(len, CONF.MAX_STROKE) * CONF.SPLAT_FORCE * CONF.PART_PUSH : 0);
        gl.uniform2f(u.u_point, part.x, part.y);
        gl.uniform2f(u.u_prev, part.px, part.py);
        if (moved) gl.uniform2f(u.u_normal, -sy / len, sx / len);
        else gl.uniform2f(u.u_normal, 0, 0);
        blit(velocity.write);
        velocity.swap();

        if (stamping) {
            part.life = PART_LIFE;
            part.px = part.x;
            part.py = part.y;
            return;
        }

        part.life -= span;
        if (part.life <= 0) {
            /* The opening is exactly zero by now but the swell only ever
               approaches it. Wipe both sides, or the leftover would flash
               back into view the next time a gap opens. */
            gl.bindFramebuffer(gl.FRAMEBUFFER, partMask.read.fbo);
            gl.clear(gl.COLOR_BUFFER_BIT);
            gl.bindFramebuffer(gl.FRAMEBUFFER, partMask.write.fbo);
            gl.clear(gl.COLOR_BUFFER_BIT);
            part.acc = 0;
        }
    }

    function step(dt) {
        gl.disable(gl.BLEND);

        let u = use(progs.curl, velocity.texelX, velocity.texelY);
        gl.uniform1i(u.u_velocity, velocity.read.attach(0));
        blit(curlFBO);

        u = use(progs.vorticity, velocity.texelX, velocity.texelY);
        gl.uniform1i(u.u_velocity, velocity.read.attach(0));
        gl.uniform1i(u.u_curl, curlFBO.attach(1));
        gl.uniform1f(u.u_curlStrength, CONF.CURL);
        gl.uniform1f(u.u_dt, dt);
        blit(velocity.write);
        velocity.swap();

        u = use(progs.divergence, velocity.texelX, velocity.texelY);
        gl.uniform1i(u.u_velocity, velocity.read.attach(0));
        blit(divergenceFBO);

        u = use(progs.clear, pressure.texelX, pressure.texelY);
        gl.uniform1i(u.u_tex, pressure.read.attach(0));
        gl.uniform1f(u.u_value, CONF.PRESSURE);
        blit(pressure.write);
        pressure.swap();

        u = use(progs.pressure, pressure.texelX, pressure.texelY);
        gl.uniform1i(u.u_divergence, divergenceFBO.attach(0));
        for (let i = 0; i < CONF.PRESSURE_ITERATIONS; i++) {
            gl.uniform1i(u.u_pressure, pressure.read.attach(1));
            blit(pressure.write);
            pressure.swap();
        }

        u = use(progs.gradient, velocity.texelX, velocity.texelY);
        gl.uniform1i(u.u_pressure, pressure.read.attach(0));
        gl.uniform1i(u.u_velocity, velocity.read.attach(1));
        blit(velocity.write);
        velocity.swap();

        // Advect velocity by itself, then the dye by the velocity field.
        u = use(progs.advect, velocity.texelX, velocity.texelY);
        gl.uniform2f(u.u_texelSource, velocity.texelX, velocity.texelY);
        gl.uniform1f(u.u_dt, dt);
        gl.uniform1i(u.u_velocity, velocity.read.attach(0));
        gl.uniform1i(u.u_source, velocity.read.attach(0));
        gl.uniform1f(u.u_dissipation, CONF.VEL_DISSIPATION);
        blit(velocity.write);
        velocity.swap();

        // Carry the paint along the flow. This is the mixing: pigment that
        // lands on another colour stays there.
        u = use(progs.advect, dye.texelX, dye.texelY);
        gl.uniform2f(u.u_texelSource, velocity.texelX, velocity.texelY);
        gl.uniform1f(u.u_dt, dt);
        gl.uniform1i(u.u_velocity, velocity.read.attach(0));
        gl.uniform1i(u.u_source, dye.read.attach(1));
        gl.uniform1f(u.u_dissipation, CONF.DYE_DISSIPATION);
        blit(dye.write);
        dye.swap();

        // Skipped during the intro, or it would flood the empty canvas at once.
        if (introDone) {
            u = use(progs.reseed, dye.texelX, dye.texelY);
            gl.uniform1i(u.u_dye, dye.read.attach(0));
            gl.uniform1i(u.u_base, baseFBO.attach(1));
            gl.uniform1f(u.u_amount, CONF.RESEED);
            blit(dye.write);
            dye.swap();
        }

        // Carry the surface coordinates along the same current, so the water
        // itself stretches and swirls rather than only the pigment.
        u = use(progs.advect, coord.texelX, coord.texelY);
        gl.uniform2f(u.u_texelSource, velocity.texelX, velocity.texelY);
        gl.uniform1f(u.u_dt, dt);
        gl.uniform1i(u.u_velocity, velocity.read.attach(0));
        gl.uniform1i(u.u_source, coord.read.attach(1));
        gl.uniform1f(u.u_dissipation, 0.0);
        blit(coord.write);
        coord.swap();

        u = use(progs.coordRelax, coord.texelX, coord.texelY);
        gl.uniform1i(u.u_coord, coord.read.attach(0));
        gl.uniform1f(u.u_amount, CONF.COORD_RELAX);
        blit(coord.write);
        coord.swap();
    }

    function render(time, energy) {
        const u = use(progs.display, dye.texelX, dye.texelY);
        gl.uniform1i(u.u_dye, dye.read.attach(0));
        gl.uniform1i(u.u_coord, coord.read.attach(1));
        gl.uniform2f(u.u_res, canvas.width, canvas.height);
        gl.uniform1f(u.u_time, time);
        gl.uniform1f(u.u_energy, energy);
        gl.uniform1f(u.u_tone, music.tone);
        gl.uniform1f(u.u_mood, music.mood);
        gl.uniform1f(u.u_hue, CONF.MUSIC_HUE);
        gl.uniform1f(u.u_sat, CONF.MUSIC_SAT);
        gl.uniform1f(u.u_glow, CONF.MUSIC_GLOW);
        gl.uniform1i(u.u_part, partMask.read.attach(2));
        // Doubles as a fade for the swell's last half second, so the effect
        // eases out instead of cutting when the passes stop.
        gl.uniform1f(u.u_partOn, Math.max(0, Math.min(1, part.life * 2)));
        gl.uniform1f(u.u_partLevel, CONF.PART_LEVEL);
        gl.uniform1f(u.u_partRadius, CONF.PART_RADIUS);
        gl.uniform1f(u.u_partShift, CONF.PART_SHIFT);
        // Slopes are taken a texel and a half out: smoother than the grid.
        gl.uniform2f(u.u_partTexel, partMask.texelX * 1.5, partMask.texelY * 1.5);
        blit(null);
    }

    /* ================= loop ================= */

    const ptr = { x: 0.5, y: 0.5, px: 0.5, py: 0.5, dx: 0, dy: 0, moved: false };
    let accepting = true;

    /* Queued ink drops, so they land one after another instead of at once. */
    const inkQueue = [];

    function hsvToRgb(h, s, v) {
        const i = Math.floor(h * 6);
        const f = h * 6 - i;
        const p = v * (1 - s), q = v * (1 - f * s), t = v * (1 - (1 - f) * s);
        return [[v, t, p], [q, v, p], [p, v, t], [p, q, v], [t, p, v], [v, p, q]][i % 6];
    }

    /* The moment of impact: paint shoved outward, and the water left turning
       where it struck so the flow itself is changed. */
    /* punch scales the whole impact. The intro lands many drops in a second,
       and at full punch their combined stirring homogenises the palette into
       one flat colour, so those land softly. */
    function impact(x, y, r, size, punch) {
        const sp = use(progs.splash, dye.texelX, dye.texelY);
        gl.uniform1i(sp.u_src, dye.read.attach(0));
        gl.uniform2f(sp.u_point, x, y);
        gl.uniform1f(sp.u_radius, r * 1.5);
        gl.uniform1f(sp.u_strength, r * (0.55 + size * 0.5) * punch);
        gl.uniform1f(sp.u_aspect, canvas.width / canvas.height);
        blit(dye.write);
        dye.swap();

        const ar = canvas.width / canvas.height;
        const spin = Math.random() < 0.5 ? 1 : -1;
        const ring = r * 1.15;
        for (let i = 0; i < 4; i++) {
            const th = (i / 4) * TAU + Math.random() * 0.6;
            vortex(x + Math.cos(th) * ring / ar, y + Math.sin(th) * ring,
                   0.0009 + Math.random() * 0.0022,
                   (250 + Math.random() * 700) * punch * (i % 2 ? spin : -spin));
        }
    }

    /* Drops that are still landing. Drawing one at full size in a single
       frame is what made them pop into existence; instead each is painted
       over many frames while it spreads outward from the point of impact. */
    const landing = [];

    function pourInk(now) {
        while (inkQueue.length && inkQueue[0].at <= now) {
            const k = inkQueue.shift();
            landing.push({
                x: k.x, y: k.y, r: k.r, size: k.size, blob: k.blob, punch: 1.0,
                ink: k.c, born: now, dur: 340, bite: 0.13, hit: false
            });
        }
    }

    function land(now) {
        for (let i = landing.length - 1; i >= 0; i--) {
            const d = landing[i];

            if (!d.hit) {
                d.hit = true;
                // punch 0 = land without disturbing the water at all.
                if (d.punch > 0) impact(d.x, d.y, d.r, d.size, d.punch);
            }

            const a = Math.min(1, (now - d.born) / d.dur);
            // Fast at first, easing as it settles — the way a drop spreads.
            const spread = 1 - Math.pow(1 - a, 3);
            const rr = d.r * (0.26 + 0.74 * spread);
            const bite = d.bite * (1.4 - 0.7 * a);

            if (d.ink) {
                const u = use(progs.ink, dye.texelX, dye.texelY);
                gl.uniform1i(u.u_dye, dye.read.attach(0));
                gl.uniform3f(u.u_ink, d.ink[0], d.ink[1], d.ink[2]);
                setBlob(u, d.blob, d.x, d.y, rr, bite);
            } else {
                const u = use(progs.drop, dye.texelX, dye.texelY);
                gl.uniform1i(u.u_dye, dye.read.attach(0));
                gl.uniform1i(u.u_base, baseFBO.attach(1));
                setBlob(u, d.blob, d.x, d.y, rr, bite);
            }
            blit(dye.write);
            dye.swap();

            if (a >= 1) landing.splice(i, 1);
        }
    }

    function resizeCanvas() {
        const dpr = Math.min(window.devicePixelRatio || 1, 1.25);
        const w = Math.max(1, Math.floor(window.innerWidth * dpr));
        const h = Math.max(1, Math.floor(window.innerHeight * dpr));
        if (canvas.width === w && canvas.height === h) return false;
        canvas.width = w;
        canvas.height = h;
        return true;
    }

    resizeCanvas();
    buildTargets();
    window.addEventListener('resize', () => {
        if (!resizeCanvas()) return;
        disposeTargets();
        buildTargets();
    });

    const start = performance.now();
    let last = start;

    /* Timed from the first frame that actually renders, not from setup. A hard
       reload can stall the first frame past INTRO_SECONDS while shaders
       compile, and clocking from setup would then place the whole intro in one
       frame — the canvas appearing already finished. */
    let introStart = 0;

    (function frame(now) {
        const dt = Math.min((now - last) / 1000, 0.0166);
        /* The refill runs on real time rather than the solver's clamped step,
           or it would take twice as long on a display running at 30 Hz. Still
           capped, so returning to a backgrounded tab does not snap a gap shut. */
        const wall = Math.min(Math.max((now - last) / 1000, 0), 0.1);
        last = now;

        /* The bass runs the water's own drift on faster. Added to the clock
           rather than scaling it, so the drift never jumps when the music
           starts or stops — it only stops gaining. */
        music.flow += wall * CONF.MUSIC_FLOW * music.low;
        const t = now * 0.001 + music.flow;

        /* No ambient forcing: the backdrop already drifts on its own inside
           the display shader. Injecting a current here made the whole field
           pour. The water is still until the pointer disturbs it. */

        // The pointer must not stir either, or moving the mouse while the page
        // loads smears the patches into each other.
        if (ptr.moved && introDone) {
            ptr.moved = false;
            splat(ptr.x, ptr.y, ptr.px, ptr.py,
                  ptr.dx * CONF.SPLAT_FORCE, ptr.dy * CONF.SPLAT_FORCE,
                  CONF.SPLAT_RADIUS, 1.0);
            ptr.px = ptr.x;
            ptr.py = ptr.y;
        }

        // After the stir, before the solve: the sideways shove goes through
        // the same projection and transport as every other force this frame.
        partStep(wall);

        step(dt);

        if (!introDone) {
            if (!introStart) introStart = now;
            const elapsed = (now - introStart) / 1000;

            /* Paced by time, but held back by how far the document actually
               got: the drops stall part-way while the page is still loading
               and only complete once it is ready. */
            const ready = document.readyState;
            const cap = ready === 'complete' ? 1 : ready === 'interactive' ? 0.7 : 0.4;
            const prog = Math.min(elapsed / CONF.INTRO_SECONDS, cap);

            // Also cap how many can land in one frame, so a mid-intro hitch
            // cannot dump the remainder all at once either.
            let thisFrame = 0;
            while (dropped < dropPlan.length && dropPlan[dropped].at <= prog && thisFrame < 2) {
                thisFrame++;
                const spot = dropPlan[dropped];
                const x = spot.x;
                const y = spot.y;
                const k = dropped / dropPlan.length;
                // Later drops run larger so the last gaps close.
                // Fewer drops means more area each, so the radius scales with
                // the square root of the drop in count.
                const r = (0.50 + 0.30 * k) * (0.75 + 0.5 * Math.random());

                // Queued the same way as a logo drop, so it lands and spreads
                // over time instead of appearing whole.
                // A high bite so colour arrives WITH the drop: the spreading
                // radius carries the motion, not a slow fade-in.
                /* No impact during the intro. Every drop uncovers the same
                   palette, so with the water held still their edges line up
                   exactly and there is no colour interference at all — the
                   canvas is simply revealed patch by patch. Stirring is what
                   dragged one drop's colour into the next. */
                landing.push({
                    x, y, r, size: k, blob: randomBlob(), punch: 0,
                    ink: null, born: now, dur: 300, bite: 0.60, hit: false
                });
                dropped++;
            }

            // Wait for the last drops to finish spreading, or the canvas is
            // revealed while it still has gaps.
            if (prog >= 1 && dropped >= dropPlan.length && landing.length === 0) {
                introDone = true;
                if (onReady) onReady();
            }
        }

        pourInk(now);
        land(now);
        render(t, window.__bgEnergy || 0);
        requestAnimationFrame(frame);
    })(last);

    return {
        /* Called every frame while there is music to report, and once more
           with zeros when it has faded out.
           low  0..1   bass level, smoothed: runs the drift faster
           tone -1..1  spectrum darker / brighter than the track's own
                       average: leans the palette
           mood 0..1   loudness over the last several seconds: deepens the
                       paint */
        setMusic(low, tone, mood) {
            music.low  = Math.max(0, Math.min(1, low));
            music.tone = Math.max(-1, Math.min(1, tone));
            music.mood = Math.max(0, Math.min(1, mood));
        },

        /* A kick landing: one ring on the water, somewhere at random. It is
           a ripple in the swell only — nothing is stirred and no paint is
           moved, so however long the track runs the picture is not worn
           away by it. If two arrive within a frame the later one wins. */
        beat(strength) {
            if (!introDone) return;
            pulse.x = 0.08 + Math.random() * 0.84;
            pulse.y = 0.10 + Math.random() * 0.80;
            pulse.amp = CONF.MUSIC_RIPPLE * Math.max(0, Math.min(1, strength));
            if (part.life < CONF.MUSIC_RIPPLE_LIFE) part.life = CONF.MUSIC_RIPPLE_LIFE;
        },

        /* clientX/clientY in CSS pixels */
        setPointer(cx, cy) {
            const x = cx / window.innerWidth;
            const y = 1 - cy / window.innerHeight;   // GL space is bottom-up

            // Tracked whether or not the water is accepting input, so a gap
            // never starts from a stale position.
            part.x = x;
            part.y = y;

            /* While a panel is open, follow the cursor but do not stir — and
               crucially drag the stroke origin along with it. Returning early
               here left that origin frozen where the pointer last stirred, so
               the first splat after the panel closed spanned the whole gap in
               one segment: the water suddenly traced the entire path the mouse
               had taken across the panel. */
            if (!accepting) {
                ptr.x = ptr.px = x;
                ptr.y = ptr.py = y;
                ptr.dx = ptr.dy = 0;
                ptr.moved = false;
                return;
            }

            // Cap a single frame's stroke, so shaking the pointer hard does
            // not fire off a shockwave.
            let dx = x - ptr.x;
            let dy = y - ptr.y;
            const len = Math.hypot(dx, dy);
            if (len > CONF.MAX_STROKE) {
                const k = CONF.MAX_STROKE / len;
                dx *= k;
                dy *= k;
            }

            ptr.dx = dx;
            ptr.dy = dy;
            ptr.x = x;
            ptr.y = y;
            ptr.moved = true;
        },
        /* while a panel is open the pointer belongs to the content */
        setAccepting(v) {
            if (!v) ptr.moved = false;
            // A panel opening ends the stroke; whatever is open keeps
            // refilling on its own because the upkeep pass does not stop.
            if (!v) part.on = false;
            accepting = v;
        },

        /* Left button held on the bare backdrop: part the water along the
           pointer's path. clientX/clientY say where the press landed, so the
           stroke starts there even if the pointer never moved before it: a
           plain click dents the surface at that spot, a held press opens a
           hole there. Returns whether
           parting actually began — it is refused during the intro and while
           a panel is open — so the caller knows whether it owns the press. */
        setParting(on, cx, cy) {
            if (!on) { part.on = false; return false; }
            if (!accepting || !introDone) return false;
            if (cx !== undefined) {
                part.x = cx / window.innerWidth;
                part.y = 1 - cy / window.innerHeight;
            }
            // Start the stroke here, not wherever the last one ended.
            part.px = part.x;
            part.py = part.y;
            part.held = 0;
            part.travel = 0;
            // Half a step in hand, so frame-time jitter around one step does
            // not alternate between none and two.
            if (part.life <= 0) part.acc = CONF.PART_STEP * 0.5;
            part.on = true;
            return true;
        },

        /* One small, randomly coloured drop at a random spot. It mixes into
           the water and the reseed pass dissolves it within a few seconds. */
        ink() {
            if (!introDone) return;
            // 0 = fine drizzle, 1 = fat drop. Drives the blot size, the ring's
            // wavelength, how fast it spreads and how long it lasts.
            const size = Math.random();
            inkQueue.push({
                at: performance.now(),
                x: 0.10 + Math.random() * 0.80,
                y: 0.14 + Math.random() * 0.72,
                size,
                // 0.5x to 1.5x of the base size.
                r: CONF.INK_RADIUS * (0.5 + size),
                c: hsvToRgb(Math.random(), 0.85, 0.90),
                blob: dropletBlob()
            });
        }
    };
};
