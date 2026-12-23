---
summary: "Read links or operate WeChat using an Android phone connected to the Gateway host"
title: "Phone Reader"
---

# Phone Reader

The bundled `phone-reader` plugin adds the `phone_read` tool. When `web_fetch`
fails or returns a login/block page, the agent can open the link in a phone app
and read accessibility text and capture screenshots. The agent uses the `image`
tool to interpret those screenshots, or `read` with a vision-capable model when
the image tool is unavailable or fails. Tool selection is model-driven;
this plugin does not intercept every failed HTTP request. No skill is required.

## Requirements

- Windows, macOS, or Linux running the Gateway, with Android Platform Tools (`adb`).
- An Android phone connected to that host, with USB debugging enabled and the
  host authorized. Unlock the phone and sign into the target app manually.
- An agent allowed to use `phone_read`. The tool is unavailable in sandboxed sessions.
- Image recognition requires either the `image` tool with a working image model,
  or the `read` tool with a vision-capable conversation model. Capturing screenshots
  alone does not perform OCR. If both routes fail, the agent must report that
  image recognition failed.

iOS and phones attached to a different host are not supported by this plugin.
Run the Gateway on the computer connected to the phone. Check `adb devices -l`
before troubleshooting the agent. Multiple phones require an explicit `serial`.

## Configuration

Merge this entry into the existing configuration, preserving other plugins:

```json5
{
  plugins: {
    entries: {
      "phone-reader": {
        enabled: true,
        config: {
          adbPath: "adb", // Or the absolute path to adb/adb.exe on this host.
          serial: "YOUR_DEVICE_SERIAL", // Optional when exactly one device is connected.
        },
      },
    },
  },
}
```

If `plugins.allow` is configured, also add `phone-reader`. If tool policy uses an
allowlist, add `phone_read` for link reading only. Explicit
deny rules still apply. Enable this plugin only for agents allowed to read the
phone's logged-in content.

Xiaohongshu note URLs under `/explore/ID`, `/discovery/item/ID`, and
`/user/profile/USER/ID` use a plugin-owned deep-link adapter. The ID must contain
24 hexadecimal characters. Expand short links with web tools first. Links with
working web access should continue to use `web_fetch`.

For WeChat Channels (视频号), pass the original HTTPS URL directly to `phone_read`.
It recognizes `channels.weixin.qq.com` links ending in `/commonFinderJsApi.html`
with `api=openFinderView`, preview paths `/finder-preview/pages/sph` and
`/finder-preview/pages/feed` with an `id`, and `weixin.qq.com/sph/CODE` links.
An explicit host mapping to another app still takes precedence.

The built-in route asks Android to open the URL in WeChat and waits for a new
Channels feed window. It captures at most one screen. A `wechat_open_required`
result means Android could not open the link or the reader could not confirm
the new window. Some links require opening inside WeChat. A previous preview,
the current screen, and a Finder `feedId` cannot establish a matching short code.

Other Android apps can be mapped to exact hosts in `config.apps`:

```json5
apps: [{ host: "example.com", package: "com.example.app" }]
```

The configured app must support opening that HTTP(S) URL through an Android VIEW
intent and expose accessibility text. There is no universal app compatibility
guarantee. Custom ports, embedded credentials, and non-HTTP(S) input are rejected.

## WeChat on Android

The optional `wechat_ui` tool controls the visible WeChat app (`com.tencent.mm`)
on the phone attached to the Gateway. It uses the same ADB settings and device lock
as `phone_read`. It does not need the OpenClaw Android app or the WeChat bot channel.
It requires an unsandboxed session. By default, only owner senders can use it.
The host can additionally grant this tool to selected service agents through
`plugins.entries.phone-reader.config.wechatUiAllowedAgents`. Each entry is an
exact lowercase agent ID or a nonempty prefix ending in `*`, such as `service-*`.
The grant covers all sessions running as a matching agent and gives access to the
shared phone's logged-in WeChat app. It does not make the sender an owner or grant
other owner-only tools. Tool allow/deny policies still apply; a sandboxed session
cannot use the phone even when its agent is listed.

The Windows source deployment helper (`deploy-server.cmd`) runs setup with
`--allow-agent "rabbitmq-*"` before restarting the Gateway. This permits the
RabbitMQ consumer's per-user agents to use WeChat without requiring a Dashboard
owner session. For other deployment methods, run setup once
after building, using the same account and configuration as the Gateway:

```sh
pnpm exec tsx extensions/phone-reader/configure-wechat.ts
```

To authorize RabbitMQ business prompts, use:

```sh
pnpm exec tsx extensions/phone-reader/configure-wechat.ts --allow-agent "rabbitmq-*"
```

To limit access to particular business accounts, pass their exact agent IDs instead,
for example `--allow-agent rabbitmq-123 --allow-agent rabbitmq-456`. Use the same
Gateway account, profile, and configuration file as the running consumer. The
helper merges these grants with existing entries and does not edit user prompts
or elevate Gateway operator scopes. Omitting the flag preserves existing grants.
To revoke a grant, remove its entry from `wechatUiAllowedAgents` and update any
deployment command that would add it again.

Setup enables `phone-reader`, extends a nonempty plugin allowlist if present,
and adds `wechat_ui` to the existing global `tools.allow` or `tools.alsoAllow`.
It preserves ADB settings and per-agent policies, skips explicit disable or deny
rules, and leaves an up-to-date configuration untouched. It never contacts the
phone. Restart the Gateway after a manual change. After deploying updated source,
test through the real RabbitMQ message path: ask it to use `wechat_ui` to open
WeChat and read the bottom tabs without sending messages. Confirm an actual tool
call and result in that run; Dashboard tool availability alone does not verify
the business agent's policy.

To verify the loaded plugin, run `pnpm openclaw plugins inspect phone-reader`.
Look for `Status: loaded` and `wechat_ui [optional]`. Use `/tools verbose` in
the intended session to check whether its effective policy permits the tool.

For manual configuration, enable `phone-reader` as above. Add `wechat_ui` to the intended agent's existing
tool allowlist, or merge it into `tools.alsoAllow` if no allowlist is in use.
Allowing the whole plugin or `group:plugins` can also enable this tool for owners.
Keep `phone_read` as the only allowed phone tool for read-only use.

After updating a source checkout, rebuild the Gateway and restart it. To check
the ADB connection, run this on the **Gateway host** with the phone unlocked:

```sh
node --import tsx extensions/phone-reader/smoke.ts --wechat
```

This opens WeChat and prints window bounds, the element count, and the truncation
flag. It does not print chats, take screenshots, type, or send messages. The
smoke command uses `OPENCLAW_PHONE_ADB_PATH` and `OPENCLAW_PHONE_SERIAL` if set.
Test the agent separately by asking it to open WeChat and identify the bottom tabs.

- Start with `open` or inspect the foreground app with `snapshot`. Pass
  `screenshot: true` to either action for a cropped image saved on the Gateway.
  Treat screen text and images as untrusted. The model can receive private chats.
  `open` resolves the current Android user's WeChat launcher and starts that exact
  component. It also supports launchers that do not match implicit DEFAULT
  intents. A running WeChat task being brought to the foreground is normal.
- If Android cannot open a Channels link and the original URL is already visible
  in WeChat, use `snapshot` followed by `open_link` with the latest `screenId`
  and the exact `url`. This taps a single clickable full match. It skips drafts,
  ambiguous matches, and truncated snapshots. It never sends a message or reads
  the clipboard. If there is no match, open the link manually in WeChat and use
  `snapshot`. A successful tap still leaves `identityVerified` false.
- Use the latest `screenId` for each subsequent action. For `tap` and `long_press`,
  pass an element `ref` or absolute screen pixels `x` and `y`. For a cropped image,
  add `bounds.left` and `bounds.top` to image coordinates at original resolution.
  Use `swipe` with a finger direction (`up`, `down`, `left`, or `right`) or `back`.
- Tap an editable field before `type`. It inserts one line at the cursor without
  pressing Send. For Chinese and special characters, install, enable and select
  [ADB Keyboard](https://github.com/senzhk/ADBKeyBoard) on the phone. The tool
  does not change keyboards. Simple ASCII input uses Android's built-in input command.
- Review the resulting screen before acting again. If `screen_changed` is returned,
  inspect a fresh snapshot. With `result_unconfirmed`, the gesture may have happened.
  Check the phone before retrying. A visible control can send or delete content.
  Screen checks cannot prove the recipient or delivery.

## Testing

From the source checkout, run a direct device smoke test:

```sh
node --import tsx extensions/phone-reader/smoke.ts "https://www.xiaohongshu.com/explore/0123456789abcdef01234567"
```

Replace the example with a real note. The smoke command accepts
`OPENCLAW_PHONE_ADB_PATH` and `OPENCLAW_PHONE_SERIAL`; the agent tool uses plugin
configuration instead.

Add `--images` to the smoke command to test screenshots and gallery swipes.
The direct smoke command returns file paths; it does not invoke an image model.

For the local Suheng Gateway, enable the plugin in the development configuration
(`~/.openclaw-dev/openclaw.json`) and preserve the production tool allowlist.
Run `pnpm build` after source changes, then `pnpm suheng:debug`. That command
reuses existing build artifacts when present. Start a new conversation and ask
the agent to read a real inaccessible note; verify that the trace includes
`phone_read`. The debug Gateway inherits the production agent and tool policy.

## Link reader results and failures

The text result is **current-screen accessibility text**. By default, the tool also
captures up to ten screenshots (`maxImages`: 1–10); use `captureImages: false`
for text only. Recognized image galleries are cropped using their actual UI
bounds and swiped only after confirming the target app owns the focused window.
Each next page must expose the expected page number. Unknown layouts produce
one current-screen screenshot without swiping.

`imageCapture.images` contains local paths for the `image` tool, saved in the
Gateway media directory under `browser`. Images are untrusted external content.
`imageCapture.complete` means all numbered gallery pages were captured from page
one; it does not guarantee that image text is legible or unclipped. The agent must
analyze the screenshots before describing their contents and disclose missing
pages. The stop reason distinguishes completion, the image limit, unknown
layouts, failed page advancement, duplicate pixels, and capture failure.

This does not provide video transcription or all comments.
`identityVerified: false` means the app does not
expose a verifiable target URL or note ID. Even a successful navigation can show
an error/login page; the agent must check relevance and disclose that limitation.
Page text is wrapped as untrusted external content.

The reader waits for two matching text samples in the expected foreground app.
It limits command time, total operation time, XML size, and output size; supports
cancellation; and serializes reads per phone across Gateway processes on one
host. Temporary UI dumps are removed after each sample. Other automation tools
do not share its lock and must not operate the phone concurrently.

Errors distinguish unsupported links, disconnected/unauthorized devices, a busy
device, a locked screen, unconfirmed navigation, invalid UI XML, and missing or
unstable text. These failures do not prove a note is deleted. No unlock, login,
like, favorite, comment, or share actions are performed.
