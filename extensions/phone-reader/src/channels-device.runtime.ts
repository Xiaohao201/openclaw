import { createHash } from "node:crypto";
import sharp from "sharp";
import type { ShareDevice, parseClipboard } from "./channels-share.js";
import { type acquirePhone, PhoneError, weChatWindow } from "./reader.js";
import { readScreenshotBuffer } from "./screenshots.runtime.js";

// WeChat 8.0.81 on the ANE-AL00 exposes only a zero-sized accessibility root.
// Match exact thresholded control masks on this layout. Never tap by position alone.
// Format: left, top, width, height, red threshold, first 96 bits of the mask digest.
type Control = readonly [number, number, number, number, number, string];
const controls = {
  search: [852, 116, 93, 83, 150, "4a64a1b1f5cc6656b02e7436"],
  helperResult: [32, 308, 450, 215, 150, "e7c34d634fe1b8afcea444b3"],
  title: [360, 116, 360, 80, 150, "06381c42e2e90e2ca10e24e6"],
  toolbar: [855, 2160, 203, 90, 150, "786d9c0ab8816479b26f78eb"],
  microphone: [744, 2150, 98, 98, 150, "85f61699e65c7bd63031d576"],
  send: [921, 2160, 127, 90, 180, "786f710a34fecdb9c64dd207"],
  channelsPrefix: [190, 1488, 625, 55, 120, "9fb35dbcea4063e4cb0665a6"],
  copyText: [207, 896, 73, 110, 150, "4fce11a91ca31f73c6ff8e3b"],
  forward: [663, 1766, 78, 78, 150, "cca7bb0b7ab8432890053e2c"],
  cancel: [475, 2170, 130, 73, 150, "46a045a3941b4e891519f58d"],
  floating: [53, 1838, 107, 108, 150, "0ef3b7d694ede3e1b9acd59d"],
  copyIcon: [925, 1852, 95, 86, 150, "f2bde0f565bd5189b90cfaa1"],
  copyLabel: [905, 1985, 130, 56, 150, "38bfa3981989d6336d5279c4"],
} as const satisfies Record<string, Control>;

type Phone = Awaited<ReturnType<typeof acquirePhone>>;
const home = ".ui.LauncherUI";
const search = ".plugin.fts.ui.FTSMainUI";
const chat = ".ui.chatting.ChattingUI";
const video = ".plugin.finder.ui.FinderShareFeedRelUI";
function stop(stage: string): never {
  throw new PhoneError(
    "result_unconfirmed",
    "WeChat stopped at " +
      stage +
      ". Check the phone before retrying. Do not resend automatically.",
  );
}
function mask(rgb: Buffer, [x, y, w, h, threshold]: Control, dy = 0) {
  const output = Buffer.alloc(w * h);
  for (let i = 0; i < output.length; i++) {
    output[i] = rgb[((y + dy + Math.floor(i / w)) * 1080 + x + (i % w)) * 3] > threshold ? 1 : 0;
  }
  return createHash("sha256").update(output).digest("hex").slice(0, 24);
}
function matches(rgb: Buffer, name: keyof typeof controls, dy = 0) {
  const control = controls[name];
  return mask(rgb, control, dy) === control[5];
}
function latestBubble(rgb: Buffer) {
  // The last outgoing message is anchored above the composer. Its height varies by line count.
  for (let offset = -354; offset <= 236; offset += 59) {
    if (matches(rgb, "channelsPrefix", offset)) {
      const bottom = 2095;
      for (let y = 1495 + offset; y < bottom - 10; y += 10) {
        const pixel = (y * 1080 + 185) * 3;
        if (rgb[pixel + 1] < 200 || rgb[pixel] > 180 || rgb[pixel + 2] > 160) {
          return;
        }
      }
      const hash = createHash("sha256");
      for (let y = 1488 + offset; y < bottom; y++) {
        hash.update(rgb.subarray((y * 1080 + 192) * 3, (y * 1080 + 895) * 3));
      }
      return { offset, hash: hash.digest("hex") };
    }
  }
  return;
}

export function createShareDevice(
  phone: Phone,
  adb: string,
  decode: typeof parseClipboard,
): ShareDevice {
  const { shell, pause } = phone;
  let selected: ReturnType<typeof latestBubble>;
  let fromSearch = false;
  let copiedAt: bigint | undefined;
  const focus = async () => weChatWindow(await shell("dumpsys", "window"))?.id;
  const inPage = (id: string | undefined, page: string) => id?.endsWith(page + "}");
  async function frame(page: string) {
    await phone.checkUnlocked();
    const id = await focus();
    if (!id || !inPage(id, page)) {
      stop("foreground " + page);
    }
    const png = await readScreenshotBuffer(adb, phone.serial, phone.combined);
    const { data, info } = await sharp(png, { limitInputPixels: 4000000 })
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    if (
      info.width !== 1080 ||
      info.height !== 2280 ||
      info.channels !== 3 ||
      (await focus()) !== id
    ) {
      stop("screen layout");
    }
    return { id, rgb: data };
  }
  async function input(id: string, ...args: string[]) {
    await phone.checkUnlocked();
    if ((await focus()) !== id) {
      stop("window change");
    }
    await shell("input", ...args);
  }
  async function waitFor(page: string, delay = 1600) {
    for (let i = 0; i < 10; i++) {
      await pause(i === 0 ? delay : 800);
      if (inPage(await focus(), page)) {
        return;
      }
    }
    stop("opening " + page);
  }
  async function editor(id: string, length: number) {
    const ime = await shell("dumpsys", "input_method");
    if (
      !ime.includes("packageName=com.tencent.mm fieldId=2131365787 ") ||
      !ime.includes("mInputShown=true") ||
      !ime.includes("mCursorSelStart=" + length + " mCursorSelEnd=" + length + " ") ||
      (await focus()) !== id
    ) {
      stop("editor");
    }
  }
  async function helper() {
    const current = await frame(chat);
    if (
      !matches(current.rgb, "title") ||
      !matches(current.rgb, "toolbar") ||
      !matches(current.rgb, "microphone")
    ) {
      stop("File Transfer or pending draft");
    }
    return current;
  }
  async function findHelper() {
    let id = await focus();
    if (inPage(id, chat)) {
      const current = await helper();
      await input(current.id, "keyevent", "KEYCODE_BACK");
      await pause(1600);
      id = await focus();
    }
    if (inPage(id, home)) {
      const current = await frame(home);
      if (!matches(current.rgb, "search")) {
        stop("WeChat home search");
      }
      await input(current.id, "tap", "895", "154");
      await waitFor(search, 3000);
      // The Huawei keyboard stays hidden on WeChat search even when the editor has focus.
      const ime = await shell("dumpsys", "input_method");
      if (
        !ime.includes("packageName=com.tencent.mm fieldId=2131369060 ") ||
        !ime.includes("mCursorSelStart=0 mCursorSelEnd=0 ")
      ) {
        stop("empty search field");
      }
      const empty = await frame(search);
      await input(empty.id, "text", "wenjianchuanshuzhushou");
      await pause(2200);
    }
    const result = await frame(search);
    // Include the Functions section, official icon and label. Never select a contact by name.
    if (!matches(result.rgb, "helperResult")) {
      stop("official File Transfer search result");
    }
    await input(result.id, "tap", "321", "468");
    await waitFor(chat, 2600);
    await helper();
    fromSearch = true;
  }
  async function clipboard() {
    const raw = await shell("service", "call", "clipboard", "3", "s16", "com.android.shell");
    return decode(raw);
  }
  return {
    async open() {
      if (
        (await shell("getprop", "ro.build.version.sdk")).trim() !== "28" ||
        !/\bversionName=8\.0\.81\s/.test(await shell("dumpsys", "package", "com.tencent.mm"))
      ) {
        stop("unsupported Android or WeChat version");
      }
      await phone.checkUnlocked();
      let id = await focus();
      if (!id) {
        await shell("am", "start", "-W", "-n", "com.tencent.mm/.ui.LauncherUI");
        await pause(2000);
        id = await focus();
      }
      if (inPage(id, chat)) {
        await helper();
      } else {
        await findHelper();
      }
    },
    async latest() {
      const current = await helper();
      selected = latestBubble(current.rgb);
      if (!selected) {
        return;
      }
      const y = String(1680 + selected.offset);
      await input(current.id, "swipe", "182", y, "182", y, "800");
      await pause(1100);
      const menu = await frame(chat);
      if (!matches(menu.rgb, "title") || !matches(menu.rgb, "copyText", selected.offset)) {
        stop("Copy message");
      }
      const before = await clipboard();
      await input(menu.id, "tap", "244", String(925 + selected.offset));
      await pause(3000);
      const original = await clipboard();
      if (!original || (before && original.time <= before.time)) {
        stop("copying source URL");
      }
      copiedAt = original.time;
      return original;
    },
    async send(url) {
      if (!fromSearch) {
        await findHelper();
      }
      const current = await helper();
      await input(current.id, "tap", "390", "2200");
      await pause(1500);
      await editor(current.id, 0);
      await input(current.id, "text", url);
      await pause(900);
      await editor(current.id, url.length);
      await input(current.id, "keyevent", "KEYCODE_BACK");
      await pause(1200);
      const draft = await frame(chat);
      if (draft.id !== current.id || !matches(draft.rgb, "title") || !matches(draft.rgb, "send")) {
        stop("File Transfer draft");
      }
      await input(draft.id, "tap", "981", "2201");
      await pause(2600);
    },
    async copy() {
      const current = await helper();
      if (!selected || latestBubble(current.rgb)?.hash !== selected.hash) {
        stop("message changed");
      }
      await input(current.id, "tap", "425", String(1512 + selected.offset));
      await waitFor(video, 3600);
      for (let i = 0; i < 5; i++) {
        await pause(1400);
        const feed = await frame(video);
        // The first-launch swipe hint moves the action bar up by 324 pixels.
        const offset = [0, 324].find((dy) => matches(feed.rgb, "forward", dy));
        if (offset === undefined) {
          continue;
        }
        await input(feed.id, "tap", "702", String(1791 + offset));
        await pause(2500);
        const menu = await frame(video);
        if (menu.id === feed.id || !matches(menu.rgb, "cancel") || !matches(menu.rgb, "floating")) {
          stop("share menu");
        }
        await input(menu.id, "swipe", "910", "1890", "142", "1890", "550");
        await pause(1200);
        const row = await frame(video);
        if (
          row.id !== menu.id ||
          !matches(row.rgb, "cancel") ||
          !matches(row.rgb, "copyIcon") ||
          !matches(row.rgb, "copyLabel")
        ) {
          stop("Copy link");
        }
        // Reject clipboard changes made while the video or share menu was loading.
        if (copiedAt === undefined || (await clipboard())?.time !== copiedAt) {
          stop("clipboard changed");
        }
        await input(row.id, "tap", "973", "1890");
        await pause(1800);
        if ((await focus()) !== feed.id) {
          stop("closing share menu");
        }
        const link = await clipboard();
        await input(feed.id, "keyevent", "KEYCODE_BACK");
        return link;
      }
      return stop("video share arrow");
    },
  };
}
