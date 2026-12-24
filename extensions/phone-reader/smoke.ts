import { channelsShare } from "./src/channels-share.js";
import { readPhone } from "./src/reader.js";
import { operateWeChat } from "./src/wechat.js";

const url = process.argv[2];
if (!url) {
  throw new Error(
    "Usage: node --import tsx extensions/phone-reader/smoke.ts <url> [--short-link [--send-to-file-helper]] | --wechat",
  );
}
try {
  const options = {
    adbPath: process.env.OPENCLAW_PHONE_ADB_PATH,
    serial: process.env.OPENCLAW_PHONE_SERIAL,
  };
  if (process.argv.includes("--short-link")) {
    const share = await channelsShare(url, process.argv.includes("--send-to-file-helper"), options);
    console.log(JSON.stringify(share));
  } else if (url === "--wechat") {
    const { bounds, elements, truncated } = await operateWeChat({ action: "open" }, options);
    process.stdout.write(
      `${JSON.stringify({ bounds, elementCount: elements.length, truncated })}\n`,
    );
  } else {
    const result = await readPhone(url, {
      ...options,
      captureImages: process.argv.includes("--images"),
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  }
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
