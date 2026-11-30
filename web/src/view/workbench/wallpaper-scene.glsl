#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif

uniform vec2 resolution;
uniform float time;

const vec3 SUN = vec3(-.157, .248, .956);
const vec3 HAZE = vec3(.65, .65, .63);
const float FAR = 94.;
const float LAND_NEAR = 5.5;

float hash(vec2 p) {
  vec3 v = fract(vec3(p.xyx) * .1031);
  v += dot(v, v.yzx + 33.33);
  return fract((v.x + v.y) * v.z);
}

float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3. - 2. * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x),
             mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
}

float shoulder(vec2 p) {
  float h = max(0., 1. - dot(p, p));
  return h * h;
}

float elevation(vec2 p) {
  float n = noise(p * .25);
  vec2 q = p + vec2(n - .5, .5 - n) * 2.15;
  float left = 6.7 * shoulder((q - vec2(-9., 17.)) / vec2(12.3, 12.));
  float right = 8.6 * shoulder((q - vec2(11.2, 28.)) / vec2(12., 22.));
  float distant = max(10.8 * shoulder((q - vec2(-12., 55.)) / vec2(21., 23.)),
                       9.2 * shoulder((q - vec2(13., 68.)) / vec2(23., 22.)));
  float massif = max(max(left, right), distant);
  // A second octave roughens the ridges without spending on detail in empty space.
  return -.54 + massif * (.66 + n * .47 + noise(q * .73 + 17.) * .18);
}

// March the heightfield along real world-space rays. March only inside
// the terrain's bounding slab, with a fixed ceiling and three hit refinements.
float march(vec3 ro, vec3 rd, float limit) {
  float t = max(.02, (LAND_NEAR - ro.z) / rd.z);
  float end = min(limit, (89. - ro.z) / rd.z);
  if (rd.y > .001) end = min(end, (12. - ro.y) / rd.y);
  float previous = t;
  for (int step = 0; step < 25; ++step) {
    if (t > end) break;
    vec3 p = ro + rd * t;
    float gap = p.y - elevation(p.xz);
    if (gap < .018) {
      for (int refine = 0; refine < 3; ++refine) {
        float mid = .5 * (previous + t);
        vec3 m = ro + rd * mid;
        if (m.y > elevation(m.xz)) previous = mid;
        else t = mid;
      }
      return t;
    }
    previous = t;
    t += clamp(gap * .46, .20 + t * .088, 5.1);
  }
  return -1.;
}

vec3 sky(vec3 rd) {
  float horizon = max(rd.y, 0.);
  float facing = max(dot(rd, SUN), 0.);
  vec3 airy = mix(vec3(.77, .71, .66), vec3(.19, .38, .57), smoothstep(0., .53, horizon));
  airy += vec3(1., .64, .33) * (.18 * pow(facing, 9.) + .50 * pow(facing, 74.));
  airy += vec3(.85, .65, .4) * smoothstep(.99945, .99982, facing);
  vec2 uv = rd.xz * (2.0 / (.24 + horizon)) + vec2(time * .027, 8.);
  float cloud = noise(uv) * .68 + .32 * noise(uv * 2.4 + 43.);
  float wisps = smoothstep(.48, .79, cloud) * smoothstep(.025, .29, horizon);
  return mix(airy, vec3(.79, .73, .67), wisps * .61);
}

vec3 land(vec3 hit, vec3 rd, float distance) {
  vec2 p = hit.xz;
  float h = elevation(p);
  float d = .058 + distance * .002;
  vec3 normal = normalize(vec3(h - elevation(p + vec2(d, 0.)), d, h - elevation(p + vec2(0., d))));
  float sun = max(0., dot(normal, SUN));
  float stratum = noise(vec2(p.x + p.y * .55, hit.y * 4.2) * 2.1);
  float grain = noise(p * (5. + distance * .014));
  vec3 green = vec3(.11, .21, .15);
  vec3 slate = vec3(.32, .30, .27);
  vec3 stone = mix(green, slate, smoothstep(.03, .30, 1. - normal.y + stratum * .15));
  stone = mix(stone, vec3(.32, .31, .27), 1. - smoothstep(.02, .30, hit.y));
  stone *= (.74 + stratum * .16 + grain * .20) * (.63 + sun * .60);
  stone += vec3(.05, .076, .103) * max(normal.y, 0.);
  float air = 1. - exp(-distance * .013);
  float low = exp(-max(0., hit.y) * .63);
  float tendril = noise(p * .12 + vec2(time * .043, 19.));
  float fog = (1. - exp(-distance * .055)) * low * (.22 + tendril * .23);
  vec3 tint = mix(HAZE, vec3(.91, .68, .47), pow(max(dot(rd, SUN), 0.), 9.) * .6);
  return mix(stone, tint, 1. - (1. - air) * (1. - fog));
}

void main() {
  vec2 uv = (gl_FragCoord.xy - .5 * resolution) / resolution.y;
  // Fly laterally and forward round a closed 3D path rather than moving
  // a 2D texture. A near shore sweeps past the lens; the far ridge drifts.
  float phase = time * .22;
  vec3 ro = vec3(2.85 * sin(phase), 1.24 + .57 * sin(phase + .6),
                 4.25 * (1. - cos(phase)) - 2.1);
  vec3 aim = vec3(-ro.x * .23, 2.9 + .3 * cos(phase), ro.z + 19.);
  vec3 fwd = normalize(aim - ro);
  vec3 side = normalize(cross(vec3(0., 1., 0.), fwd));
  vec3 up = cross(fwd, side);
  float bank = sin(phase - .3) * .048;
  uv = mat2(1., bank, -bank, 1.) * uv;
  vec3 rd = normalize(fwd + uv.x * side + uv.y * up);
  float water = rd.y < -.001 ? -ro.y / rd.y : FAR;
  float solid = march(ro, rd, min(water, FAR));
  vec3 color;
  if (solid > 0.) {
    color = land(ro + solid * rd, rd, solid);
  } else if (water < FAR) {
    vec3 p = ro + water * rd;
    float fade = exp(-water * .050);
    vec2 wave = p.xz * vec2(1.42, 2.5);
    vec2 slope = vec2(
      noise(wave + vec2(time * .28, time * .15)) - .5,
      noise(wave * 1.7 + vec2(-time * .20, time * .36) + 9.) - .5
    );
    vec3 waveNormal = normalize(vec3(slope.x * .029 * fade, 1., slope.y * .044 * fade));
    vec3 reflected = reflect(rd, waveNormal);
    reflected.y = max(.014, reflected.y);
    float mountain = march(p, reflected, FAR - water);
    vec3 mirror = mountain > 0. ? land(p + reflected * mountain, reflected, water + mountain) : sky(reflected);
    float fresnel = .19 + .65 * pow(1. - clamp(dot(-rd, waveNormal), 0., 1.), 4.);
    vec3 below = vec3(.055, .16, .17) + .024 * slope.x;
    // Small foil of pale water where the heightfield grazes the surface.
    if (water < 24.) {
      float coast = elevation(p.xz);
      below += vec3(.12, .17, .12) * smoothstep(-.39, -.03, coast);
    }
    float glint = pow(max(dot(reflected, SUN), 0.), 112.);
    color = mix(below, mirror, fresnel) + vec3(.73, .43, .19) * glint * .24;
    color = mix(color, HAZE, (1. - exp(-water * .013)) * .57);
  } else {
    color = sky(rd);
  }
  color = 1. - exp(-color * 1.38);
  color = pow(color, vec3(.91));
  color *= 1. - min(.17, dot(uv * vec2(.38, .62), uv * vec2(.38, .62)));
  color += .011 * (hash(gl_FragCoord.xy) - .5);
  gl_FragColor = vec4(color, 1.);
}
