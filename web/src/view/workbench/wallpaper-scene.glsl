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

vec3 stoneColor(float dye) {
  if (dye < .18) return vec3(.018, .56, .68);
  if (dye < .34) return vec3(.057, .142, .66);
  if (dye < .49) return vec3(.60, .064, .30);
  if (dye < .69) return vec3(.82, .12, .023);
  if (dye < .87) return vec3(.90, .49, .059);
  return vec3(.65, .79, .71);
}

// A convex cut stone lets us intersect its planes directly. A few internal
// bounces approximate the bright returns of the pavilion without ray marching.
void testPlane(vec3 p, vec3 ray, vec3 plane, float limit, inout vec4 hit) {
  float v = dot(ray, plane);
  if (v > .0001) {
    float d = (limit - dot(p, plane)) / v;
    if (d > .00015 && d < hit.w) hit = vec4(plane, d);
  }
}

vec4 nextFacet(vec3 p, vec3 ray, float table, float pavilion) {
  vec4 hit = vec4(0., 0., 1., 16.);
  testPlane(p, ray, vec3(0., 0., 1.), table, hit);
  vec2 side = vec2(1., 0.);
  const mat2 advance = mat2(.5, .8660254, -.8660254, .5);
  for (int i = 0; i < 6; ++i) {
    testPlane(p, ray, vec3(side, 1.44), 1., hit);
    testPlane(p, ray, vec3(side, -pavilion), 1., hit);
    vec2 split = mat2(.8660254, .5, -.5, .8660254) * side;
    testPlane(p, ray, vec3(split, 1.93), 1.045, hit);
    testPlane(p, ray, vec3(split, -pavilion * 1.39), 1.077, hit);
    side = advance * side;
  }
  return hit;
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
  return vec3(.021, .027, .04) + vec3(.32, .43, .53) * key
       + mix(vec3(.83, .93, 1.), vec3(.91, .96, 1.), clearStone) * cold * (2.4 + 1.8 * sweep)
       + mix(vec3(1., .77, .49), vec3(1., .95, .86), clearStone) * warm * (2.3 + 1.3 * sweep)
       + fire * vec3(6.0, 5.6, 6.6);
}

vec3 shadeStone(vec2 p, vec2 edgeNormal, vec3 seed, float t) {
  float clearStone = step(.843, seed.z);
  float ior = mix(1.78 + .34 * seed.y, 2.42, clearStone);
  float table = .22 + .075 * seed.x;
  float pavilion = mix(1.09 + .35 * seed.y, 1.17 + .08 * seed.y, clearStone);
  float height = (1. - dot(p, edgeNormal)) / 1.44;
  vec2 tangent = vec2(-edgeNormal.y, edgeNormal.x);
  vec2 split = edgeNormal * .8660254 + tangent * (dot(p, tangent) < 0. ? -.5 : .5);
  float splitH = (1.045 - dot(p, split)) / 1.93;
  vec3 crown = height < splitH ? vec3(edgeNormal, 1.44) : vec3(split, 1.93);
  height = min(height, splitH);
  vec3 n = height > table ? vec3(0., 0., 1.) : normalize(crown);
  vec3 position = vec3(p, min(height, table));
  // A shallow tilt varies between loose jewels as the chamber rotates.
  vec3 viewRay = normalize(vec3(.23 * cos(t * .51 + seed.x * TAU),
    .27 * sin(t * .48 + seed.y * TAU), -1.));
  float phase = t * .76 + seed.x * TAU;
  float grazing = 1. - clamp(dot(-viewRay, n), 0., 1.);
  float fresnel = .075 + .84 * pow(grazing, 5.);
  vec3 light = studio(reflect(viewRay, n), phase, .004, clearStone) * fresnel;
  vec3 dye = mix(stoneColor(seed.z), vec3(.954, .985, .997), clearStone);
  vec3 absorb = (1. - dye) * (1.5 + 1.4 * seed.y);
  vec3 ray = refract(viewRay, n, 1. / ior);
  vec3 throughput = vec3(1. - fresnel);
  float critical = sqrt(1. - 1. / (ior * ior));
  for (int bounce = 0; bounce < 4; ++bounce) {
    vec4 hit = nextFacet(position + ray * .0008, ray, table, pavilion);
    vec3 wall = normalize(hit.xyz);
    float exitCos = dot(ray, wall);
    float escaped = smoothstep(critical, critical + .055, exitCos);
    throughput *= exp(-absorb * hit.w);
    // A totally internally reflected path has no outgoing light sample.
    if (escaped > 0.) {
      vec3 outRay = refract(ray, -wall, ior);
      light += throughput * escaped * .91
        * studio(outRay + vec3(p * .19, 0.), phase,
                 (.032 + .10 * clearStone) * (1. - exitCos), clearStone);
      throughput *= 1. - .91 * escaped;
    }
    position += ray * (hit.w + .0008);
    ray = reflect(ray, wall);
  }
  // A low-energy return approximates light after additional bounces.
  vec3 last = studio(ray + vec3(p * .26, 0.), phase, .018 + .026 * clearStone, clearStone)
            * .83 + mix(vec3(.11), vec3(.071, .089, .12), clearStone);
  return light + throughput * last * dye + .025 * dye;
}

float jewelWidth(float seed) {
  float size = seed * seed;
  return .25 + .68 * size * size;
}

// Small backlit fragments sit on the far side of the tray. Their lower
// contrast leaves room for the occasional large jewel and its sharp fire.
vec3 backingShards(vec2 p, float t) {
  vec2 q = turn(p, .58) * 5.1 + vec2(13.1, 8.3);
  vec2 cell = floor(q);
  vec2 f = fract(q);
  float upper = step(1., f.x + f.y);
  vec3 seed = hash(cell + upper * vec2(13., 17.));
  vec2 tri = mix(f, 1. - f, upper);
  float edge = min(min(tri.x, tri.y), 1. - tri.x - tri.y);
  float optical = .5 + .5 * sin(dot(p, vec2(2.1, 1.37)) - t * .78 + seed.x * 4.5);
  float aperture = smoothstep(.012, .07, edge);
  float seam = smoothstep(.05, .12, edge) * (1. - smoothstep(.12, .21, edge));
  vec3 color = mix(vec3(.030, .060, .110), stoneColor(seed.z), .68);
  return vec3(.015, .020, .031)
       + color * aperture * (.058 + .25 * optical * optical * seed.y)
       + vec3(.20, .30, .44) * seam * optical * optical * optical * .14;
}

vec3 glassChamber(vec2 p, float t, float aa) {
  vec2 cell = floor(p);
  vec2 f = fract(p);
  vec2 local = vec2(0.);
  vec3 stone = vec3(0.);
  float first = 8.;
  // A constant-sized neighborhood picks the actual dyed glass fragment;
  // it does not march or sample a scene along a ray.
  for (int y = -1; y <= 1; ++y) {
    for (int x = -1; x <= 1; ++x) {
      vec2 offset = vec2(float(x), float(y));
      vec3 seed = hash(cell + offset);
      vec2 v = f - offset - (.16 + .68 * seed.xy);
      float width = jewelWidth(seed.x);
      float d = dot(v, v) - width * width;
      if (d < first) {
        first = d;
        local = v;
        stone = seed;

      }
    }
  }

  vec2 q = turn(local, stone.x * TAU);
  q.x *= .71 + .71 * stone.y;
  float stepAngle = TAU / 6.;
  float facet = floor(atan(q.y, q.x + .00001) / stepAngle + .5) * stepAngle;
  vec2 normal = vec2(cos(facet), sin(facet));
  float width = jewelWidth(stone.x);
  float shape = dot(q, normal) / width;
  float coverage = smoothstep(-aa, aa, (1. - shape) * width);

  // A second set of slivers sits behind the larger loose stones. Only
  // trace it in the gaps, so the size variety costs little per pixel.
  vec3 bed = backingShards(p, t);
  if (coverage < .999) {
    vec2 small = p * 1.91 + vec2(.43, .29);
    vec3 fleck = hash(floor(small) + vec2(31., 17.));
    vec2 chip = turn(fract(small) - (.29 + .42 * fleck.xy), fleck.x * TAU);
    chip.x *= 1.35 + fleck.y;
    float chipFacet = floor(atan(chip.y, chip.x + .00001) / stepAngle + .5) * stepAngle;
    vec2 chipNormal = vec2(cos(chipFacet), sin(chipFacet));
    float chipShape = dot(chip, chipNormal) / (.17 + .24 * fleck.y);
    float chipCoverage = 1. - smoothstep(.91, 1.09, chipShape);
    if (chipCoverage > 0.) {
      vec2 surface = chip / ((.17 + .24 * fleck.y) * max(1., chipShape + .001));
      bed = mix(bed, shadeStone(surface, chipNormal, fleck, t) * .80, chipCoverage);
    }
  }
  if (coverage <= 0.) return bed;
  // Keep the tiny antialias skirt outside the silhouette out of the volume.
  vec2 surface = q / (width * max(1., shape + .001));
  vec3 glass = shadeStone(surface, normal, stone, t);
  return mix(bed, glass, coverage);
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
  // Turn and slide the objects behind the mirrors, not the copies in front.
  vec2 source = turn(u - vec2(.5, .29), .17 + t * .19) * 6.4;
  source += vec2(2.6 + .52 * sin(t * .87), 3.2 + .48 * cos(t * .74));
  vec3 color = glassChamber(source, t, 6.4 / rate);
  gl_FragColor = vec4(sqrt(1. - exp(-color * 1.8)), 1.);
}
