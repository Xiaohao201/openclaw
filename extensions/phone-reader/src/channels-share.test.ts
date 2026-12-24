import { describe, expect, it, vi } from "vitest";
import {
  parseClipboard,
  resolveShare,
  validateFinderLink,
  type ShareDevice,
} from "./channels-share.js";

const url =
  "https://channels.weixin.qq.com/mobile/commonFinderJsApi.html?api=openFinderView&extInfo=" +
  encodeURIComponent(JSON.stringify({ action: "openFinderFeed", feedID: "export/Example_123" }));
const share = "https://weixin.qq.com/sph/Example123";

function parcel(text: string) {
  const buffer = Buffer.alloc(80 + 4 * Math.ceil(text.length / 2));
  Buffer.from(
    "000000000100000001000000ffffffff010000000a00000074006500780074002f0070006c00610069006e0000000000ffffffff",
    "hex",
  ).copy(buffer);
  buffer.writeBigInt64LE(12345n, 52);
  buffer.writeInt32LE(1, 64);
  buffer.writeInt32LE(1, 68);
  buffer.writeInt32LE(text.length, 72);
  buffer.write(text, 76, "utf16le");
  const lines = [];
  for (let i = 0; i < buffer.length; i += 16) {
    const words = [];
    for (let j = i; j < Math.min(i + 16, buffer.length); j += 4) {
      words.push(buffer.readUInt32LE(j).toString(16).padStart(8, "0"));
    }
    lines.push("  0x" + i.toString(16).padStart(8, "0") + ": " + words.join(" ") + " 'ignored'");
  }
  return "Result: Parcel(\n" + lines.join("\n") + ")";
}

describe("Channels share links", () => {
  it("accepts an original export link without rewriting it", () => {
    expect(validateFinderLink(url)).toBe(url);
  });
  it.each([
    url + "&x=more",
    url.replace("export", "other"),
    url.replace(".com/", ".com.evil/"),
    url.replace("openFinderFeed", "other"),
    url + "#x",
    url.replace("Example", "%00"),
    share,
  ])("rejects invalid inputs %s", (value) => {
    expect(() => validateFinderLink(value)).toThrow();
  });
  it("decodes just the Android 9 plain text item with the system timestamp", () => {
    expect(parseClipboard(parcel(share))).toEqual({ text: share, time: 12345n });
    expect(parseClipboard(parcel(url))).toEqual({ text: url, time: 12345n });
    expect(parseClipboard("Result: Parcel(00000000 00000000)")).toBeUndefined();
    expect(parseClipboard(parcel(share).slice(0, -60))).toBeUndefined();
    expect(parseClipboard(parcel(share).replace("00000000:", "00000010:"))).toBeUndefined();
  });
  function mockDevice() {
    const open = vi.fn(async () => {});
    const send = vi.fn(async () => {});
    const latest = vi.fn(async () => ({ text: url, time: 1n }));
    const copy = vi.fn(async () => ({ text: share, time: 2n }));
    const device: ShareDevice = { open, send, latest, copy };
    return { device, open, send, copy, latest };
  }
  it("reuses a matching bubble without sending and does not attest video identity", async () => {
    const { device, send } = mockDevice();
    await expect(resolveShare(device, url, false)).resolves.toMatchObject({
      share_url: share,
      identityVerified: false,
      sent: false,
    });
    expect(send).not.toHaveBeenCalled();
  });
  it("sends only once when explicitly authorized and rechecks the new bubble", async () => {
    const { device, send, latest } = mockDevice();
    latest.mockResolvedValueOnce({ text: "other", time: 0n });
    await expect(resolveShare(device, url, true)).resolves.toMatchObject({
      sent: true,
      share_url: share,
    });
    expect(send).toHaveBeenCalledExactlyOnceWith(url);
    expect(latest).toHaveBeenCalledTimes(2);
  });
  it.each([true, false])("stops on a different link, send permission %s", async (allow) => {
    const { device, send, copy, latest } = mockDevice();
    latest.mockResolvedValue({ text: "wrong", time: 1n });
    await expect(resolveShare(device, url, allow)).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(allow ? 1 : 0);
    expect(copy).not.toHaveBeenCalled();
  });
  it.each([
    [share, 1n],
    [share, 0n],
    ["sensitive", 2n],
    [share + "/evil", 2n],
    ["https://example.org/sph/abc", 2n],
  ] as const)("rejects stale or unrelated copies: %s", async (text, time) => {
    const { device, copy } = mockDevice();
    copy.mockResolvedValue({ text, time });
    await expect(resolveShare(device, url, true)).rejects.toMatchObject({
      code: "result_unconfirmed",
    });
    expect(copy).toHaveBeenCalledOnce();
  });
});
