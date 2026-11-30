import { onCleanup } from "solid-js";
import fragment from "./wallpaper-scene.glsl?raw";

const vertex = `
attribute vec2 position;
void main() { gl_Position = vec4(position, 0., 1.); }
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
    if (!lastDraw || now - lastDraw >= 1000 / 24 - 1) {
      // Use wall time rather than slowing the camera on low-power renderers.
      // refresh() resets lastDraw when the document is hidden or motion changes.
      if (lastDraw && !motion.matches) elapsed += (now - lastDraw) / 1000;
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
    const scale = Math.min(1, 896 / cssWidth, 512 / cssHeight);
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
