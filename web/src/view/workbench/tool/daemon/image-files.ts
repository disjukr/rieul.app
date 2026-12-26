import type { DaemonImage } from "../../../../protocol/generated/rpc.ts";

export const iconAccept = ".svg,.png,image/svg+xml,image/png";
export const photoAccept = "image/jpeg,image/png,image/webp";

function encode(canvas: HTMLCanvasElement, type: string, quality?: number) {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob?.type === type && blob.size) resolve(blob);
        else reject(new Error("This browser could not encode the image."));
      },
      type,
      quality,
    );
  });
}

function isPng(bytes: Uint8Array) {
  return [137, 80, 78, 71, 13, 10, 26, 10].every((b, i) => bytes[i] === b);
}

async function prepareSvg(file: File): Promise<DaemonImage> {
  if (file.size > 64 * 1024)
    throw new Error("SVG icons must be at most 64 KiB.");
  const data = new Uint8Array(await file.arrayBuffer());
  // Decode as an isolated image, never parse user markup into the document.
  // The daemon enforces the static subset and serializes the final vector.
  const url = URL.createObjectURL(new Blob([data], { type: "image/svg+xml" }));
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
  } catch {
    throw new Error("Choose a valid SVG icon with a viewBox.");
  } finally {
    URL.revokeObjectURL(url);
  }
  return { type: "svg", data };
}

export async function prepareDaemonImage(
  kind: "icon" | "photo",
  file: File,
): Promise<DaemonImage> {
  if (!file.size) throw new Error("Choose a non-empty image file.");
  const icon = kind === "icon";
  const header = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  if (icon && !isPng(header)) {
    if (file.type === "image/svg+xml" || /\.svg$/i.test(file.name))
      return prepareSvg(file);
    throw new Error("Choose an SVG or PNG icon.");
  }
  if (!icon) {
    const jpeg = header[0] === 255 && header[1] === 216;
    const webp = /^RIFF[\s\S]{4}WEBP$/.test(String.fromCharCode(...header));
    if (!jpeg && !webp && !isPng(header))
      throw new Error("Choose a JPEG, PNG or WebP photo.");
  }

  const bitmap = await createImageBitmap(file, {
    imageOrientation: "from-image",
  }).catch(() => {
    throw new Error("Could not read the image. Choose another file.");
  });
  const canvas = document.createElement("canvas");
  try {
    const scale = Math.min(
      1,
      (icon ? 128 : 1600) / Math.max(bitmap.width, bitmap.height),
    );
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.width = icon ? Math.max(width, height) : width;
    canvas.height = icon ? canvas.width : height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Could not resize the image.");
    if (!icon) {
      context.fillStyle = "#fff";
      context.fillRect(0, 0, width, height);
    }
    context.imageSmoothingQuality = "high";
    context.drawImage(
      bitmap,
      Math.floor((canvas.width - width) / 2),
      Math.floor((canvas.height - height) / 2),
      width,
      height,
    );
    if (icon) {
      const blob = await encode(canvas, "image/png");
      if (blob.size > 96 * 1024)
        throw new Error("PNG icons must be at most 96 KiB.");
      return { type: "png", data: new Uint8Array(await blob.arrayBuffer()) };
    }
    for (const quality of [0.93, 0.86, 0.78, 0.68, 0.55, 0.4]) {
      const blob = await encode(canvas, "image/jpeg", quality);
      if (blob.size <= 1024 * 1024)
        return { type: "jpeg", data: new Uint8Array(await blob.arrayBuffer()) };
    }
    throw new Error("The photo is too large. Choose a smaller image.");
  } finally {
    bitmap.close();
    canvas.width = canvas.height = 0;
  }
}
