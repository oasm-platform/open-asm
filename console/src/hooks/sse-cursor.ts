/**
 * Follows an agent SSE stream on its way to the AI SDK, to resume it after a
 * drop: the id of the last complete event (the server sends each chunk's
 * Redis stream id as the SSE `id:`), whether the stream ended properly, and
 * whether that point is a safe one to continue from.
 *
 * A resume from a cursor continues the answer the SDK already holds, but the
 * SDK rejects a delta whose part (text, reasoning, tool input) it has not seen
 * start. So a cursor is only `safe` when no such part was open at it;
 * otherwise the client replays the run from its start instead.
 */

const OPENS: Record<string, string> = {
  'text-start': 'text',
  'reasoning-start': 'reasoning',
  'tool-input-start': 'tool',
};
const CLOSES: Record<string, string> = {
  'text-end': 'text',
  'reasoning-end': 'reasoning',
  'tool-input-available': 'tool',
  'tool-input-error': 'tool',
};

export interface ResumePoint {
  /** Id of the last complete event that had one; null before the first */
  cursor: string | null;
  /** No text/reasoning/tool-input part was open at the cursor */
  safe: boolean;
}

export interface SseCursorTracker {
  /** A new run starts, or a replay from the start: forget everything */
  reset(): void;
  /** A response (first or resumed) starts: its end is judged on its own */
  beginResponse(): void;
  feed(chunk: Uint8Array): void;
  /** The response ended on purpose: the `[DONE]` terminator, or an error chunk (the server ends the stream after one) */
  readonly sawDone: boolean;
  resumePoint(): ResumePoint;
}

export function createSseCursorTracker(): SseCursorTracker {
  const decoder = new TextDecoder();
  let buffer = '';
  let sawDone = false;
  let cursor: string | null = null;
  let safe = true;
  const open = new Set<string>();

  const apply = (data: string): void => {
    if (data === '[DONE]') {
      sawDone = true;
      return;
    }
    let chunk: { type?: unknown; id?: unknown; toolCallId?: unknown };
    try {
      chunk = JSON.parse(data) as typeof chunk;
    } catch {
      return;
    }
    const type = typeof chunk.type === 'string' ? chunk.type : '';
    const partId = String(chunk.toolCallId ?? chunk.id ?? '');
    if (type in OPENS) open.add(`${OPENS[type]}:${partId}`);
    else if (type in CLOSES) open.delete(`${CLOSES[type]}:${partId}`);
    else if (type === 'finish') open.clear();
    // The server ends the stream after an error chunk, without [DONE]: that is
    // not a drop to resume from
    if (type === 'error') sawDone = true;
  };

  const processEvent = (block: string): void => {
    let id: string | undefined;
    const data: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('id:')) id = line.slice(3).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    if (data.length > 0) apply(data.join('\n'));
    if (id) {
      cursor = id;
      safe = open.size === 0;
    }
  };

  return {
    reset() {
      buffer = '';
      sawDone = false;
      cursor = null;
      safe = true;
      open.clear();
    },
    beginResponse() {
      buffer = '';
      sawDone = false;
    },
    feed(chunk) {
      buffer += decoder.decode(chunk, { stream: true });
      // An event is complete at its blank line; a cut-off one is not counted
      const events = buffer.split(/\r?\n\r?\n/);
      buffer = events.pop() ?? '';
      for (const event of events) processEvent(event);
    },
    get sawDone() {
      return sawDone;
    },
    resumePoint: () => ({ cursor, safe }),
  };
}

export interface SseTapHooks {
  /** The server closed the stream (`sawDone` tells a proper end from a cut) */
  onEnd(sawDone: boolean): void;
  /** Reading the stream failed (connection reset, network down) */
  onError(error: unknown): void;
}

/**
 * Passes the body through to its consumer while the tracker reads it. Only
 * ends the consumer did not cause are reported: a cancel (the user stopped,
 * the page left) is neither.
 */
export function tapSseBody(
  body: ReadableStream<Uint8Array>,
  tracker: SseCursorTracker,
  hooks: SseTapHooks,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        let result: ReadableStreamReadResult<Uint8Array>;
        try {
          result = await reader.read();
        } catch (error) {
          hooks.onError(error);
          controller.error(error);
          return;
        }
        if (result.done) {
          hooks.onEnd(tracker.sawDone);
          controller.close();
          return;
        }
        // On demand (no read-ahead): the event is counted as it is handed over
        tracker.feed(result.value);
        controller.enqueue(result.value);
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  );
}

/** Wraps a streaming response; anything else (204, an error body) is returned as is */
export function trackSseResponse(
  response: Response,
  tracker: SseCursorTracker,
  hooks: SseTapHooks,
): Response {
  const isStream =
    response.ok &&
    response.status !== 204 &&
    !!response.body &&
    (response.headers?.get?.('content-type') ?? '').includes(
      'text/event-stream',
    );
  if (!isStream || !response.body) return response;
  tracker.beginResponse();
  return new Response(tapSseBody(response.body, tracker, hooks), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
