// Only stdin supplies document bytes and page numbers. Use bundled local
// fonts and maps, without JavaScript actions, link navigation or URL loading.
import path from "node:path";
import { createCanvas } from "@napi-rs/canvas";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";

const input = process.stdin[Symbol.asyncIterator]();
let pending = Buffer.alloc(0);
async function read(length) {
  const output = Buffer.allocUnsafe(length);
  for (let offset = 0; offset < length; ) {
    if (!pending.length) {
      const packet = await input.next();
      if (packet.done) {
        throw new Error("End of input");
      }
      pending = packet.value;
    }
    const size = Math.min(pending.length, length - offset);
    pending.copy(output, offset, 0, size);
    pending = pending.subarray(size);
    offset += size;
  }
  return output;
}
const local = (name) =>
  path.join(import.meta.dirname, "node_modules", "pdfjs-dist", name).replaceAll("\\", "/") + "/";
async function main() {
  const length = (await read(4)).readUInt32LE();
  if (!length || length > 64 * 1024 * 1024) {
    throw new Error("Invalid length");
  }
  const task = getDocument({
    data: new Uint8Array(await read(length)),
    isEvalSupported: false,
    disableFontFace: true,
    useWorkerFetch: false,
    verbosity: 0,
    maxImageSize: 24000000,
    standardFontDataUrl: local("standard_fonts"),
    cMapUrl: local("cmaps"),
    cMapPacked: true,
    wasmUrl: local("wasm"),
  });
  const doc = await task.promise;
  try {
    for (;;) {
      const index = (await read(4)).readUInt32LE();
      if (index >= doc.numPages) {
        return;
      }
      const page = await doc.getPage(index + 1);
      const dimensions = page.getViewport({ scale: 1 });
      const scale = Math.min(1500 / dimensions.width, 2000 / dimensions.height);
      if (!(scale > 0 && Number.isFinite(scale))) {
        throw new Error("Invalid page");
      }
      const viewport = page.getViewport({ scale });
      const canvas = createCanvas(
        Math.max(1, Math.floor(viewport.width)),
        Math.max(1, Math.floor(viewport.height)),
      );
      await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
      const png = canvas.toBuffer("image/png");
      process.stdout.write("PAGE " + doc.numPages + " " + png.toString("base64") + "\n");
      page.cleanup();
    }
  } finally {
    await task.destroy();
  }
}
main().catch(() => {
  process.exitCode = 1;
  process.stdin.destroy();
});
