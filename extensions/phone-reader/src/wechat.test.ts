import { describe, expect, it, vi } from "vitest";
import { PhoneError } from "./reader.js";
import { operateWeChat } from "./wechat.js";

const focus = "mCurrentFocus=Window{cafe u0 com.tencent.mm/.ui.LauncherUI}";
const home = `<hierarchy rotation="0"><node package="com.tencent.mm" bounds="[0,80][1080,2000]">
  <node package="com.tencent.mm" text="搜索" bounds="[820,100][960,200]" clickable="true"/>
  <node package="com.tencent.mm" content-desc="通讯录" bounds="[300,1800][500,2000]"/>
  <node package="com.tencent.mm" text="hidden" visible-to-user="false" bounds="[20,80][200,180]"/>
  <node package="other.app" text="private" bounds="[0,10][100,30]"/>
</node></hierarchy>`;
const search = home.replace(
  'text="搜索"',
  'class="android.widget.EditText" focused="true" text=""',
);

function phone() {
  const state = {
    xml: home,
    window: focus,
    policy: "showing=false",
    keyboard: "com.android.adbkeyboard/.AdbIME",
    devices: "phone device",
    activity:
      "priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=false\ncom.tencent.mm/.ui.LauncherUI",
    launch: "",
    beforeInput: () => {},
    afterInput: () => {},
  };
  const release = vi.fn(async () => {});
  const capture = vi.fn(async () => ({ path: "screen.png", hash: "test" }));
  const commands: string[] = [];
  const run = vi.fn(async (args: string[]) => {
    if (args[0] === "devices") {
      return state.devices;
    }
    expect(args.slice(0, 3)).toEqual(["-s", "phone", "shell"]);
    const command = args[3].replaceAll("'", "");
    commands.push(command);
    if (command === "dumpsys window policy") {
      return state.policy;
    }
    if (command === "dumpsys window") {
      return state.window;
    }
    if (command.startsWith("cat ")) {
      return state.xml;
    }
    if (command === "settings get secure default_input_method") {
      state.beforeInput();
      return state.keyboard;
    }
    if (command.startsWith("am start ")) {
      return state.launch;
    }
    if (command.startsWith("cmd package resolve-activity ")) {
      return state.activity;
    }
    if (/^(input |am broadcast )/.test(command)) {
      state.afterInput();
    }
    return "";
  });
  const call = (args: unknown) =>
    operateWeChat(
      args,
      { serial: "phone" },
      { run, lock: async () => release, capture, sleep: async () => {} },
    );
  const inputs = () => commands.filter((command) => /^(input |am broadcast )/.test(command));
  return { call, commands, state, inputs, release, capture };
}

describe("WeChat on the Gateway phone", () => {
  const link =
    "https://channels.weixin.qq.com/web/pages/commonFinderJsApi.html?api=openFinderView&feedId=export%2Ftest";
  const visibleLink = home.replace("搜索", link.replace("&", "&amp;"));

  it("opens an exact visible Channels link in WeChat without typing or sending it", async () => {
    const p = phone();
    p.state.xml = visibleLink;
    const { screenId } = await p.call({ action: "snapshot" });
    p.state.afterInput = () => {
      p.state.window =
        "mCurrentFocus=Window{deed u0 com.tencent.mm/.plugin.finder.feed.ui.FinderShareFeedRelUI}";
      p.state.xml = home.replace("搜索", "视频号");
    };
    const result = await p.call({ action: "open_link", screenId, url: link });
    expect(p.inputs()).toEqual(["input tap 890 150"]);
    expect(result).toMatchObject({
      identityVerified: false,
      elements: [{ text: "视频号" }, { description: "通讯录" }],
    });
  });

  it("reports an unconfirmed link tap if WeChat stays in the chat", async () => {
    const p = phone();
    p.state.xml = visibleLink;
    const { screenId } = await p.call({ action: "snapshot" });
    await expect(p.call({ action: "open_link", screenId, url: link })).rejects.toMatchObject({
      code: "result_unconfirmed",
    });
    expect(p.inputs()).toEqual(["input tap 890 150"]);
  });

  it.each([
    home,
    visibleLink.replace("test", "other"),
    visibleLink.replace("test", "test-longer"),
    visibleLink.replace('clickable="true"', 'clickable="false"'),
    visibleLink.replace('clickable="true"', 'clickable="true" enabled="false"'),
    visibleLink.replace('clickable="true"', 'clickable="true" class="android.widget.EditText"'),
    visibleLink
      .replace("通讯录", link.replace("&", "&amp;"))
      .replace('content-desc="', 'clickable="true" text="'),
  ])("does not tap missing, mismatched, ambiguous or unsafe links (%#)", async (xml) => {
    const p = phone();
    p.state.xml = xml;
    const { screenId } = await p.call({ action: "snapshot" });
    await expect(p.call({ action: "open_link", screenId, url: link })).rejects.toMatchObject({
      code: "invalid_target",
    });
    expect(p.inputs()).toEqual([]);
  });

  it("does not treat a truncated label as an exact URL or use a stale screen", async () => {
    const p = phone();
    const prefix = link.padEnd(1500, "a");
    p.state.xml = home.replace("搜索", prefix.replace("&", "&amp;") + "suffix");
    const { screenId } = await p.call({ action: "snapshot" });
    await expect(p.call({ action: "open_link", screenId, url: prefix })).rejects.toMatchObject({
      code: "invalid_target",
    });
    p.state.xml = visibleLink;
    await expect(p.call({ action: "open_link", screenId, url: link })).rejects.toMatchObject({
      code: "screen_changed",
    });
    expect(p.inputs()).toEqual([]);
  });

  it("opens only WeChat, taps a current element, and types Unicode into the focused field", async () => {
    const p = phone();
    const screen = await p.call({ action: "open" });
    expect(p.commands).toContain("am start -W --user current -n com.tencent.mm/.ui.LauncherUI");
    expect(screen.elements).toMatchObject([
      { ref: 1, text: "搜索" },
      { ref: 2, description: "通讯录" },
    ]);
    expect(p.capture).not.toHaveBeenCalled();
    p.state.afterInput = () => {
      p.state.xml = search;
    };
    const next = await p.call({ action: "tap", screenId: screen.screenId, ref: 1 });
    expect(p.inputs()).toEqual(["input tap 890 150"]);
    expect(next.screenId).not.toBe(screen.screenId);
    const text = "测试 ' & $() 👋";
    p.state.afterInput = () => {
      p.state.xml = search.replace('text=""', `text="${text.replace("&", "&amp;")}"`);
    };
    await p.call({ action: "type", screenId: next.screenId, text });
    expect(p.inputs()[1]).toContain(
      "am broadcast --user current -a ADB_INPUT_B64 -p com.android.adbkeyboard --es msg " +
        Buffer.from(text).toString("base64"),
    );
    expect(p.commands.filter((cmd) => cmd.startsWith("rm -f "))).toHaveLength(5);
    expect(p.release).toHaveBeenCalledTimes(3);
  });

  it("starts the resolved WeChat launcher even when it is not the default activity", async () => {
    const p = phone();
    p.state.activity = "com.tencent.mm/com.tencent.mm.ui.CustomLauncher";
    p.state.launch =
      "Warning: Activity not started, its current task has been brought to the front\nStatus: ok";
    const result = await p.call({ action: "open" });
    expect(result.elements[0]).toMatchObject({ text: "搜索" });
    expect(p.commands).toContain(
      "cmd package resolve-activity --brief --user current -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -p com.tencent.mm",
    );
    expect(p.commands).toContain(
      "am start -W --user current -n com.tencent.mm/com.tencent.mm.ui.CustomLauncher",
    );
  });

  it.each([
    "",
    "No activity found",
    "other.app/.LauncherUI",
    "com.tencent.mm/.ui.LauncherUI\ncom.tencent.mm/.ui.OtherLauncher",
    "com.tencent.mm/.ui.LauncherUI; input tap 1 1",
    "Error: unable to resolve\ncom.tencent.mm/.ui.LauncherUI",
  ])("does not launch an unresolved, ambiguous or invalid component (%#)", async (activity) => {
    const p = phone();
    p.state.activity = activity;
    await expect(p.call({ action: "open" })).rejects.toMatchObject({
      code: "navigation_unconfirmed",
    });
    expect(p.commands.some((command) => command.startsWith("am start "))).toBe(false);
    expect(p.release).toHaveBeenCalledOnce();
  });

  it("supports in-window gestures, optional screenshots, and Back", async () => {
    const p = phone();
    const { screenId, screenshot } = await p.call({ action: "snapshot", screenshot: true });
    expect(screenshot).toBe("screen.png");
    await p.call({ action: "long_press", screenId, x: 320, y: 400 });
    await p.call({ action: "swipe", screenId, direction: "up" });
    await p.call({ action: "back", screenId });
    expect(p.inputs()).toEqual([
      "input swipe 320 400 320 400 700",
      "input swipe 540 1520 540 560 400",
      "input keyevent KEYCODE_BACK",
    ]);
  });

  it("refuses stale elements, invalid references and touches outside WeChat", async () => {
    const p = phone();
    const { screenId } = await p.call({ action: "snapshot" });
    await expect(p.call({ action: "tap", screenId, ref: 99 })).rejects.toMatchObject({
      code: "invalid_target",
    });
    await expect(p.call({ action: "tap", screenId, x: 400, y: 5 })).rejects.toMatchObject({
      code: "invalid_target",
    });
    p.state.xml = home.replace("搜索", "发送");
    await expect(p.call({ action: "tap", screenId, ref: 1 })).rejects.toMatchObject({
      code: "screen_changed",
    });
    expect(p.inputs()).toEqual([]);
  });

  it("stops if a different app takes focus before inspection or after a gesture", async () => {
    const p = phone();
    const { screenId } = await p.call({ action: "snapshot" });
    p.state.window = focus.replace("com.tencent.mm", "com.tencent.mm.fake");
    await expect(p.call({ action: "snapshot", screenshot: true })).rejects.toMatchObject({
      code: "wrong_app",
    });
    expect(p.capture).not.toHaveBeenCalled();
    p.state.window = focus;
    p.state.afterInput = () => {
      p.state.window = "mCurrentFocus=null";
    };
    await expect(p.call({ action: "tap", screenId, ref: 1 })).rejects.toMatchObject({
      code: "result_unconfirmed",
    });
    expect(p.inputs()).toHaveLength(1);
  });

  it("does not type if another WeChat window takes focus while checking the keyboard", async () => {
    const p = phone();
    p.state.xml = search;
    const { screenId } = await p.call({ action: "snapshot" });
    p.state.beforeInput = () => {
      p.state.window = focus.replace("cafe", "deed");
    };
    await expect(p.call({ action: "type", screenId, text: "测试" })).rejects.toMatchObject({
      code: "screen_changed",
    });
    expect(p.inputs()).toHaveLength(0);
  });

  it("reports failed launches and captures and rejects screenshots after a focus change", async () => {
    const p = phone();
    p.state.launch = "Error: unable to resolve Intent";
    await expect(p.call({ action: "open" })).rejects.toMatchObject({
      code: "navigation_unconfirmed",
    });
    p.capture.mockRejectedValueOnce(new Error("screencap"));
    await expect(p.call({ action: "snapshot", screenshot: true })).rejects.toMatchObject({
      code: "capture_failed",
    });
    p.capture.mockImplementationOnce(async () => {
      p.state.window = focus.replace("cafe", "deed");
      return { path: "screen.png", hash: "test" };
    });
    await expect(p.call({ action: "snapshot", screenshot: true })).rejects.toMatchObject({
      code: "screen_changed",
    });
  });

  it("bounds output and rejects hidden, disabled or out-of-range elements", async () => {
    const p = phone();
    const disabled =
      '<node package="com.tencent.mm" text="blocked" enabled="false" bounds="[10,100][80,150]"/>';
    const invalid = '<node package="com.tencent.mm" text="invalid" bounds="[0,80][20000,100]"/>';
    p.state.xml = home.replace("</node>", invalid + disabled.repeat(165) + "</node>");
    const screen = await p.call({ action: "snapshot" });
    expect(screen.truncated).toBe(true);
    expect(screen.elements).toHaveLength(160);
    expect(screen.elements[2].text).toBe("blocked");
    await expect(
      p.call({ action: "tap", screenId: screen.screenId, ref: 3 }),
    ).rejects.toMatchObject({ code: "invalid_target" });
    expect(p.inputs()).toEqual([]);
  });

  it("requires an unlocked phone, validates the hierarchy, and blocks password screens", async () => {
    const p = phone();
    p.state.policy = "mShowingLockscreen=true";
    await expect(p.call({ action: "open" })).rejects.toMatchObject({ code: "device_locked" });
    expect(p.commands).not.toContainEqual(expect.stringContaining("am start"));
    p.state.policy = "showing=false";
    for (const xml of [
      "<broken>",
      "<hierarchy/>",
      search.replace('focused="true"', 'password="true"'),
    ]) {
      p.state.xml = xml;
      await expect(p.call({ action: "snapshot", screenshot: true })).rejects.toBeInstanceOf(
        PhoneError,
      );
    }
    expect(p.capture).not.toHaveBeenCalled();
    expect(p.release).toHaveBeenCalledTimes(4);
  });

  it("requires a focused editor and never changes the phone keyboard", async () => {
    const p = phone();
    const first = await p.call({ action: "snapshot" });
    await expect(
      p.call({ action: "type", text: "abc", screenId: first.screenId }),
    ).rejects.toMatchObject({ code: "invalid_target" });
    p.state.xml = search;
    p.state.keyboard = "other/.Keyboard";
    const { screenId } = await p.call({ action: "snapshot" });
    await expect(p.call({ action: "type", text: "中文", screenId })).rejects.toMatchObject({
      code: "keyboard_required",
    });
    await expect(p.call({ action: "type", text: "file helper", screenId })).rejects.toMatchObject({
      code: "result_unconfirmed",
    });
    expect(p.inputs()).toEqual(["input text file%shelper"]);
    expect(p.commands.some((cmd) => cmd.includes("ime set"))).toBe(false);
  });

  it.each([
    { action: "shell", command: "id" },
    { action: "open_link", screenId: "a".repeat(32), url: "https://example.com/sph/other" },
    { action: "open_link", url: link },
    { action: "open", package: "other" },
    { action: "tap", ref: 1 },
    { action: "tap", screenId: "a".repeat(32), ref: 1, x: 1, y: 1 },
    { action: "type", screenId: "a".repeat(32), text: "test\n" },
  ])("rejects unsafe or incomplete arguments before touching ADB: %j", async (args) => {
    const p = phone();
    await expect(p.call(args)).rejects.toThrow();
    expect(p.commands).toEqual([]);
  });
});
