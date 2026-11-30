import { onCleanup } from "solid-js";

const vertex = `
attribute vec2 position;
void main() { gl_Position = vec4(position, 0., 1.); }
`;

const fragment = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
uniform vec2 resolution;
uniform float time;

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

float fbm(vec2 p) {
  float a = .53;
  float v = 0.;
  for (int i = 0; i < 4; ++i) {
    v += a * noise(p);
    p = mat2(1.65, 1.12, -1.12, 1.65) * p + 9.;
    a *= .47;
  }
  return v;
}

// World coordinates preserve the central composition on both portrait and
// landscape viewports. All color and geometry are generated in the shader.
float ridge(float x, float layer) {
  float side = mod(layer, 2.) * 2. - 1.;
  float profile = smoothstep(-.22, .90, x * side + .18);
  float peaks = fbm(vec2(x * (2.6 + layer * .26) + 13., layer * 5.7));
  float rocks = noise(vec2(x * 39., layer * 9.));
  return -.018 - layer * .022 + profile * (.12 + layer * .038 + peaks * .22)
    + peaks * .085 + rocks * (.005 + layer * .001);
}

vec3 atmosphere(vec2 p) {
  vec2 sun = vec2(.19, .14);
  vec3 color = mix(vec3(.88, .66, .51), vec3(.19, .32, .47),
    smoothstep(-.055, .62, p.y));
  float halo = exp(-length((p - sun) * vec2(1.0, 1.8)) * 5.0);
  color += vec3(.43, .26, .13) * halo;
  float cloud = fbm(vec2(p.x * 3.9 + time * .036, p.y * 12.5 + 8.));
  float wisps = smoothstep(.43, .75, cloud) * smoothstep(.025, .44, p.y);
  return mix(color, vec3(.84, .73, .67), wisps * .62);
}

void main() {
  vec2 p = (gl_FragCoord.xy - resolution * vec2(.5, .43)) / resolution.y;
  float aa = 1.25 / resolution.y;
  float depth = max(-p.y, 0.);
  // Perspective-compressed ripples near the horizon, looser in the foreground.
  vec2 water = vec2(p.x / (.18 + depth * 2.2), log(1. + depth * 10.));
  float swell = noise(water * vec2(11., 39.) + vec2(time * .23, time * .50)) - .5;
  vec2 mirrored = vec2(p.x + swell * depth * .09, depth * 1.07);
  vec3 color = atmosphere(p);
  float waterMask = 1. - smoothstep(-aa, aa, p.y);
  vec3 reflection = atmosphere(mirrored);
  for (int i = 0; i < 5; ++i) {
    float layer = float(i);
    float base = -.027 - .031 * layer;
    float crest = ridge(p.x, layer);
    float land = smoothstep(base - aa, base + aa, p.y)
      * (1. - smoothstep(crest - aa, crest + aa, p.y));
    vec3 stone = mix(vec3(.49, .47, .51), vec3(.10, .18, .23), layer / 4.);
    float texture = fbm(vec2(p.x * (22. + layer), p.y * 18. + layer * 7.));
    stone += (texture - .5) * (.055 + layer * .035);
    float fog = noise(vec2(p.x * 6. - time * .033, layer * 4. + p.y * 33.));
    stone = mix(stone, vec3(.77, .71, .68),
      exp(-max(0., p.y - base) * 26.) * (.15 + fog * .39));
    color = mix(color, stone, land);
    waterMask *= 1. - land;

    float reflectedHeight = base * 2. - p.y;
    float reflectedCrest = ridge(mirrored.x, layer);
    float reflected = (1. - smoothstep(reflectedCrest - .012, reflectedCrest + .012, reflectedHeight))
      * (1. - smoothstep(base - aa, base + aa, p.y));
    reflection = mix(reflection, stone, reflected * .76);
  }
  reflection = mix(reflection, vec3(.15, .25, .31), .23 + depth * .52);
  reflection += swell * (.035 + depth * .14);
  color = mix(color, reflection, waterMask);
  color += (hash(gl_FragCoord.xy) - .5) * .023;
  color *= 1. - min(.20, dot(p * vec2(.38, .60), p * vec2(.38, .60)));
  gl_FragColor = vec4(color, 1.);
}
`;

function start(canvas: HTMLCanvasElement) {
  const context = canvas.getContext("webgl", {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    powerPreference: "low-power",
  });
  if (!context) return;
  const gl = context;

  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  const forcedColors = matchMedia("(forced-colors: active)");
  let frame = 0;
  let elapsed = 0;
  let lastDraw = 0;
  let width = 0;
  let height = 0;

  function compile(type: number, source: string) {
    const shader = gl.createShader(type);
    if (!shader) return;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (gl.getShaderParameter(shader, gl.COMPILE_STATUS)) return shader;
    gl.deleteShader(shader);
  }

  function setup() {
    const vs = compile(gl.VERTEX_SHADER, vertex);
    const fs = compile(gl.FRAGMENT_SHADER, fragment);
    const program = gl.createProgram();
    const buffer = gl.createBuffer();
    if (program && vs && fs) {
      gl.attachShader(program, vs);
      gl.attachShader(program, fs);
      gl.linkProgram(program);
    }
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    if (
      !program ||
      !buffer ||
      !gl.getProgramParameter(program, gl.LINK_STATUS)
    ) {
      if (program) gl.deleteProgram(program);
      if (buffer) gl.deleteBuffer(buffer);
      return;
    }
    gl.useProgram(program);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 3, -1, -1, 3]),
      gl.STATIC_DRAW,
    );
    const position = gl.getAttribLocation(program, "position");
    gl.enableVertexAttribArray(position);
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
    return {
      program,
      buffer,
      size: gl.getUniformLocation(program, "resolution"),
      time: gl.getUniformLocation(program, "time"),
    };
  }
  let shader = setup();
  function paint(now: number) {
    frame = 0;
    if (!shader || !width || !height || document.hidden || forcedColors.matches)
      return;
    if (!lastDraw || now - lastDraw >= 1000 / 25 - 1) {
      if (lastDraw && !motion.matches)
        elapsed += Math.min(0.1, (now - lastDraw) / 1000);
      lastDraw = now;
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      gl.viewport(0, 0, width, height);
      gl.uniform2f(shader.size, width, height);
      gl.uniform1f(shader.time, elapsed);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      if (!canvas.dataset.rendered) canvas.dataset.rendered = "true";
    }
    if (!motion.matches) frame = requestAnimationFrame(paint);
  }
  function refresh() {
    cancelAnimationFrame(frame);
    frame = 0;
    lastDraw = 0;
    if (shader && !document.hidden && !forcedColors.matches)
      frame = requestAnimationFrame(paint);
  }
  function lost(event: Event) {
    event.preventDefault();
    shader = undefined;
    delete canvas.dataset.rendered;
    refresh();
  }
  function restored() {
    shader = setup();
    refresh();
  }
  // A background doesn't need to fill the device's physical pixel grid.
  const observer = new ResizeObserver(([entry]) => {
    if (!entry) return;
    const { width: cssWidth, height: cssHeight } = entry.contentRect;
    const scale = Math.min(1, 1100 / cssWidth, 640 / cssHeight);
    width = Math.round(cssWidth * scale);
    height = Math.round(cssHeight * scale);
    refresh();
  });
  observer.observe(canvas);
  document.addEventListener("visibilitychange", refresh);
  motion.addEventListener("change", refresh);
  forcedColors.addEventListener("change", refresh);
  canvas.addEventListener("webglcontextlost", lost);
  canvas.addEventListener("webglcontextrestored", restored);
  refresh();
  return () => {
    cancelAnimationFrame(frame);
    observer.disconnect();
    document.removeEventListener("visibilitychange", refresh);
    motion.removeEventListener("change", refresh);
    forcedColors.removeEventListener("change", refresh);
    canvas.removeEventListener("webglcontextlost", lost);
    canvas.removeEventListener("webglcontextrestored", restored);
    if (shader) {
      gl.deleteProgram(shader.program);
      gl.deleteBuffer(shader.buffer);
    }
  };
}

export function WorkbenchWallpaper() {
  let stop: (() => void) | undefined;
  onCleanup(() => stop?.());
  return (
    <div class="app-wallpaper" aria-hidden="true">
      <canvas
        ref={(canvas) => {
          stop = start(canvas);
        }}
      />
    </div>
  );
}
