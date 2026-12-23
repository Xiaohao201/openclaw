import { createHash } from "node:crypto";
import { z } from "zod";
import { uiNodes, type Bounds } from "./gallery.js";
import {
  acquirePhone,
  type Dependencies,
  PhoneError,
  type PhoneOptions,
  planNavigation,
  WECHAT,
  weChatWindow,
} from "./reader.js";

const MAX_ELEMENTS = 160;
const screenId = z.string().regex(/^[a-f0-9]{32}$/);
const pixel = z.number().int().min(0).max(16000);
const observation = z.strictObject({
  action: z.enum(["open", "snapshot"]),
  screenshot: z.boolean().optional(),
});
const touch = { action: z.enum(["tap", "long_press"]), screenId };
const request = z.union([
  observation,
  z.strictObject({ action: z.literal("open_link"), screenId, url: z.string().min(1).max(8192) }),
  z.strictObject({ ...touch, ref: z.number().int().min(1).max(MAX_ELEMENTS) }),
  z.strictObject({ ...touch, x: pixel, y: pixel }),
  z.strictObject({ action: z.literal("back"), screenId }),
  z.strictObject({
    action: z.literal("swipe"),
    screenId,
    direction: z.enum(["up", "down", "left", "right"]),
  }),
  z.strictObject({
    action: z.literal("type"),
    screenId,
    text: z
      .string()
      .min(1)
      .max(1000)
      .regex(/^\P{Cc}+$/u),
  }),
]);

type Phone = Awaited<ReturnType<typeof acquirePhone>>;
type Gesture = Exclude<z.infer<typeof request>, z.infer<typeof observation>>;

function parseBounds(value: unknown): Bounds | undefined {
  const match = typeof value === "string" && /^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/.exec(value);
  if (!match) {
    return undefined;
  }
  const [left, top, right, bottom] = match.slice(1).map(Number);
  if (left >= right || top >= bottom || right > 16000 || bottom > 16000) {
    return undefined;
  }
  return { left, top, width: right - left, height: bottom - top };
}

function readElements(xml: string) {
  let nodes: Record<string, unknown>[];
  try {
    nodes = uiNodes(xml);
  } catch {
    throw new PhoneError("invalid_ui", "Invalid Android interface data. Take a new snapshot.");
  }
  const visible = nodes.filter((node) => node["@_visible-to-user"] !== "false");
  const root = visible.find((node) => node["@_package"] !== undefined);
  const bounds = root?.["@_package"] === WECHAT && parseBounds(root["@_bounds"]);
  if (!bounds || visible.some((node) => node["@_password"] === "true")) {
    throw new PhoneError("invalid_ui", "Expected a WeChat window without password fields.");
  }
  const elements = [];
  let truncated = false;
  let remaining = 16_000;
  for (const node of visible) {
    if (node["@_package"] !== WECHAT) {
      continue;
    }
    const box = parseBounds(node["@_bounds"]);
    if (!box) {
      continue;
    }
    const text = typeof node["@_text"] === "string" ? node["@_text"] : "";
    const description = typeof node["@_content-desc"] === "string" ? node["@_content-desc"] : "";
    const editable = node["@_class"] === "android.widget.EditText";
    const clickable = node["@_clickable"] === "true";
    if (!text && !description && !clickable && !editable) {
      continue;
    }
    if (elements.length >= MAX_ELEMENTS || remaining <= 0) {
      truncated = true;
      break;
    }
    const label = text.slice(0, Math.min(remaining, 1500));
    remaining -= label.length;
    const desc = description.slice(0, Math.min(remaining, 500));
    remaining -= desc.length;
    truncated ||= label !== text || desc !== description;
    elements.push({
      ref: elements.length + 1,
      x: box.left + Math.floor(box.width / 2),
      y: box.top + Math.floor(box.height / 2),
      ...(label && { text: label }),
      ...(desc && { description: desc }),
      ...(editable && { editable, focused: node["@_focused"] === "true" }),
      ...(clickable && { clickable }),
      ...(node["@_enabled"] === "false" && { disabled: true }),
    });
  }
  return { bounds, elements, truncated };
}

async function focusedWindow(phone: Phone) {
  const window = weChatWindow(await phone.shell("dumpsys", "window"));
  if (!window) {
    throw new PhoneError(
      "wrong_app",
      "WeChat does not own the focused window. Check the phone or use open.",
    );
  }
  return window.id;
}

function changedScreen(): never {
  throw new PhoneError("screen_changed", "WeChat changed. Take a new snapshot before acting.");
}

async function observe(phone: Phone, screenshot = false, initialWindow?: string) {
  const window = initialWindow ?? (await focusedWindow(phone));
  const xml = await phone.readUi();
  const ui = readElements(xml);
  if ((await focusedWindow(phone)) !== window) {
    changedScreen();
  }
  let path: string | undefined;
  if (screenshot) {
    try {
      path = (await phone.capture(ui.bounds)).path;
    } catch {
      throw new PhoneError(
        "capture_failed",
        "Could not capture the WeChat window. Try snapshot without screenshot.",
      );
    }
    if ((await focusedWindow(phone)) !== window) {
      changedScreen();
    }
  }
  // Bind references to this phone and the entire UI, including unreturned labels.
  const id = createHash("sha256")
    .update(phone.serial)
    .update(window)
    .update(xml)
    .digest("hex")
    .slice(0, 32);
  return { screenId: id, ...ui, screenshot: path };
}

function focusedEditor(ui: ReturnType<typeof readElements>) {
  return ui.elements.find((element) => element.editable && element.focused && !element.disabled);
}

function visibleLink(ui: ReturnType<typeof readElements>, url: string) {
  // A truncated label can match a different URL prefix. Never tap a draft or a partial match.
  const matches = ui.elements.filter((element) => element.text === url);
  const target = matches[0];
  if (
    ui.truncated ||
    matches.length !== 1 ||
    !target?.clickable ||
    target.editable ||
    target.disabled
  ) {
    throw new PhoneError(
      "invalid_target",
      "Show one clickable, complete Channels URL in WeChat. Do not send a message to create a link.",
    );
  }
  return target;
}

async function inputCommand(phone: Phone, action: Gesture, ui: ReturnType<typeof readElements>) {
  const { left, top, width, height } = ui.bounds;
  switch (action.action) {
    case "back":
      return ["input", "keyevent", "KEYCODE_BACK"];
    case "open_link":
    case "tap":
    case "long_press": {
      const target =
        action.action === "open_link"
          ? visibleLink(ui, action.url)
          : "ref" in action
            ? ui.elements[action.ref - 1]
            : action;
      if (
        !target ||
        ("disabled" in target && target.disabled) ||
        target.x < left ||
        target.x >= left + width ||
        target.y < top ||
        target.y >= top + height
      ) {
        throw new PhoneError(
          "invalid_target",
          "Choose an enabled element or point inside the WeChat window.",
        );
      }
      const point = [String(target.x), String(target.y)];
      return action.action === "long_press"
        ? ["input", "swipe", ...point, ...point, "700"]
        : ["input", "tap", ...point];
    }
    case "swipe": {
      const vertical = action.direction === "up" || action.direction === "down";
      const reverse = action.direction === "up" || action.direction === "left";
      const point = (fraction: number) => [
        String(left + Math.floor(width * (vertical ? 0.5 : fraction))),
        String(top + Math.floor(height * (vertical ? fraction : 0.5))),
      ];
      return [
        "input",
        "swipe",
        ...point(reverse ? 0.75 : 0.25),
        ...point(reverse ? 0.25 : 0.75),
        "400",
      ];
    }
    case "type": {
      if (!focusedEditor(ui)) {
        throw new PhoneError("invalid_target", "Tap a WeChat text field first.");
      }
      if (/^[A-Za-z0-9 .,_@+-]+$/.test(action.text)) {
        return ["input", "text", action.text.replaceAll(" ", "%s")];
      }
      const ime = await phone.shell("settings", "get", "secure", "default_input_method");
      if (!/^com\.android\.adbkeyboard\/(?:com\.android\.adbkeyboard)?\.AdbIME$/.test(ime.trim())) {
        throw new PhoneError(
          "keyboard_required",
          "Select ADB Keyboard on the phone for Chinese or special characters.",
        );
      }
      // Target only the active ADB keyboard. Never broadcast user text to every app.
      return [
        "am",
        "broadcast",
        "--user",
        "current",
        "-a",
        "ADB_INPUT_B64",
        "-p",
        "com.android.adbkeyboard",
        "--es",
        "msg",
        Buffer.from(action.text).toString("base64"),
      ];
    }
  }
  throw new PhoneError("invalid_target", "Unsupported WeChat action.");
}

export async function operateWeChat(
  args: unknown,
  options: PhoneOptions,
  deps?: Partial<Dependencies>,
  signal?: AbortSignal,
) {
  const action = request.parse(args);
  if (
    action.action === "open_link" &&
    planNavigation(action.url, []).target !== "wechat-channels"
  ) {
    throw new PhoneError("unsupported_url", "Use the original HTTPS WeChat Channels link.");
  }
  const phone = await acquirePhone(options, deps, signal);
  try {
    await phone.checkUnlocked();
    if (action.action === "open") {
      // Launcher activities need not handle DEFAULT intents. Resolve without that
      // requirement, then start the exact WeChat component for the current user.
      const resolved = await phone.shell(
        "cmd",
        "package",
        "resolve-activity",
        "--brief",
        "--user",
        "current",
        "-a",
        "android.intent.action.MAIN",
        "-c",
        "android.intent.category.LAUNCHER",
        "-p",
        WECHAT,
      );
      const components = resolved
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => /^com\.tencent\.mm\/[A-Za-z0-9_.$]+$/.test(line));
      const component = components[0];
      if (!component || components.length !== 1 || /Error:|Exception/i.test(resolved)) {
        throw new PhoneError(
          "navigation_unconfirmed",
          "Could not resolve a unique WeChat launcher for the current Android user.",
        );
      }
      await phone.checkUnlocked();
      const launch = await phone.shell("am", "start", "-W", "--user", "current", "-n", component);
      if (/Error:|Exception|unable to resolve/i.test(launch)) {
        throw new PhoneError(
          "navigation_unconfirmed",
          "Could not launch the resolved WeChat activity. Check the current Android user and phone.",
        );
      }
      await phone.pause(1000);
    }
    if (!("screenId" in action)) {
      return await observe(phone, action.screenshot);
    }
    const window = await focusedWindow(phone);
    const current = await observe(phone, false, window);
    if (current.screenId !== action.screenId) {
      changedScreen();
    }
    const command = await inputCommand(phone, action, current);
    await phone.checkUnlocked();
    if ((await focusedWindow(phone)) !== window) {
      changedScreen();
    }
    try {
      await phone.shell(...command);
      if (action.action === "open_link") {
        for (const delay of [2500, 1200, 1200, 1200]) {
          await phone.pause(delay);
          const next = weChatWindow(await phone.shell("dumpsys", "window"));
          if (next?.feed && next.id !== window) {
            return { ...(await observe(phone, false, next.id)), identityVerified: false };
          }
        }
        throw new Error("No new Channels feed window.");
      }
      await phone.pause(450);
      const next = await observe(phone);
      if (action.action === "type") {
        // Android reports a successful broadcast even when no keyboard received it.
        const typed = focusedEditor(next)?.text;
        if (!typed?.includes(action.text) || typed === focusedEditor(current)?.text) {
          throw new Error("Input could not be verified.");
        }
      }
      return next;
    } catch {
      phone.combined.throwIfAborted();
      // A timeout or a transition out of WeChat can follow a successful tap.
      throw new PhoneError(
        "result_unconfirmed",
        "The action may have run. Inspect the phone before retrying. Do not repeat automatically.",
      );
    }
  } finally {
    await phone.release();
  }
}
