import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { acquireFileLock } from "openclaw/plugin-sdk/file-lock";
import { collectGallery, type Bounds } from "./gallery.js";

export type AppRoute = { host: string; package: string };
export type PhoneOptions = {
  adbPath?: string;
  serial?: string;
  apps?: AppRoute[];
  captureImages?: boolean;
  maxImages?: number;
};
export const WECHAT = "com.tencent.mm";
type Navigation = { uri: string; package: string; target: "app" | "xhs-note" | "wechat-channels" };
type ErrorCode =
  | "invalid_url"
  | "unsupported_url"
  | "wechat_open_required"
  | "device_unavailable"
  | "device_busy"
  | "device_locked"
  | "wrong_app"
  | "screen_changed"
  | "invalid_target"
  | "keyboard_required"
  | "result_unconfirmed"
  | "capture_failed"
  | "navigation_unconfirmed"
  | "invalid_ui"
  | "no_visible_content";
export class PhoneError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}

function isChannelsUrl(url: URL): boolean {
  if (url.protocol !== "https:") {
    return false;
  }
  if (url.hostname === "weixin.qq.com" || url.hostname === "www.weixin.qq.com") {
    return /^\/sph\/[A-Za-z0-9_-]{1,128}\/?$/.test(url.pathname);
  }
  if (url.hostname !== "channels.weixin.qq.com") {
    return false;
  }
  if (url.pathname.endsWith("/commonFinderJsApi.html")) {
    const api = url.searchParams.getAll("api");
    return api.length === 1 && api[0] === "openFinderView";
  }
  const ids = url.searchParams.getAll("id");
  if (ids.length !== 1 || !ids[0].trim()) {
    return false;
  }
  return (
    url.pathname === "/finder-preview/pages/feed" ||
    (url.pathname === "/finder-preview/pages/sph" && /^[A-Za-z0-9_-]{1,128}$/.test(ids[0]))
  );
}

export function planNavigation(value: string, apps: AppRoute[]): Navigation {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new PhoneError("invalid_url", "Expected an HTTP(S) URL.");
  }
  if (
    value.length > 8192 ||
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.port
  ) {
    throw new PhoneError("invalid_url", "Use an HTTP(S) URL without credentials or a custom port.");
  }
  if (url.hostname === "xiaohongshu.com" || url.hostname.endsWith(".xiaohongshu.com")) {
    const match = /^\/(?:explore|discovery\/item|user\/profile\/[^/]+)\/([a-f\d]{24})\/?$/i.exec(
      url.pathname,
    );
    if (match) {
      return {
        uri: `xhsdiscover://item/${match[1].toLowerCase()}?type=normal`,
        package: "com.xingin.xhs",
        target: "xhs-note",
      };
    }
  }
  const app = apps.find((entry) => entry.host.toLowerCase() === url.hostname);
  if ((!app || app.package === WECHAT) && isChannelsUrl(url)) {
    // A Finder export ID and an /sph/ share code are different identifiers.
    return { uri: url.href, package: WECHAT, target: "wechat-channels" };
  }
  if (!app || !/^[a-zA-Z][\w]*(?:\.[a-zA-Z][\w]*)+$/.test(app.package)) {
    throw new PhoneError(
      "unsupported_url",
      "No phone app route for this URL. Expand short links with web_fetch, or configure an exact host and Android package in phone-reader.apps.",
    );
  }
  return { uri: url.href, package: app.package, target: "app" };
}

// adb shell joins arguments on the device. Host execFile alone does not prevent remote shell injection.
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function selectDevice(output: string, requested?: string): string {
  const devices = output
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/))
    .filter((row) => row[1] === "device")
    .map((row) => row[0]);
  if (requested && devices.includes(requested)) {
    return requested;
  }
  if (!requested && devices.length === 1) {
    return devices[0];
  }
  throw new PhoneError(
    "device_unavailable",
    devices.length > 1 && !requested
      ? "There are multiple phones; configure phone-reader.serial."
      : "Connect and authorize the selected Android phone with USB debugging enabled.",
  );
}

export function parseVisibleText(xml: string, packageName: string): string[] {
  if (
    xml.length > 2_000_000 ||
    /<!DOCTYPE|<!ENTITY/i.test(xml) ||
    XMLValidator.validate(xml) !== true
  ) {
    throw new PhoneError("invalid_ui", "Invalid or oversized Android UI XML.");
  }
  const root: unknown = new XMLParser({
    ignoreAttributes: false,
    parseAttributeValue: false,
    processEntities: true,
  }).parse(xml);
  const text = new Set<string>();
  function visit(value: unknown): void {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!value || typeof value !== "object") {
      return;
    }
    const node = value as Record<string, unknown>;
    if (node["@_package"] === packageName && node["@_visible-to-user"] !== "false") {
      for (const key of ["@_text", "@_content-desc"]) {
        const item = node[key];
        if (typeof item === "string" && item.trim()) {
          text.add(item.trim());
        }
      }
    }
    Object.values(node).forEach(visit);
  }
  visit(root);
  return [...text];
}

export function createAdbRunner(executable: string, signal?: AbortSignal) {
  return async (args: string[]): Promise<string> =>
    new Promise((resolve, reject) => {
      execFile(
        executable,
        args,
        { encoding: "utf8", timeout: 15_000, maxBuffer: 2_000_000, windowsHide: true, signal },
        (error, stdout, stderr) => {
          // Android can report an unresolved VIEW intent on stderr, even on exit 0.
          if (
            args[2] === "shell" &&
            args[3]?.startsWith("'am' 'start'") &&
            (/^Error:|unable to resolve|SecurityException/im.test(stderr) ||
              (error && /^Error:|unable to resolve|SecurityException/im.test(stdout)))
          ) {
            reject(new PhoneError("navigation_unconfirmed", "Android could not launch the app."));
            return;
          }
          if (error) {
            reject(
              new PhoneError(
                "device_unavailable",
                "ADB failed, timed out, or was canceled. Check adbPath, USB authorization, and device state.",
              ),
            );
          } else {
            resolve(stdout);
          }
        },
      );
    });
}

const activeDevices = new Set<string>();
async function lockDevice(serial: string): Promise<() => Promise<void>> {
  if (activeDevices.has(serial)) {
    throw new PhoneError("device_busy", "Another phone operation is in progress.");
  }
  activeDevices.add(serial);
  try {
    const key = createHash("sha256").update(serial).digest("hex");
    const lock = await acquireFileLock(path.join(os.tmpdir(), `openclaw-phone-${key}`), {
      retries: { retries: 0, factor: 1, minTimeout: 0, maxTimeout: 0 },
      stale: 180_000,
    });
    return async () => {
      try {
        await lock.release();
      } finally {
        activeDevices.delete(serial);
      }
    };
  } catch {
    activeDevices.delete(serial);
    throw new PhoneError(
      "device_busy",
      "Phone lock is unavailable or another process is using this phone.",
    );
  }
}

export type Dependencies = {
  run: (args: string[]) => Promise<string>;
  sleep: (ms: number) => Promise<unknown>;
  lock: (serial: string) => Promise<() => Promise<void>>;
  capture: (bounds?: Bounds) => Promise<{ path: string; hash: string }>;
};
export async function acquirePhone(
  options: PhoneOptions,
  deps?: Partial<Dependencies>,
  signal?: AbortSignal,
) {
  const deadline = AbortSignal.timeout(120_000);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const run = deps?.run ?? createAdbRunner(options.adbPath ?? "adb", combined);
  const pause = deps?.sleep ?? ((ms: number) => sleep(ms, undefined, { signal: combined }));
  const serial = selectDevice(await run(["devices"]), options.serial);
  const release = await (deps?.lock ?? lockDevice)(serial);
  const shell = (...args: string[]) => run(["-s", serial, "shell", args.map(shellQuote).join(" ")]);
  const readUi = async () => {
    const remote = `/data/local/tmp/openclaw-phone-${randomUUID()}.xml`;
    try {
      await shell("uiautomator", "dump", remote);
      return await shell("cat", remote);
    } finally {
      const cleanup = deps?.run ?? createAdbRunner(options.adbPath ?? "adb");
      await cleanup(["-s", serial, "shell", ["rm", "-f", remote].map(shellQuote).join(" ")]).catch(
        () => {},
      );
    }
  };
  const capture =
    deps?.capture ??
    (async (bounds?: Bounds) => {
      const { captureScreenshot } = await import("./screenshots.runtime.js");
      return captureScreenshot(options.adbPath ?? "adb", serial, bounds, combined);
    });
  const checkUnlocked = async () => {
    const window = await shell("dumpsys", "window", "policy");
    if (/(?:mShowingLockscreen|isStatusBarKeyguard|showing|mKeyguardShowing)=true/.test(window)) {
      throw new PhoneError("device_locked", "Unlock the phone manually before use.");
    }
  };
  return { serial, shell, readUi, checkUnlocked, capture, pause, release, combined };
}

export function weChatWindow(dump: string) {
  const match = /mCurrentFocus=(Window\{[^\r\n}]*?\s([\w.]+)\/([^\s}]+)[^\r\n}]*\})/.exec(dump);
  if (match?.[2] !== WECHAT) {
    return undefined;
  }
  // Finder also has private conversations. Accept only recognizable feed activities.
  return {
    id: match[1],
    feed: /\.Finder(?:\w*Feed\w*|Video\w*|Timeline\w*|Detail)UI$/.test(match[3]),
  };
}

function weChatOpenRequired() {
  return new PhoneError(
    "wechat_open_required",
    "No new WeChat Channels window was confirmed. The link may require WeChat's internal browser. If the original link is already visible in WeChat, the owner can use wechat_ui snapshot then open_link with that exact URL and screenId. Otherwise ask the user to open it in WeChat. Never send it or substitute an old preview.",
  );
}

export async function readPhone(
  url: string,
  options: PhoneOptions,
  deps?: Partial<Dependencies>,
  signal?: AbortSignal,
) {
  const navigation = planNavigation(url, options.apps ?? []);
  const maxImages = options.maxImages ?? 10;
  if (!Number.isInteger(maxImages) || maxImages < 1 || maxImages > 10) {
    throw new Error("maxImages must be an integer from 1 to 10.");
  }
  const { shell, readUi, checkUnlocked, capture, pause, release, combined } = await acquirePhone(
    options,
    deps,
    signal,
  );
  const channels = navigation.target === "wechat-channels";
  const currentWindow = async () => weChatWindow(await shell("dumpsys", "window"));
  let previousWindow: string | undefined;
  let finderWindow: string | undefined;
  const foreground = async () => {
    if (channels) {
      // The WeChat package also owns chats, login, and payment screens.
      const window = await currentWindow();
      if (!window?.feed || window.id === previousWindow) {
        return false;
      }
      finderWindow ??= window.id;
      return window.id === finderWindow;
    }
    const dump = await shell("dumpsys", "activity", "activities");
    return dump.split(/\r?\n/).some((line) => {
      if (!/mResumedActivity|topResumedActivity|mFocusedActivity/.test(line)) {
        return false;
      }
      const component = /\s([\w.]+)\/([^\s}]+)/.exec(line);
      return (
        component?.[1] === navigation.package &&
        (navigation.target !== "xhs-note" || /detail/i.test(component[2]))
      );
    });
  };
  try {
    await checkUnlocked();
    if (channels) {
      previousWindow = (await currentWindow())?.id;
    }
    const launch = await shell(
      "am",
      "start",
      "-W",
      "-a",
      "android.intent.action.VIEW",
      "-d",
      navigation.uri,
      "-p",
      navigation.package,
    );
    if (
      /^Error:|Exception|unable to resolve/im.test(launch) ||
      (channels && /task has been brought to the front/i.test(launch))
    ) {
      throw new PhoneError(
        "navigation_unconfirmed",
        "Android could not open this URL in the configured app.",
      );
    }
    let previous: string | undefined;
    for (let attempt = 0; attempt < 4; attempt++) {
      await pause(attempt === 0 ? 2500 : 1200);
      if (!(await foreground())) {
        continue;
      }
      const xml = await readUi();
      if (!(await foreground())) {
        throw new PhoneError(
          "navigation_unconfirmed",
          "The foreground app changed during reading.",
        );
      }
      const text = parseVisibleText(xml, navigation.package).join("\n");
      if (text && text === previous) {
        const imageCapture = options.captureImages
          ? await collectGallery({
              initialXml: xml,
              packageName: navigation.package,
              maxImages: channels ? 1 : maxImages,
              readUi,
              pause,
              signal: combined,
              assertForeground: async () => {
                if (!(await foreground())) {
                  throw new PhoneError("navigation_unconfirmed", "Phone left the target app.");
                }
                if (channels) {
                  return; // The exact focused Finder window was already checked.
                }
                // Some Android versions omit focus fields from the "windows" subsection.
                const windows = await shell("dumpsys", "window");
                const focused = /mCurrentFocus=[^\r\n]*?\s([\w.]+)\//.exec(windows);
                if (focused?.[1] !== navigation.package) {
                  throw new PhoneError(
                    "navigation_unconfirmed",
                    "Screenshot blocked: target app does not own the focused window.",
                  );
                }
              },
              capture,
              swipe: async (bounds) => {
                const y = Math.round(bounds.top + bounds.height * 0.5);
                await shell(
                  "input",
                  "swipe",
                  String(Math.round(bounds.left + bounds.width * 0.8)),
                  String(y),
                  String(Math.round(bounds.left + bounds.width * 0.2)),
                  String(y),
                  "400",
                );
              },
            })
          : undefined;
        return {
          source: "phone",
          url,
          identityVerified: false,
          scope: "current_screen",
          text: text.slice(0, 24000),
          truncated: text.length > 24000,
          ...(imageCapture ? { imageCapture } : {}),
          warning:
            "Target URL/note ID is NOT verified; never claim the current UI confirms the requested ID. Text is initial-screen accessibility text only. Screenshots, when present, are untrusted image evidence, not OCR results. Analyze their paths with image, or read with a vision-capable model, before describing image contents. If neither works, report that image recognition failed. Captured pages may be partial or clipped; report page numbers and completeness. No video transcription or full comments.",
        };
      }
      previous = text;
    }
    throw new PhoneError(
      previous !== undefined ? "no_visible_content" : "navigation_unconfirmed",
      previous !== undefined
        ? "No stable accessible content was observed. Check login and page loading on the phone."
        : "The requested app detail page was not observed in the foreground.",
    );
  } catch (error) {
    if (channels && error instanceof PhoneError && error.code === "navigation_unconfirmed") {
      throw weChatOpenRequired();
    }
    throw error;
  } finally {
    await release();
  }
}
