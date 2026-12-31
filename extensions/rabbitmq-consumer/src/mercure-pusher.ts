import { artifactStreamPrefixLength, type ArtifactLinks } from "./artifact-links.js";
import { CITATIONS_MARKER } from "./citations.js";
import { mediaLinesToMarkdown, pendingMediaLineLen } from "./media-lines.js";
import { normalizeChineseProseQuotes, stripInternalRefs } from "./sanitize-output.js";
import type { ActivityStep } from "./tool-activity.js";
import type { Citation, MercureConfig } from "./types.js";

export type ReportDelivery = { sessionId: string; historyId: number };

/** Narrow event surface shared by the real Mercure client and local debug recorder. */
export interface MercureEventPusher {
  pushBrowserAssistance?(
    topic: string,
    notice: Record<string, unknown>,
    historyId: number,
  ): Promise<boolean>;
  pushText(topic: string, content: string, historyId?: number): Promise<boolean>;
  pushProgress(topic: string, content: string, historyId?: number): Promise<boolean>;
  pushStep(topic: string, step: ActivityStep, historyId?: number): Promise<boolean>;
  pushCitations(topic: string, citations: Citation[], historyId?: number): Promise<boolean>;
  pushDone(topic: string, historyId?: number): Promise<boolean>;
  pushReportCreated(topic: string, taskId: number, delivery?: ReportDelivery): Promise<boolean>;
  pushError(topic: string, error: string, historyId?: number): Promise<boolean>;
}

/**
 * Mercure Hub push client.
 *
 * Ported from Python mercure_manager.py MercureManager.
 * Uses Node.js native fetch() to POST to the Mercure Hub.
 */
export class MercurePusher implements MercureEventPusher {
  async pushBrowserAssistance(
    topic: string,
    notice: Record<string, unknown>,
    historyId: number,
  ): Promise<boolean> {
    return this.sendToMercure(topic, { type: "browser_assistance", notice, historyId });
  }
  private readonly hubUrl: string;
  private readonly jwtSecret: string;

  constructor(config: MercureConfig) {
    this.hubUrl = config.hubUrl;
    this.jwtSecret = config.jwtSecret;
  }

  /**
   * Generate a publisher JWT token (HS256).
   * Uses the Web Crypto API available in Node 22+.
   */
  private async generatePublisherJwt(): Promise<string> {
    const encoder = new TextEncoder();

    const header = encoder.encode(JSON.stringify({ alg: "HS256", typ: "JWT" }));
    const payload = encoder.encode(JSON.stringify({ mercure: { publish: ["*"] } }));

    const headerB64 = this.base64UrlEncode(header);
    const payloadB64 = this.base64UrlEncode(payload);
    const signingInput = `${headerB64}.${payloadB64}`;

    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(this.jwtSecret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );

    const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(signingInput));
    const signatureB64 = this.base64UrlEncode(new Uint8Array(signature));

    return `${signingInput}.${signatureB64}`;
  }

  private base64UrlEncode(data: Uint8Array | ArrayBuffer): string {
    const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
    let binary = "";
    for (const byte of bytes) {
      binary += String.fromCharCode(byte);
    }
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  /**
   * Push a text chunk (typewriter effect).
   * `historyId` tags the chunk with its originating chat turn so the frontend
   * can drop chunks that belong to another turn (stale SSE subscriptions on
   * the shared per-user topic used to render them into old bubbles).
   */
  async pushText(topic: string, content: string, historyId?: number): Promise<boolean> {
    return this.sendToMercure(topic, {
      type: "text",
      content,
      ...(historyId === undefined ? {} : { historyId }),
    });
  }

  /**
   * Push a sanitized activity status line (e.g. "正在查询分析数据（第 2 步）…").
   * Typed `progress` (not `text`) so the frontend renders it as a transient
   * "working" indicator instead of appending it to the reply bubble.
   */
  async pushProgress(topic: string, content: string, historyId?: number): Promise<boolean> {
    return this.sendToMercure(topic, {
      type: "progress",
      content,
      ...(historyId === undefined ? {} : { historyId }),
    });
  }

  /**
   * Push a structured timeline step (start/end) for the frontend's collapsible
   * "工作过程" panel. Typed `step` so the frontend appends it to the assistant
   * message's step list instead of the reply body. Carries only the sanitized
   * label/category plus bounded public observations from the narrator — never
   * raw tool args, links, credentials, or internal errors.
   */
  async pushStep(topic: string, step: ActivityStep, historyId?: number): Promise<boolean> {
    return this.sendToMercure(topic, {
      type: "step",
      ...step,
      ...(historyId === undefined ? {} : { historyId }),
    });
  }

  /**
   * Push the structured citation/footnote sources for an answer. Typed
   * `citations` so the frontend attaches them to the assistant message (inline
   * `[n]` cards + end-of-answer sources panel) instead of the reply body. Sent
   * as one whole payload (not streamed) right before `done`.
   */
  async pushCitations(topic: string, citations: Citation[], historyId?: number): Promise<boolean> {
    return this.sendToMercure(topic, {
      type: "citations",
      citations,
      ...(historyId === undefined ? {} : { historyId }),
    });
  }

  /** Push a done signal (frontend stops animation), tagged with the chat turn. */
  async pushDone(topic: string, historyId?: number): Promise<boolean> {
    return this.sendToMercure(topic, {
      type: "done",
      ...(historyId === undefined ? {} : { historyId }),
    });
  }

  /**
   * Announce a queued report task so the frontend can render a placeholder
   * card immediately; later `report_text`/`report`/`report_done` events from
   * the report-generator carry the same taskId and update that card in place.
   */
  async pushReportCreated(
    topic: string,
    taskId: number,
    delivery?: ReportDelivery,
  ): Promise<boolean> {
    return this.sendToMercure(topic, { type: "report_created", taskId, ...delivery });
  }

  /** Push an error signal, tagged with the chat turn. */
  async pushError(topic: string, error: string, historyId?: number): Promise<boolean> {
    return this.sendToMercure(topic, {
      type: "error",
      error,
      ...(historyId === undefined ? {} : { historyId }),
    });
  }

  private async sendToMercure(topic: string, data: Record<string, unknown>): Promise<boolean> {
    try {
      const token = await this.generatePublisherJwt();

      const params = new URLSearchParams();
      params.set("topic", topic);
      params.set("data", JSON.stringify(data));

      const response = await fetch(this.hubUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: params.toString(),
        signal: AbortSignal.timeout(30_000),
      });

      return response.ok;
    } catch {
      return false;
    }
  }
}

/**
 * Buffered streaming pusher that collects small text chunks and flushes
 * them as batched Mercure pushes, creating a typewriter effect.
 *
 * Mirrors the Python `_stream_response_with_mercure` pattern:
 * each LLM delta is forwarded to the frontend in near-real-time.
 */
export class StreamingMercurePusher {
  private readonly pusher: MercureEventPusher;
  private readonly topic: string;
  private readonly historyId: number | undefined;
  private readonly flushIntervalMs: number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private fullText = "";
  /**
   * Offset into {@link fullText} up to which the VISIBLE stream has been pushed.
   * The visible region ends at the citations marker (if any), so once the model
   * starts the machine citations block nothing more is streamed to the client.
   */
  private pushedLen = 0;
  /**
   * Chains flushes so pushes always reach the hub in order. Without it, a
   * timer-scheduled flush still in flight races the `done` POST from
   * `finish()`; when `done` wins, the frontend finalizes the bubble and drops
   * the late tail chunk (reply truncated mid-sentence).
   */
  private pending: Promise<void> = Promise.resolve();

  constructor(
    pusher: MercureEventPusher,
    topic: string,
    historyId?: number,
    flushIntervalMs = 80,
    private readonly artifactLinks?: ArtifactLinks,
  ) {
    this.pusher = pusher;
    this.topic = topic;
    this.historyId = historyId;
    this.flushIntervalMs = flushIntervalMs;
  }

  /** Append a text delta from the LLM stream. */
  appendDelta(delta: string): void {
    if (!delta || this.stopped) {
      return;
    }
    this.fullText += delta;
    this.scheduleFlush();
  }

  /**
   * Get all accumulated text so far — INCLUDING the citations block (marker +
   * JSON) if the model has emitted it. Callers that need the user-visible reply
   * must split it off with {@link splitCitations}.
   */
  getFullText(): string {
    return this.fullText;
  }

  /** Freeze output immediately without waiting for backend execution to settle. */
  stop(): void {
    this.stopped = true;
    this.cancelTimer();
    this.pushedLen = this.fullText.length;
  }

  /**
   * End of the visible region: the citations marker if the model has started the
   * machine block, otherwise the whole accumulated text. Everything at/after the
   * marker is withheld from the client so the raw JSON never flashes on screen.
   */
  private visibleLimit(): number {
    const idx = this.fullText.indexOf(CITATIONS_MARKER);
    return idx < 0 ? this.fullText.length : idx;
  }

  /**
   * Flush buffered text immediately (ordered after in-flight pushes), stripping
   * any internal references before they reach the client.
   *
   * Uses {@link stripInternalRefs} (refs only, NO whitespace tidying): a chunk
   * boundary is arbitrary and often lands on the blank line between markdown
   * blocks or the space after a `###` marker, so trimming per chunk would delete
   * that structural whitespace and the frontend would render glued, broken
   * markdown (`---##`, `###1.`). The final persisted response is tidied once as a
   * whole document in the chat pipeline, where boundary whitespace is interior.
   *
   * To keep a path that straddles two flush windows from being pushed half-open
   * (and thus slipping past the sanitizer), an unterminated code span — odd
   * number of backticks — is held back in the buffer until its closing backtick
   * arrives. `finish()` passes `final` to flush the tail unconditionally so a
   * never-closed backtick still drains.
   */
  async flush(opts?: { final?: boolean }): Promise<void> {
    this.cancelTimer();
    const start = this.pushedLen;
    let rawChunk = this.fullText.slice(start, this.visibleLimit());
    if (!opts?.final) {
      // URLs and Markdown destinations can straddle arbitrarily many deltas.
      // Hold potential links until the line ends; ordinary prose still streams.
      if (this.artifactLinks) {
        rawChunk = rawChunk.slice(0, artifactStreamPrefixLength(rawChunk));
      }
      // Hold back a tail that is a partial prefix of the citations marker, so a
      // marker straddling two flush windows (`…\n<<<CIT` then `ATIONS>>>…`) is
      // never streamed as visible text before we can recognize and truncate it.
      const partial = partialMarkerSuffixLen(rawChunk, CITATIONS_MARKER);
      if (partial > 0) {
        rawChunk = rawChunk.slice(0, rawChunk.length - partial);
      }
      // Hold back an unterminated code span (odd number of backticks) until its
      // closing backtick arrives, so an internal path straddling two windows is
      // not pushed half-open past the sanitizer.
      if ((rawChunk.match(/`/g)?.length ?? 0) % 2 === 1) {
        const lastTick = rawChunk.lastIndexOf("`");
        rawChunk = rawChunk.slice(0, lastTick);
      }
      // Hold back a `MEDIA:` line that has not reached its newline yet. The
      // directive can only be rewritten into markdown as a whole line, so
      // pushing it half-open strands a literal "MEDIA:https" in the customer's
      // view and the image never renders.
      const pendingMedia = pendingMediaLineLen(rawChunk);
      if (pendingMedia > 0) {
        rawChunk = rawChunk.slice(0, rawChunk.length - pendingMedia);
      }
    }
    let consumedLength = rawChunk.length;
    const end = start + consumedLength;
    let chunk = normalizeChineseProseQuotes(this.fullText.slice(0, end)).slice(start, end);
    if (!opts?.final) {
      // An opening quote may arrive in one LLM delta and its closing quote in a
      // later one. Hold that incomplete tail so we can emit a paired “…” rather
      // than leaking an immutable straight opening quote to the live frontend.
      // Straight quotes on already-complete lines are safe technical content
      // (for example JSON) and are released unchanged by the document normalizer.
      const incompleteLineStart = chunk.lastIndexOf("\n") + 1;
      const pendingQuote = chunk.indexOf('"', incompleteLineStart);
      if (pendingQuote >= 0) {
        chunk = chunk.slice(0, pendingQuote);
        consumedLength = pendingQuote;
      }
    }
    // Advance by the RAW consumed length (not the sanitized length): stripped
    // internal refs were still part of the visible stream we've now consumed.
    this.pushedLen += consumedLength;
    // Duplicate check runs against the whole reply so far, not just this chunk:
    // the tool's `![](url)` and the model's `MEDIA:url` land in different windows.
    const checked = this.artifactLinks?.sanitize(chunk) ?? chunk;
    const safe = mediaLinesToMarkdown(
      stripInternalRefs(checked),
      this.artifactLinks?.sanitize(this.fullText) ?? this.fullText,
    );
    this.pending = this.pending.then(async () => {
      // Once failed, skip queued chunks; only an already-started POST must drain.
      if (safe && !this.stopped) {
        await this.pusher.pushText(this.topic, safe, this.historyId);
      }
    });
    await this.pending;
  }

  /**
   * Push the structured citations for this answer (whole payload, ordered after
   * any in-flight text pushes). Call before {@link finish}. No-op on empty list.
   */
  async pushCitations(citations: Citation[]): Promise<void> {
    if (!citations.length) {
      return;
    }
    this.pending = this.pending.then(async () => {
      await this.pusher.pushCitations(this.topic, citations, this.historyId);
    });
    await this.pending;
  }

  /** Drain text before allowing a separately retried completion signal. */
  async finishText(): Promise<void> {
    await this.flush({ final: true });
    const deliveries = this.artifactLinks?.deliveryLinks();
    if (deliveries) {
      await this.pusher.pushText(this.topic, deliveries, this.historyId);
    }
  }
  async finish(): Promise<boolean> {
    await this.finishText();
    return this.pusher.pushDone(this.topic, this.historyId);
  }

  /** Push an error after draining in-flight text pushes. */
  async pushError(error: string): Promise<boolean> {
    this.stopped = true;
    this.cancelTimer();
    // Freeze the visible cursor so no further deltas can be streamed after the
    // error (any tail is dropped, matching the old buffer-clear behavior).
    this.pushedLen = this.fullText.length;
    // A rejected text push must not poison the terminal notification chain.
    await this.pending.catch(() => {});
    return this.pusher.pushError(this.topic, error, this.historyId);
  }

  private scheduleFlush(): void {
    if (this.timer) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush().catch(() => {});
    }, this.flushIntervalMs);
  }

  private cancelTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}

/**
 * Length of the longest suffix of `text` that is a proper, non-empty prefix of
 * `marker` (0 if none). Used to hold back a chunk tail that might be the start
 * of the citations marker split across two flush windows.
 */
function partialMarkerSuffixLen(text: string, marker: string): number {
  const max = Math.min(text.length, marker.length - 1);
  for (let k = max; k > 0; k -= 1) {
    if (text.endsWith(marker.slice(0, k))) {
      return k;
    }
  }
  return 0;
}
