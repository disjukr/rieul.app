import { onCleanup } from "solid-js";
import fragment from "./wallpaper-scene.glsl?raw";

const vertex = `
attribute vec2 position;
void main() { gl_Position = vec4(position, 0., 1.); }
`;

const compositeFragment = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
uniform vec2 resolution;
uniform sampler2D scene;
uniform float rate;

vec3 glow(vec2 at) {
  vec3 c = texture2D(scene, at).rgb;
  return c * smoothstep(.63, .95, max(c.r, max(c.g, c.b)));
}
vec3 flare(vec2 at) {
  vec3 c = texture2D(scene, at).rgb;
  float peak = max(c.r, max(c.g, c.b));
  float middle = c.r + c.g + c.b - peak - min(c.r, min(c.g, c.b));
  return c * smoothstep(.89, 1., peak) * smoothstep(.76, .96, middle);
}
vec3 spoke(vec2 uv, vec2 axis) {
  return (flare(uv + 3. * axis) + flare(uv - 3. * axis)) * .12
       + (flare(uv + 6. * axis) + flare(uv - 6. * axis)) * .064
       + (flare(uv + 10. * axis) + flare(uv - 10. * axis)) * .026;
}
void main() {
  vec2 u = gl_FragCoord.xy - 12.;
  float edge = min(u.y, min(dot(u, vec2(.8660254, -.5)),
                      dot(vec2(rate, 0.) - u, vec2(.8660254, .5))));
  // No display sample can reach here, even with bilinear filtering.
  if (edge < -2.) {
    gl_FragColor = vec4(0., 0., 0., 1.);
    return;
  }
  vec2 uv = gl_FragCoord.xy / resolution;
  vec2 d = vec2(1.) / resolution;
  vec3 sharp = texture2D(scene, uv).rgb;
  vec3 halo = glow(uv + vec2(2., 0.) * d) + glow(uv - vec2(2., 0.) * d)
            + glow(uv + vec2(0., 2.) * d) + glow(uv - vec2(0., 2.) * d);
  vec3 scatter = glow(uv + vec2(4., 2.) * d) + glow(uv - vec2(4., 2.) * d)
               + glow(uv + vec2(-2., 4.) * d) + glow(uv - vec2(-2., 4.) * d);
  // Lens diffraction: a tiny cross on near-white glints, not every gem.
  vec3 star = spoke(uv, vec2(.970, .242) * d)
            + spoke(uv, vec2(-.242, .970) * d) * .70;
  gl_FragColor = vec4(sharp + halo * .091 + scatter * .040 + star, 1.);
}
`;

const mirrorVertex = `
attribute vec2 position;
attribute vec2 source;
uniform vec2 resolution;
uniform float rate;
uniform vec2 atlasSize;
uniform vec4 mirrorPose;
uniform float mirrorScale;
#ifdef GL_FRAGMENT_PRECISION_HIGH
varying highp vec2 uv;
#else
varying mediump vec2 uv;
#endif
varying mediump vec2 lensPoint;
varying mediump vec2 screenPoint;
varying mediump vec3 mirrorBarycentric;
void main() {
  mat2 inverseAngle = mat2(mirrorPose.z, -mirrorPose.w, mirrorPose.w, mirrorPose.z);
  vec2 p = inverseAngle * position / mirrorScale + mirrorPose.xy;
  gl_Position = vec4(p * vec2(2. * resolution.y / resolution.x, 2.) + vec2(.16, 0.), 0., 1.);
  screenPoint = gl_Position.xy;
  uv = (source * rate + 12.) / atlasSize;
  lensPoint = p - mirrorPose.xy * .65;
  vec2 weights = vec2(source.x - source.y * .5773503, source.y * 1.1547005);
  mirrorBarycentric = vec3(1. - weights.x - weights.y, weights);
}
`;

const mirrorFragment = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
uniform sampler2D scene;
#ifdef GL_FRAGMENT_PRECISION_HIGH
varying highp vec2 uv;
#else
varying mediump vec2 uv;
#endif
varying mediump vec2 lensPoint;
varying mediump vec2 screenPoint;
varying mediump vec3 mirrorBarycentric;
vec3 gradeContrast(vec3 color) {
  float lightness = dot(color, vec3(.2126, .7152, .0722));
  float levels = clamp((lightness - .07) / .83, 0., 1.);
  float graded = mix(levels, smoothstep(0., 1., levels), .50);
  // Compress chroma near white so bright facets stay within the display gamut.
  vec3 chroma = color - vec3(lightness);
  float peak = max(chroma.r, max(chroma.g, chroma.b));
  float gain = min(graded / max(lightness, .001), (1. - graded) / max(peak, .001));
  return vec3(graded) + chroma * gain;
}

void main() {
  float lens = 1. - .80 * smoothstep(.29, .93, length(lensPoint));
  float edge = min(mirrorBarycentric.x, min(mirrorBarycentric.y, mirrorBarycentric.z));
  float vignette = mix(.68, 1., smoothstep(0., .19, edge));
  float seam = 1.;
  if (edge < .032) {
    // Along an edge, the largest barycentric weight is .5 at its midpoint and 1 at a vertex.
    float corner = max(mirrorBarycentric.x, max(mirrorBarycentric.y, mirrorBarycentric.z));
    float alongEdge = mix(.35, 1., smoothstep(.5, .95, corner));
    float fromScreenCenter = mix(.25, 1., smoothstep(.02, .81, dot(screenPoint, screenPoint)));
    float core = exp2(-520. * max(0., edge));
    float transition = 1. - smoothstep(0., .032, edge);
    seam -= .36 * alongEdge * fromScreenCenter * transition * mix(.12, 1., core);
  }
  vec3 color = texture2D(scene, uv).rgb * sqrt(lens) * vignette * seam;
  gl_FragColor = vec4(gradeContrast(color), 1.);
}
`;

// Color the corners along both axes. Adjacent triangles share the same
// source edge, making the entire tessellation a single hardware draw.
function mirrorMesh(radius: number) {
  const vertices: number[] = [];
  const root = Math.sqrt(3) / 2;
  function corner(x: number, y: number) {
    const c = (((x - y) % 3) + 3) % 3;
    vertices.push(
      x + y * 0.5,
      y * root,
      c === 0 ? 0 : c === 1 ? 1 : 0.5,
      c === 2 ? root : 0,
    );
  }
  for (let y = -radius; y < radius; y += 1) {
    for (let x = -radius; x < radius; x += 1) {
      corner(x, y);
      corner(x + 1, y);
      corner(x, y + 1);
      corner(x + 1, y + 1);
      corner(x, y + 1);
      corner(x + 1, y);
    }
  }
  return new Float32Array(vertices);
}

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
  let pixelRatio = matchMedia(`(resolution: ${devicePixelRatio}dppx)`);
  let frame = 0;
  let elapsed = 0;
  let lastDraw = 0;
  let cssWidth = 0;
  let cssHeight = 0;

  function compile(type: number, source: string) {
    const shader = gl.createShader(type);
    if (!shader) return;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (gl.getShaderParameter(shader, gl.COMPILE_STATUS)) return shader;
    gl.deleteShader(shader);
  }

  function link(source: string, vs: WebGLShader) {
    const fs = compile(gl.FRAGMENT_SHADER, source);
    if (!fs) return;
    const program = gl.createProgram();
    if (program) {
      gl.attachShader(program, vs);
      gl.attachShader(program, fs);
      gl.bindAttribLocation(program, 0, "position");
      gl.bindAttribLocation(program, 1, "source");
      gl.linkProgram(program);
    }
    gl.deleteShader(fs);
    if (program && gl.getProgramParameter(program, gl.LINK_STATUS)) {
      return {
        program,
        size: gl.getUniformLocation(program, "resolution"),
        time: gl.getUniformLocation(program, "time"),
        rate: gl.getUniformLocation(program, "rate"),
        atlasSize: gl.getUniformLocation(program, "atlasSize"),
        mirrorPose: gl.getUniformLocation(program, "mirrorPose"),
        mirrorScale: gl.getUniformLocation(program, "mirrorScale"),
      };
    }
    if (program) gl.deleteProgram(program);
  }

  function framebuffer() {
    const texture = gl.createTexture();
    const target = gl.createFramebuffer();
    if (!texture || !target) {
      if (texture) gl.deleteTexture(texture);
      if (target) gl.deleteFramebuffer(target);
      return;
    }
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return { texture, target };
  }

  type Pass = NonNullable<ReturnType<typeof link>>;
  type Target = NonNullable<ReturnType<typeof framebuffer>>;

  function free(target?: Target) {
    if (!target) return;
    gl.deleteTexture(target.texture);
    gl.deleteFramebuffer(target.target);
  }

  function setup() {
    const vs = compile(gl.VERTEX_SHADER, vertex);
    if (!vs) return;
    const scene = link(fragment, vs);
    const mirrorVS = compile(gl.VERTEX_SHADER, mirrorVertex);
    const display = mirrorVS && link(mirrorFragment, mirrorVS);
    if (mirrorVS) gl.deleteShader(mirrorVS);
    const post = link(compositeFragment, vs);
    gl.deleteShader(vs);
    const buffer = gl.createBuffer();
    const mesh = gl.createBuffer();
    const raw = framebuffer();
    const bloom = post && framebuffer();
    if (!scene || !display || !buffer || !raw || !mesh) {
      for (const pass of [scene, display, post]) {
        if (pass) gl.deleteProgram(pass.program);
      }
      if (buffer) gl.deleteBuffer(buffer);
      if (mesh) gl.deleteBuffer(mesh);
      free(raw);
      free(bloom);
      return;
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 3, -1, -1, 3]),
      gl.STATIC_DRAW,
    );
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    return {
      scene,
      display,
      post,
      buffer,
      mesh,
      radius: 0,
      meshCount: 0,
      raw,
      bloom,
      maxSize: Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)),
      rate: 0,
      atlasWidth: 0,
      atlasHeight: 0,
      sceneReady: false,
      bloomReady: false,
    };
  }

  function allocate(target: Target, width: number, height: number) {
    gl.bindTexture(gl.TEXTURE_2D, target.texture);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      width,
      height,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      null,
    );
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.target);
    gl.framebufferTexture2D(
      gl.FRAMEBUFFER,
      gl.COLOR_ATTACHMENT0,
      gl.TEXTURE_2D,
      target.texture,
      0,
    );
    return (
      gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE
    );
  }

  function draw(
    pass: Pass,
    target: Target | undefined,
    input: Target | undefined,
    width: number,
    height: number,
  ) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, target?.target ?? null);
    gl.bindTexture(gl.TEXTURE_2D, input?.texture ?? null);
    gl.viewport(0, 0, width, height);
    gl.useProgram(pass.program);
    gl.uniform2f(pass.size, width, height);
    if (pass.time) gl.uniform1f(pass.time, elapsed);
    if (pass.rate) gl.uniform1f(pass.rate, shader!.rate);
    if (pass.atlasSize)
      gl.uniform2f(pass.atlasSize, shader!.atlasWidth, shader!.atlasHeight);
    if (pass.mirrorPose && pass.mirrorScale) {
      // Animate the mirror chamber independently of its contents. Pose
      // is calculated once per frame, not per physical display pixel.
      const t = elapsed * 0.34;
      const angle = 0.15 + 0.1 * t + 0.065 * Math.sin(0.56 * t);
      gl.uniform4f(
        pass.mirrorPose,
        0.07 * Math.sin(0.36 * t) + 0.019 * Math.sin(0.88 * t),
        0.063 * Math.sin(0.46 * t) - 0.016 * Math.sin(0.81 * t),
        Math.cos(angle),
        Math.sin(angle),
      );
      gl.uniform1f(
        pass.mirrorScale,
        1.69 + 0.15 * Math.sin(0.44 * t) + 0.045 * Math.sin(0.89 * t),
      );
    }
    if (pass === shader!.display) {
      const { mesh } = shader!;
      gl.bindBuffer(gl.ARRAY_BUFFER, mesh);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 16, 0);
      gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 16, 8);
      gl.drawArrays(gl.TRIANGLES, 0, shader!.meshCount);
    } else {
      gl.bindBuffer(gl.ARRAY_BUFFER, shader!.buffer);
      gl.disableVertexAttribArray(1);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
  }

  let shader = setup();
  function paint(now: number) {
    frame = 0;
    if (
      !shader ||
      !cssWidth ||
      !cssHeight ||
      document.hidden ||
      forcedColors.matches
    )
      return;

    if (lastDraw && !motion.matches) elapsed += (now - lastDraw) / 1000;
    lastDraw = now;
    const width = Math.max(1, Math.round(cssWidth * devicePixelRatio));
    const height = Math.max(1, Math.round(cssHeight * devicePixelRatio));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }

    // The mirror mesh stays at native resolution. Sample its shared optics
    // texture below the largest projected mirror size and filter it on display.
    const opticalRate = Math.ceil(height * .63 / 1.49);
    const opticalBudget = width * height >= 6000000 ? 608 : 672;
    const rate = Math.min(shader.maxSize - 24, opticalBudget, opticalRate);
    if (shader.rate !== rate) {
      shader.rate = rate;
      shader.atlasWidth = rate + 24;
      shader.atlasHeight = Math.ceil(rate * 0.8660254) + 24;
      shader.sceneReady = allocate(
        shader.raw,
        shader.atlasWidth,
        shader.atlasHeight,
      );
      shader.bloomReady =
        !!shader.bloom &&
        shader.sceneReady &&
        allocate(shader.bloom, shader.atlasWidth, shader.atlasHeight);
    }

    const radius =
      Math.ceil(2.2 * Math.hypot((0.58 * width) / height + 0.1, 0.59)) + 1;
    if (radius > 64) {
      // An effectively collapsed viewport doesn't need a large mirror mesh.
      delete canvas.dataset.rendered;
      return;
    }
    if (shader.radius !== radius) {
      shader.radius = radius;
      const vertices = mirrorMesh(radius);
      shader.meshCount = vertices.length / 4;
      gl.bindBuffer(gl.ARRAY_BUFFER, shader.mesh);
      gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);
    }
    if (!shader.sceneReady) {
      delete canvas.dataset.rendered;
      return;
    }

    draw(
      shader.scene,
      shader.raw,
      undefined,
      shader.atlasWidth,
      shader.atlasHeight,
    );
    if (shader.bloomReady && shader.post && shader.bloom) {
      draw(
        shader.post,
        shader.bloom,
        shader.raw,
        shader.atlasWidth,
        shader.atlasHeight,
      );
    }
    draw(
      shader.display,
      undefined,
      shader.bloomReady ? shader.bloom : shader.raw,
      width,
      height,
    );
    if (!canvas.dataset.rendered) canvas.dataset.rendered = "true";
    if (!motion.matches) frame = requestAnimationFrame(paint);
  }
  function refresh() {
    cancelAnimationFrame(frame);
    frame = 0;
    lastDraw = 0;
    if (shader && !document.hidden && !forcedColors.matches) {
      frame = requestAnimationFrame(paint);
    }
  }
  function dprChanged() {
    pixelRatio.removeEventListener("change", dprChanged);
    pixelRatio = matchMedia(`(resolution: ${devicePixelRatio}dppx)`);
    pixelRatio.addEventListener("change", dprChanged);
    refresh();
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
  const observer = new ResizeObserver(([entry]) => {
    if (!entry) return;
    cssWidth = entry.contentRect.width;
    cssHeight = entry.contentRect.height;
    refresh();
  });
  observer.observe(canvas);
  document.addEventListener("visibilitychange", refresh);
  motion.addEventListener("change", refresh);
  forcedColors.addEventListener("change", refresh);
  pixelRatio.addEventListener("change", dprChanged);
  canvas.addEventListener("webglcontextlost", lost);
  canvas.addEventListener("webglcontextrestored", restored);
  refresh();
  return () => {
    cancelAnimationFrame(frame);
    observer.disconnect();
    document.removeEventListener("visibilitychange", refresh);
    motion.removeEventListener("change", refresh);
    forcedColors.removeEventListener("change", refresh);
    pixelRatio.removeEventListener("change", dprChanged);
    canvas.removeEventListener("webglcontextlost", lost);
    canvas.removeEventListener("webglcontextrestored", restored);
    if (!shader) return;
    gl.deleteProgram(shader.scene.program);
    gl.deleteProgram(shader.display.program);
    if (shader.post) gl.deleteProgram(shader.post.program);
    free(shader.raw);
    free(shader.bloom);
    gl.deleteBuffer(shader.buffer);
    gl.deleteBuffer(shader.mesh);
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
