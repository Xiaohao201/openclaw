import { z } from "zod";
import { acquirePhone, PhoneError, type PhoneOptions } from "./reader.js";

const feed = z.strictObject({
  action: z.literal("openFinderFeed"),
  feedID: z.string().regex(/^export\/[a-zA-Z0-9_-]{8,192}$/),
});

export function validateFinderLink(input: string) {
  // Only dispatch the public feed action. Never forward arbitrary text or query parameters.
  if (
    /^https:\/\/channels\.weixin\.qq\.com\/mobile\/commonFinderJsApi\.html\?api=openFinderView&extInfo=[A-Za-z0-9%_./+-]{1,640}$/.test(
      input,
    )
  ) {
    try {
      if (feed.safeParse(JSON.parse(new URL(input).searchParams.get("extInfo") ?? "")).success) {
        return input;
      }
    } catch {
      /* Reject malformed JSON without echoing the input. */
    }
  }
  throw new PhoneError(
    "unsupported_url",
    "Expected the original HTTPS openFinderView link with an exported feedID.",
  );
}

type Clip = { time: bigint; text: string };
// Android 9 IClipboard.getPrimaryClip, single text/plain item with a null label.
// Reject unknown parcel layouts rather than searching arbitrary clipboard data for URLs.
export function parseClipboard(output: string): Clip | undefined {
  const data = Buffer.alloc(4096);
  let offset = 0;
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*0x([0-9a-f]{8}):\s+((?:[a-f0-9]{8}\s+){1,4})/i.exec(line);
    if (!match) {
      continue;
    }
    if (Number.parseInt(match[1], 16) !== offset) {
      return;
    }
    for (const word of match[2].trim().split(/\s+/)) {
      if (offset >= data.length) {
        return;
      }
      data.writeUInt32LE(Number.parseInt(word, 16), offset);
      offset += 4;
    }
  }
  if (
    offset < 80 ||
    data.readInt32LE(0) !== 0 ||
    data.readInt32LE(4) !== 1 ||
    data.readInt32LE(8) !== 1 ||
    data.readInt32LE(12) !== -1 ||
    data.readInt32LE(16) !== 1 ||
    data.readInt32LE(20) !== 10 ||
    data.toString("utf16le", 24, 46) !== "text/plain\0" ||
    data.readInt32LE(48) !== -1 ||
    data.readInt32LE(60) !== 0 ||
    data.readInt32LE(64) !== 1 ||
    data.readInt32LE(68) !== 1
  ) {
    return;
  }
  const time = data.readBigInt64LE(52);
  const length = data.readInt32LE(72);
  const end = 76 + 2 * length;
  if (time <= 0n || length < 1 || end + 2 > offset || data.readUInt16LE(end) !== 0) {
    return;
  }
  return { time, text: data.toString("utf16le", 76, end) };
}

export type ShareDevice = {
  open: () => Promise<void>;
  latest: () => Promise<Clip | undefined>;
  send: (url: string) => Promise<void>;
  copy: () => Promise<Clip | undefined>;
};

export async function resolveShare(device: ShareDevice, input: string, allowSend: boolean) {
  const url = validateFinderLink(input);
  await device.open();
  let original = await device.latest();
  let sent = false;
  if (original?.text !== url && allowSend) {
    await device.send(url);
    sent = true;
    original = await device.latest();
  }
  if (original?.text !== url) {
    throw new PhoneError(
      sent ? "result_unconfirmed" : "wechat_open_required",
      sent
        ? "File Transfer was used but the new message could not be verified. Do not resend."
        : "Show the exact link as the last message in File Transfer, or explicitly authorize sending it there.",
    );
  }
  const result = await device.copy();
  if (
    !result ||
    result.time <= original.time ||
    !/^https:\/\/weixin\.qq\.com\/sph\/[A-Za-z0-9_-]{1,128}$/.test(result.text)
  ) {
    throw new PhoneError(
      "result_unconfirmed",
      "No fresh WeChat short link was confirmed. Do not repeat automatically.",
    );
  }
  return {
    ok: true,
    share_url: result.text,
    source: "wechat_copy_link",
    sent,
    identityVerified: false,
  };
}

export async function channelsShare(
  input: string,
  allowSend: boolean,
  options: PhoneOptions,
  signal?: AbortSignal,
) {
  validateFinderLink(input);
  const { createShareDevice } = await import("./channels-device.runtime.js");
  const phone = await acquirePhone(options, undefined, signal);
  try {
    return await resolveShare(
      createShareDevice(phone, options.adbPath ?? "adb", parseClipboard),
      input,
      allowSend,
    );
  } finally {
    await phone.release();
  }
}
