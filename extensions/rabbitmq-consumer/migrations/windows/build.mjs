import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { buildSync } from "esbuild";
import JSZip from "jszip";

const dir = import.meta.dirname;
const output = path.resolve(process.argv[2]);
const preset = path.resolve(process.argv[3]);
if (process.platform !== "win32" || process.arch !== "x64") {
  throw new Error("Build with the x64 Node.js runtime on Windows");
}
const stage = path.join(output, "build");
fs.mkdirSync(stage, { recursive: true });
const node = fs.readFileSync(process.execPath);
fs.writeFileSync(path.join(stage, "node.gz"), gzipSync(node, { level: 6 }));
fs.writeFileSync(path.join(stage, "node.sha256"), createHash("sha256").update(node).digest("hex"));
const settings = JSON.parse(fs.readFileSync(preset, "utf8"));
if (
  !settings.endpoint ||
  !settings.bucket ||
  !settings.namespace ||
  !settings.runtime ||
  !settings.archive
) {
  throw new Error("Missing deployment preset");
}
fs.writeFileSync(
  path.join(stage, "defaults.json"),
  JSON.stringify({
    endpoint: settings.endpoint,
    bucket: settings.bucket,
    namespace: settings.namespace,
    runtime: settings.runtime,
    archive: settings.archive,
  }),
);
const result = buildSync({
  entryPoints: [path.join(dir, "bridge.ts")],
  outfile: path.join(stage, "engine.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  banner: {
    js: "import { createRequire as makeRequire } from 'node:module'; const require=makeRequire(import.meta.url);",
  },
  legalComments: "eof",
  metafile: true,
  minify: false,
});
const licenses = new Map();
for (const file of Object.keys(result.metafile.inputs)) {
  if (!file.includes("node_modules/")) {
    continue;
  }
  let location = path.dirname(path.resolve(file));
  while (location !== path.dirname(location)) {
    if (fs.existsSync(path.join(location, "package.json"))) {
      const pkg = JSON.parse(fs.readFileSync(path.join(location, "package.json"), "utf8"));
      if (pkg.name) {
        const license = fs
          .readdirSync(location)
          .filter((name) => /^(LICENSE|NOTICE|COPYING)(\..+)?$/iu.test(name));
        licenses.set(
          pkg.name + "@" + pkg.version,
          [
            pkg.license,
            ...license.map((name) => fs.readFileSync(path.join(location, name), "utf8")),
          ].join("\n"),
        );
        break;
      }
    }
    location = path.dirname(location);
  }
}
// Embed the exact renderer used by this build. The destination needs neither
// the Windows PDF feature nor a browser, npm installation or network access.
const resolve = createRequire(import.meta.url);
const pdf = new JSZip();
pdf.file("viewer.mjs", fs.readFileSync(path.join(dir, "pdf-viewer.mjs")));
for (const [pkg, files] of [
  [
    "pdfjs-dist",
    [
      "package.json",
      "LICENSE",
      "legacy/build/pdf.mjs",
      "legacy/build/pdf.worker.mjs",
      "standard_fonts",
      "cmaps",
      "wasm",
    ],
  ],
  [
    "@napi-rs/canvas",
    [
      "package.json",
      "LICENSE",
      "js-binding.js",
      "geometry.js",
      "index.js",
      "load-image.js",
      "node-canvas.js",
    ],
  ],
  ["@napi-rs/canvas-win32-x64-msvc", ["package.json", "icudtl.dat", "skia.win32-x64-msvc.node"]],
]) {
  const root = path.dirname(resolve.resolve(pkg + "/package.json"));
  const meta = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  for (const item of files) {
    const full = path.join(root, item);
    const names = fs.statSync(full).isDirectory()
      ? fs.readdirSync(full).map((name) => item + "/" + name)
      : [item];
    for (const name of names) {
      const bytes = fs.readFileSync(path.join(root, name));
      pdf.file("node_modules/" + pkg + "/" + name, bytes);
      if (path.basename(name).startsWith("LICENSE")) {
        licenses.set(pkg + "@" + meta.version + " " + name, bytes.toString("utf8"));
      }
    }
  }
}
fs.writeFileSync(
  path.join(stage, "pdf.zip"),
  await pdf.generateAsync({
    type: "nodebuffer",
    compression: "DEFLATE",
    compressionOptions: { level: 6 },
  }),
);
const notices = [
  "OpenClaw\n" + fs.readFileSync(path.resolve(dir, "../../../../LICENSE"), "utf8"),
  "Node.js " +
    process.version +
    "\n" +
    fs.readFileSync(path.join(output, "NODE-LICENSE.txt"), "utf8"),
  ...[...licenses.keys()]
    .toSorted((a, b) => a.localeCompare(b, "en"))
    .map((k) => k + "\n" + licenses.get(k)),
].join("\n\n");
fs.writeFileSync(path.join(stage, "NOTICES.txt"), notices);
const csc = path.join(process.env.SystemRoot, "Microsoft.NET/Framework64/v4.0.30319/csc.exe");
const resources = [
  "engine.mjs",
  "node.gz",
  "node.sha256",
  "defaults.json",
  "NOTICES.txt",
  "pdf.zip",
];
const kits = path.join(process.env["ProgramFiles(x86)"], "Windows Kits", "10", "UnionMetadata");
const sdk = fs
  .readdirSync(kits)
  .filter((name) => /^10\.0\.\d+\.\d+$/u.test(name))
  .toSorted((a, b) => b.localeCompare(a, "en", { numeric: true }))[0];
if (!sdk) {
  throw new Error("Install Windows 10/11 SDK metadata for image decoding");
}
const args = [
  "/nologo",
  "/codepage:65001",
  "/platform:x64",
  "/optimize+",
  "/reference:System.Windows.Forms.dll",
  "/reference:System.Web.Extensions.dll",
  "/reference:System.Drawing.dll",
  "/reference:System.IO.Compression.dll",
  "/reference:System.Xml.Linq.dll",
  "/reference:System.Runtime.dll",
  "/reference:System.Runtime.InteropServices.WindowsRuntime.dll",
  "/reference:System.Runtime.WindowsRuntime.dll",
  "/reference:System.Threading.Tasks.dll",
  "/reference:System.IO.dll",
  "/reference:" + path.join(kits, sdk, "Windows.winmd"),
  ...resources.map((name) => "/resource:" + name + "," + name),
  path.join(dir, "Engine.cs"),
  path.join(dir, "Gui.cs"),
  path.join(dir, "Browser.cs"),
  path.join(dir, "Preview.cs"),
  path.join(dir, "PdfRenderer.cs"),
];
fs.writeFileSync(path.join(stage, "compiler.json"), JSON.stringify({ csc, args }));
execFileSync(
  csc,
  ["/target:winexe", "/out:" + path.join(output, "OpenClaw-Migrate.exe"), ...args],
  { cwd: stage, stdio: "inherit", windowsHide: true },
);
console.log("Built Windows x64 migration assistant with " + licenses.size + " dependency notices");
