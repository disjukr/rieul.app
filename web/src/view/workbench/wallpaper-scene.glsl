#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif

uniform vec2 resolution;
uniform float time;
uniform float rate;
const float PAD = 12.;

const float TAU = 6.2831853;

vec2 turn(vec2 p, float a) {
  float c = cos(a), s = sin(a);
  return mat2(c, s, -s, c) * p;
}

vec3 hash(vec2 cell) {
  vec3 p = fract(vec3(cell.xyx) * vec3(.1031, .1030, .0973));
  p += dot(p, p.yxz + 23.33);
  return fract((p.xxy + p.yzz) * p.zyx);
}

float jewelHue(vec2 cell, float layer) {
  vec2 index = mod(cell, vec2(64., 32.));
  // Shuffle rows and columns reversibly so nearby hues don't form bands.
  index.x = mod(index.x + floor(64. * hash(vec2(index.y, 13. + layer)).x), 64.);
  index.y = mod(index.y + floor(32. * hash(vec2(index.x, 37. + layer)).y), 32.);
  index.x = mod(index.x + floor(64. * hash(vec2(index.y, 59. + layer)).z), 64.);
#ifdef GL_FRAGMENT_PRECISION_HIGH
  // Interleave the two layers within a palette larger than one mirror tile.
  float slot = index.x + 64. * index.y;
  return (2. * slot + layer) / 4096.;
#else
  return fract(dot(index, vec2(.3052, .53125)) + layer * .291);
#endif
}

vec3 stoneColor(float hue) {
  vec3 chroma = abs(fract(hue + vec3(0., .6666667, .3333333)) * 6. - 3.);
  return mix(vec3(.11), vec3(.94), clamp(chroma - 1., 0., 1.));
}

// A convex cut stone lets us intersect its planes directly. A few internal
// bounces approximate the bright returns of the pavilion without ray marching.
void testPlane(vec3 p, vec3 ray, vec3 plane, float limit, bool clipRay,
               inout vec4 front, inout vec4 back) {
  float v = dot(ray, plane);
  if (v > .0001) {
    float d = (limit - dot(p, plane)) / v;
    if ((clipRay || d > .00015) && d < back.w) back = vec4(plane, d);
  } else if (clipRay) {
    float gap = limit - dot(p, plane);
    if (v < -.0001) {
      float d = gap / v;
      if (d > front.w) front = vec4(plane, d);
    } else if (gap < 0.) {
      back.w = -16.;
    }
  }
}

void traceFacets(vec3 p, vec3 ray, float table, float pavilion, bool clipRay,
                 out vec4 front, out vec4 back) {
  front = vec4(0., 0., 1., -16.);
  back = vec4(0., 0., 1., 16.);
  testPlane(p, ray, vec3(0., 0., 1.), table, clipRay, front, back);
  vec2 side = vec2(1., 0.);
  const mat2 advance = mat2(.5, .8660254, -.8660254, .5);
  for (int i = 0; i < 6; ++i) {
    testPlane(p, ray, vec3(side, 1.44), 1., clipRay, front, back);
    testPlane(p, ray, vec3(side, -pavilion), 1., clipRay, front, back);
    vec2 split = mat2(.8660254, .5, -.5, .8660254) * side;
    testPlane(p, ray, vec3(split, 1.93), 1.045, clipRay, front, back);
    testPlane(p, ray, vec3(split, -pavilion * 1.39), 1.077, clipRay, front, back);
    side = advance * side;
  }
}

vec3 softbox(vec2 xy, vec2 aperture, float dispersion) {
  vec3 edgeX = abs(vec3(xy.x) + dispersion * vec3(-1., 0., 1.)) - aperture.x;
  vec3 edge = max(edgeX, vec3(abs(xy.y) - aperture.y));
  return 1. - smoothstep(vec3(-.009), vec3(.036), edge);
}

vec3 studio(vec3 ray, float phase, float dispersion, float clearStone) {
  vec2 a = turn(ray.xy, phase);
  vec3 cold = softbox(a - vec2(.38, .15), vec2(.105, .40), dispersion);
  vec3 warm = softbox(turn(a, 1.64) - vec2(.12, -.45), vec2(.32, .102), -.73 * dispersion);
  float key = smoothstep(.76, .999, dot(ray, vec3(.34, -.41, .847)));
  float pin = min(length(a - vec2(-.57, .34)), length(a - vec2(.09, .51)));
  vec3 fire = 1. - smoothstep(vec3(.013), vec3(.040),
    abs(vec3(pin) + dispersion * vec3(-1., 0., 1.)));
  float sweep = .25 + .75 * smoothstep(-.82, .62, a.y + a.x * .31);
  return vec3(.027, .041, .066) + vec3(.39, .51, .61) * key
       + mix(vec3(.83, .93, 1.), vec3(.91, .96, 1.), clearStone) * cold * (2.4 + 1.8 * sweep)
       + mix(vec3(1., .77, .49), vec3(1., .95, .86), clearStone) * warm * (2.3 + 1.3 * sweep)
       + fire * vec3(6.0, 5.6, 6.6);
}

vec2 stoneCut(vec3 seed) {
  return vec2(.22 + .075 * seed.x,
    mix(1.09 + .35 * seed.y, 1.17 + .08 * seed.y, step(.843, seed.z)));
}

vec3 shadeStone(vec3 position, vec3 n, vec3 viewRay, mat3 stoneToView,
                vec2 cut, vec3 seed, vec3 baseColor, float t, float transmission, int bounces) {
  float clearStone = step(.843, seed.z);
  float ior = mix(1.78 + .34 * seed.y, 2.42, clearStone);
  vec2 p = position.xy;
  float phase = t * .76 + seed.x * TAU;
  float grazing = 1. - clamp(dot(-viewRay, n), 0., 1.);
  float fresnel = .075 + .84 * pow(grazing, 5.);
  vec3 light = studio(stoneToView * reflect(viewRay, n), phase, .004, clearStone) * fresnel;
  vec3 dye = mix(baseColor, vec3(.954, .985, .997), .56 * clearStone);
  vec3 absorb = (1. - dye) * (1.5 + 1.4 * seed.y);
  vec3 ray = refract(viewRay, n, 1. / ior);
  vec3 throughput = vec3(1. - fresnel);
  float critical = sqrt(1. - 1. / (ior * ior));
  for (int bounce = 0; bounce < 4; ++bounce) {
    if (bounce == bounces) break;
    vec4 front, hit;
    traceFacets(position + ray * .0008, ray, cut.x, cut.y, false, front, hit);
    vec3 wall = normalize(hit.xyz);
    float exitCos = dot(ray, wall);
    float escaped = smoothstep(critical, critical + .055, exitCos);
    throughput *= exp(-absorb * hit.w);
    // A totally internally reflected path has no outgoing light sample.
    if (escaped > 0.) {
      vec3 outRay = refract(ray, -wall, ior);
      light += throughput * escaped * .91
        * studio(stoneToView * (outRay + vec3(p * .19, 0.)), phase,
                 (.032 + .10 * clearStone) * (1. - exitCos), clearStone);
      throughput *= 1. - .91 * escaped;
    }
    position += ray * (hit.w + .0008);
    ray = reflect(ray, wall);
  }
  // A low-energy return approximates light after additional bounces.
  vec3 last = studio(stoneToView * (ray + vec3(p * .26, 0.)), phase,
                     .018 + .026 * clearStone, clearStone)
            * .83 + mix(vec3(.11), vec3(.071, .089, .12), clearStone);
  return (light + throughput * last * dye) * mix(.42, 1.05, transmission)
       + dye * (.025 + .16 * transmission);
}

float jewelWidth(float seed) {
  return .20 + .73 * seed * seed * seed + .20 * smoothstep(.82, 1., seed);
}

vec2 facetNormal(vec2 p) {
  float stepAngle = TAU / 6.;
  float facet = floor(atan(p.y, p.x + .00001) / stepAngle + .5) * stepAngle;
  return vec2(cos(facet), sin(facet));
}

vec3 shadePackedStone(vec2 p, vec2 edgeNormal, vec3 seed, float hue, float t, float transmission) {
  vec2 cut = stoneCut(seed);
  float height = (1. - dot(p, edgeNormal)) / 1.44;
  vec2 tangent = vec2(-edgeNormal.y, edgeNormal.x);
  vec2 split = edgeNormal * .8660254 + tangent * (dot(p, tangent) < 0. ? -.5 : .5);
  float splitH = (1.045 - dot(p, split)) / 1.93;
  vec3 crown = height < splitH ? vec3(edgeNormal, 1.44) : vec3(split, 1.93);
  height = min(height, splitH);
  vec3 normal = height > cut.x ? vec3(0., 0., 1.) : normalize(crown);
  vec3 viewRay = normalize(vec3(.23 * cos(t * (.74 + .46 * seed.y) + seed.x * TAU),
    .27 * sin(t * (.69 + .52 * seed.x) + seed.y * TAU), -1.));
  vec3 color = stoneColor(hue);
  float lightness = dot(color, vec3(.2126, .7152, .0722));
  color = mix(vec3(lightness), color, .72);
  return shadeStone(vec3(p, min(height, cut.x)), normal, viewRay, mat3(1.),
                    cut, seed, color, t, transmission, 2);
}

mat3 looseStoneRotation(vec3 seed, float t) {
  float pitch = t * (.68 + .73 * seed.y) + seed.y * TAU;
  float roll = .52 * sin(t * .93 + seed.z * TAU);
  float cp = cos(pitch), sp = sin(pitch);
  float cr = cos(roll), sr = sin(roll);
  return mat3(cp, 0., -sp, 0., 1., 0., sp, 0., cp)
       * mat3(1., 0., 0., 0., cr, sr, 0., -sr, cr);
}

vec4 looseJewel(vec2 local, float width, vec3 stone, vec3 color,
                float t, vec2 gravity, float aa, float transmission) {
  float tilt = dot(gravity, stone.yz - .5);
  vec2 projected = turn(local, stone.x * TAU + .78 * tilt) / width;
  projected.x *= .71 + .71 * stone.y;
  if (dot(projected, projected) > 1.8) return vec4(0.);

  // Trace from the camera in the stone's local coordinates, including its silhouette.
  mat3 stoneToView = looseStoneRotation(stone, t);
  vec3 origin = vec3(projected, 2.) * stoneToView;
  vec3 viewRay = vec3(0., 0., -1.) * stoneToView;
  vec2 cut = stoneCut(stone);
  vec4 front, back;
  traceFacets(origin, viewRay, cut.x, cut.y, true, front, back);
  float coverage = smoothstep(0., 2. * aa / width, back.w - front.w);
  if (coverage <= 0.) return vec4(0.);
  vec3 glass = shadeStone(origin + viewRay * front.w, normalize(front.xyz),
                          viewRay, stoneToView, cut, stone, color, t, transmission, 4);
  return vec4(glass, coverage);
}

vec3 packedJewels(vec2 p, float t, vec2 gravity, float depth) {
  // The packed layer lags behind the looser stones as the chamber tilts.
  vec2 q = turn(p + .24 * gravity, .58) * 7. + vec2(13.1, 8.3);
  // Shift neighboring stones out of phase while keeping the lattice gapless.
  q += vec2(.80 * sin(q.x * .61 + .71 * sin(q.y * .53 - t * .31) + t * 1.10),
            .68 * sin(q.y * .73 + .83 * sin(q.x * .47 + t * .27) - t * 1.37));
  const vec2 period = vec2(2., 3.4641016);
  // Two staggered rows of centers give each pixel a hexagonal cell.
  vec2 a = mod(q + period * .5, period) - period * .5;
  vec2 b = mod(q, period) - period * .5;
  vec2 local = dot(a, a) < dot(b, b) ? a : b;
  vec2 center = q - local;
  vec3 seed = hash(floor(center + .5) + vec2(31., 17.));
  float hue = jewelHue(floor(center * vec2(1., .5773503) + .5), 0.);
  vec2 normal = facetNormal(local);
  vec2 surface = local / max(1., dot(local, normal));
  float thickness = depth + .18 + .24 * (1. - dot(surface, normal));
  float transmission = exp2(-1.55 * thickness);
  // The small stones need fewer internal bounces than the foreground jewels.
  return shadePackedStone(surface, normal, seed, hue, t, transmission) * .85;
}

vec3 glassChamber(vec2 p, float t, vec2 gravity, float aa) {
  vec2 cell = floor(p);
  vec2 f = fract(p);
  vec2 local = vec2(0.);
  vec2 stoneCell = vec2(0.);
  vec3 stone = vec3(0.);
  float width = 0.;
  float first = 8.;
  float depth = 0.;
  vec2 across = vec2(-gravity.y, gravity.x);
  // Pick the visible stone and accumulate the thickness of the ones behind it.
  for (int y = -1; y <= 1; ++y) {
    for (int x = -1; x <= 1; ++x) {
      vec2 offset = vec2(float(x), float(y));
      vec2 candidateCell = cell + offset;
      vec3 seed = hash(candidateCell);
      // Sample size separately from position and dye.
      float size = fract(dot(seed, vec3(17.23, 31.17, 47.61)));
      float candidateWidth = jewelWidth(size);
      vec2 drift = gravity * mix(.30, .10, size)
                 + across * (.44 * (seed.y - .5));
      vec2 center = clamp(.16 + .68 * seed.xy + drift, .10, .90);
      vec2 v = f - offset - center;
      float radiusSquared = candidateWidth * candidateWidth;
      float distanceSquared = dot(v, v);
      float footprint = 1. - smoothstep(.12, 1., distanceSquared / radiusSquared);
      depth += footprint * (.36 + .78 * candidateWidth);
      float d = distanceSquared - radiusSquared;
      if (d < first) {
        first = d;
        local = v;
        stoneCell = candidateCell;
        stone = seed;
        width = candidateWidth;
      }
    }
  }

  float transmission = exp2(-1.55 * (.27 + depth));
  float hue = jewelHue(stoneCell, 1.);
  vec4 jewel = looseJewel(local, width, stone, stoneColor(hue), t, gravity, aa, transmission);
  if (jewel.a >= 1.) return jewel.rgb;
  return mix(packedJewels(p, t, gravity, depth), jewel.rgb, jewel.a);
}

void main() {
  vec2 u = (gl_FragCoord.xy - PAD) / rate;
  // Shaders also cover an apron for bloom and bilinear filtering.
  float edge = min(u.y, min(dot(u, vec2(.8660254, -.5)),
                      dot(vec2(1., 0.) - u, vec2(.8660254, .5))));
  if (edge * rate < -PAD) {
    gl_FragColor = vec4(0., 0., 0., 1.);
    return;
  }
  float t = time * .34;
  float angle = .17 + t * .19;
  float aa = 6.4 / rate;
  vec2 gravity = vec2(sin(t * 1.18), -cos(t * 1.18));
  // One white jewel follows a path that stays inside the source triangle.
  vec2 whiteCenter = vec2(.52, .32) + vec2(.10 * sin(t * .79), .075 * cos(t * .61));
  vec4 white = looseJewel(turn(u - whiteCenter, angle) * 6.4, .64,
                          vec3(.31, .50, .96), vec3(.99), t, gravity, aa, .70);
  // Turn and slide the objects behind the mirrors, not the copies in front.
  vec3 color = white.rgb;
  if (white.a < 1.) {
    vec2 source = turn(u - vec2(.5, .29), angle) * 6.4;
    source += vec2(2.6 + .52 * sin(t * .87), 3.2 + .48 * cos(t * .74));
    color = mix(glassChamber(source, t, gravity, aa), white.rgb, white.a);
  }
  gl_FragColor = vec4(sqrt(1. - exp(-color * 2.05)), 1.);
}
