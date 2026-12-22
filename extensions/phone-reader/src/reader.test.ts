import { describe, expect, it, vi } from "vitest";
import {
  createAdbRunner,
  parseVisibleText,
  planNavigation,
  readPhone,
  selectDevice,
  shellQuote,
} from "./reader.js";

const url = "https://www.xiaohongshu.com/discovery/item/6ab0b58e0000000012002c2a";
const activity = "mResumedActivity: ActivityRecord{abc com.xingin.xhs/.NoteDetailActivity}";
const xml =
  '<hierarchy><node package="com.xingin.xhs" text="测试笔记 &amp; 内容"/><node package="other.app" text="private"/></hierarchy>';

const bridge =
  "https://channels.weixin.qq.com/web/pages/commonFinderJsApi.html?api=openFinderView&feedId=export%2FAbC%2B12%3D&scene=1";
const finder =
  "mCurrentFocus=Window{123 u0 com.tencent.mm/.plugin.finder.feed.ui.FinderShareFeedRelUI}";
const chat = "mCurrentFocus=Window{abc u0 com.tencent.mm/.ui.LauncherUI}";

function channelsPhone(before: string, after: string, launch = "Status: ok") {
  let started = false;
  const release = vi.fn(async () => {});
  const capture = vi.fn(async () => ({ path: "channels.png", hash: "one" }));
  const run = vi.fn(async (args: string[]) => {
    if (args[0] === "devices") {
      return "test device";
    }
    const command = args[3];
    if (command.startsWith("'am' 'start'")) {
      started = true;
      return launch;
    }
    if (command === "'dumpsys' 'window'") {
      return started ? after : before;
    }
    if (command.startsWith("'cat'")) {
      return '<hierarchy><node package="com.tencent.mm" text="视频号"/></hierarchy>';
    }
    return "";
  });
  const read = () =>
    readPhone(
      bridge,
      { captureImages: true },
      { run, capture, sleep: async () => {}, lock: async () => release },
    );
  return { read, run, capture, release };
}

describe("WeChat Channels links", () => {
  it.each([
    bridge,
    "https://channels.weixin.qq.com/finder-preview/pages/sph?id=My_Code-1",
    "https://channels.weixin.qq.com/finder-preview/pages/feed?id=export%2Fabc",
    "https://weixin.qq.com/sph/My_Code-1?from=share",
    "https://www.weixin.qq.com/sph/Test2",
  ])("preserves the actual HTTPS link for WeChat: %s", (value) => {
    expect(planNavigation(value, [])).toMatchObject({ uri: value, package: "com.tencent.mm" });
  });

  it.each([
    bridge.replace(".com/", ".com.example.org/"),
    bridge.replace("https:", "http:"),
    bridge.replace("openFinderView", "otherApi"),
    bridge + "&api=otherApi",
    "https://channels.weixin.qq.com/finder-preview/pages/sph?id=",
    "https://channels.weixin.qq.com/other",
    "https://weixin.qq.com/sph/example/extra",
    "https://weixin.qq.com/sph/%2Ftest",
  ])("does not grant a default route to %s", (value) => {
    expect(() => planNavigation(value, [])).toThrow("No phone app route");
  });

  it("preserves an explicitly configured alternative handler", () => {
    expect(
      planNavigation(bridge, [{ host: "channels.weixin.qq.com", package: "org.example.app" }])
        .package,
    ).toBe("org.example.app");
  });

  it("targets WeChat and reads a newly focused Finder page without claiming video identity", async () => {
    const phone = channelsPhone(chat, finder);
    expect(await phone.read()).toMatchObject({ text: "视频号", identityVerified: false });
    expect(phone.run).toHaveBeenCalledWith([
      "-s",
      "test",
      "shell",
      `'am' 'start' '-W' '-a' 'android.intent.action.VIEW' '-d' '${bridge}' '-p' 'com.tencent.mm'`,
    ]);
    expect(phone.capture).toHaveBeenCalledOnce();
    expect(phone.release).toHaveBeenCalledOnce();
  });

  it.each([
    [chat, chat, "Error: Activity not started, unable to resolve Intent"],
    [chat, chat, "Status: ok"],
    [chat, chat.replace("LauncherUI", "WebViewUI"), "Status: ok"],
    [chat, finder.replace("FinderShareFeedRelUI", "FinderConversationUI"), "Status: ok"],
    [finder, finder, "Status: ok"],
    [chat, finder.replace("com.tencent.mm/", "com.tencent.mm.fake/"), "Status: ok"],
    [chat, finder, "Warning: Activity not started, its current task has been brought to the front"],
  ])("never reads a stale or unrelated screen (%s -> %s, %s)", async (before, after, launch) => {
    const phone = channelsPhone(before, after, launch);
    await expect(phone.read()).rejects.toMatchObject({
      code: "wechat_open_required",
      message: expect.stringContaining("wechat_ui"),
    });
    expect(phone.run.mock.calls.some(([args]) => args[3]?.includes("'uiautomator'"))).toBe(false);
    expect(phone.capture).not.toHaveBeenCalled();
    expect(phone.release).toHaveBeenCalledOnce();
  });
});

describe("phone reader", () => {
  it.each([true, false])("checks window focus before capturing images: %s", async (focused) => {
    const run = vi.fn(async (args: string[]) => {
      const command = args.at(-1);
      if (args[0] === "devices") {
        return "test device";
      }
      if (command?.includes("activities")) {
        return activity;
      }
      if (command?.includes("'cat'")) {
        return xml;
      }
      if (command === "'dumpsys' 'window'") {
        return `mCurrentFocus=Window{abc u0 ${focused ? "com.xingin.xhs" : "other.app"}/.NoteDetailActivity}`;
      }
      return "";
    });
    const capture = vi.fn(async () => ({ path: "screen.png", hash: "one" }));
    const result = await readPhone(
      url,
      { captureImages: true },
      {
        run,
        capture,
        sleep: async () => {},
        lock: async () => async () => {},
      },
    );
    expect(result.imageCapture?.images).toHaveLength(focused ? 1 : 0);
    expect(capture).toHaveBeenCalledTimes(focused ? 1 : 0);
  });
  it("handles missing ADB, command output, and canceled execution", async () => {
    await expect(createAdbRunner("openclaw-nonexistent-adb")([])).rejects.toMatchObject({
      code: "device_unavailable",
    });
    expect(await createAdbRunner(process.execPath)(["-e", "process.stdout.write('ready')"])).toBe(
      "ready",
    );
    await expect(
      createAdbRunner(process.execPath, AbortSignal.abort())(["-e", "0"]),
    ).rejects.toMatchObject({ code: "device_unavailable" });
  });
  it("releases the device lock after navigation failure", async () => {
    const release = vi.fn(async () => {});
    const run = async (args: string[]) =>
      args[0] === "devices" ? "test device" : "Error: Activity not found";
    await expect(readPhone(url, {}, { run, lock: async () => release })).rejects.toMatchObject({
      code: "navigation_unconfirmed",
    });
    expect(release).toHaveBeenCalledOnce();
  });
  it("prevents concurrent operations on the same phone and releases after failure", async () => {
    let unlock!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const run = async (args: string[]) => {
      if (args[0] === "devices") {
        return `test-${process.pid} device`;
      }
      entered();
      await waiting;
      return "Error: Activity not found";
    };
    const first = readPhone(url, {}, { run });
    const failed = expect(first).rejects.toMatchObject({ code: "navigation_unconfirmed" });
    await started;
    try {
      await expect(readPhone(url, {}, { run })).rejects.toMatchObject({ code: "device_busy" });
    } finally {
      unlock();
    }
    await failed;
    await expect(readPhone(url, {}, { run })).rejects.toMatchObject({
      code: "navigation_unconfirmed",
    });
  });
  it("cleans the remote dump when UI parsing fails", async () => {
    const run = vi.fn(async (args: string[]) => {
      const command = args.join(" ");
      if (args[0] === "devices") {
        return "test device";
      }
      if (command.includes("activities")) {
        return activity;
      }
      if (command.includes("'cat'")) {
        return "broken XML";
      }
      return "";
    });
    await expect(
      readPhone(url, {}, { run, sleep: async () => {}, lock: async () => async () => {} }),
    ).rejects.toMatchObject({ code: "invalid_ui" });
    expect(run.mock.calls.some(([args]) => args.join(" ").includes("'rm' '-f'"))).toBe(true);
  });
  it("routes XHS notes without losing the target ID", () => {
    expect(planNavigation(url, []).uri).toBe(
      "xhsdiscover://item/6ab0b58e0000000012002c2a?type=normal",
    );
  });
  it.each([
    "file:///etc/passwd",
    "https://user@xiaohongshu.com/explore/abc",
    "https://xiaohongshu.com.evil.test/",
    "https://xiaohongshu.com:444/explore/abc",
  ])("rejects unsupported URL %s", (value) => {
    expect(() => planNavigation(value, [])).toThrow();
  });
  it("supports configured apps and quotes remote shell arguments", () => {
    const value = "https://example.com/a?q=';reboot&b=2";
    expect(
      planNavigation(value, [{ host: "example.com", package: "com.example.app" }]).package,
    ).toBe("com.example.app");
    expect(shellQuote("a'b")).toBe("'a'\\''b'");
  });
  it("requires an explicit serial with multiple phones", () => {
    const devices = "List of devices attached\na device\nb device\nc unauthorized\n";
    expect(() => selectDevice(devices)).toThrow("multiple");
    expect(selectDevice(devices, "b")).toBe("b");
    expect(() => selectDevice(devices, "c")).toThrow();
  });
  it("extracts only the target app and rejects malformed XML", () => {
    expect(parseVisibleText(xml, "com.xingin.xhs")).toEqual(["测试笔记 & 内容"]);
    expect(() => parseVisibleText("<!DOCTYPE x><hierarchy/>", "x")).toThrow();
    expect(() => parseVisibleText("<hierarchy>", "x")).toThrow();
  });
  it("reads a stable foreground page and cleans remote files", async () => {
    const run = vi.fn(async (args: string[]) => {
      const command = args.join(" ");
      if (command === "devices") {
        return "List of devices attached\ntest device\n";
      }
      if (command.includes("activities")) {
        return activity;
      }
      if (command.includes("'cat'")) {
        return xml;
      }
      return "";
    });
    const result = await readPhone(
      url,
      {},
      { run, sleep: async () => {}, lock: async () => async () => {} },
    );
    expect(result).toMatchObject({
      identityVerified: false,
      scope: "current_screen",
      text: "测试笔记 & 内容",
    });
    expect(run.mock.calls.some(([args]) => args.join(" ").includes("'rm' '-f'"))).toBe(true);
  });
  it("does not launch on a locked phone", async () => {
    const run = vi.fn(async (args: string[]) =>
      args[0] === "devices" ? "test device" : "mShowingLockscreen=true",
    );
    await expect(
      readPhone(url, {}, { run, sleep: async () => {}, lock: async () => async () => {} }),
    ).rejects.toThrow("Unlock");
    expect(run.mock.calls.some(([args]) => args.join(" ").includes("'start'"))).toBe(false);
  });
  it("never returns a different foreground app", async () => {
    const run = async (args: string[]) =>
      args[0] === "devices" ? "test device" : "mResumedActivity: other.app/.Home";
    await expect(
      readPhone(url, {}, { run, sleep: async () => {}, lock: async () => async () => {} }),
    ).rejects.toThrow("foreground");
  });
});
