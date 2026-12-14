import { describe, expect, it, vi } from 'vitest';
import {
  createSseCursorTracker,
  trackSseResponse,
  type SseCursorTracker,
} from './sse-cursor';

const enc = new TextEncoder();
const event = (id: string | null, data: unknown) =>
  `${id ? `id: ${id}\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`;
const feed = (tracker: SseCursorTracker, text: string) =>
  tracker.feed(enc.encode(text));

describe('createSseCursorTracker', () => {
  it('has no cursor before the first event with an id', () => {
    const tracker = createSseCursorTracker();
    feed(tracker, event(null, { type: 'data-browser-screenshot' }));
    expect(tracker.resumePoint()).toEqual({ cursor: null, safe: true });
  });

  it('follows the id of the last complete event', () => {
    const tracker = createSseCursorTracker();
    feed(tracker, event('1-0', { type: 'start' }) + event('2-0', { type: 'start-step' }));
    expect(tracker.resumePoint().cursor).toBe('2-0');
  });

  it('does not count an event cut off before its blank line', () => {
    const tracker = createSseCursorTracker();
    feed(tracker, event('1-0', { type: 'start' }));
    feed(tracker, 'id: 2-0\ndata: {"type":"text-del');
    expect(tracker.resumePoint().cursor).toBe('1-0');
    feed(tracker, 'ta"}\n\n');
    expect(tracker.resumePoint().cursor).toBe('2-0');
  });

  it('reads events split across chunks and CRLF line ends', () => {
    const tracker = createSseCursorTracker();
    feed(tracker, 'id: 4-0\r\ndata: {"type":"start"}\r');
    feed(tracker, '\n\r\n');
    expect(tracker.resumePoint().cursor).toBe('4-0');
  });

  it('is unsafe while a text, reasoning or tool input part is open, safe once it closed', () => {
    const tracker = createSseCursorTracker();
    feed(tracker, event('1-0', { type: 'text-start', id: 'a' }));
    expect(tracker.resumePoint()).toEqual({ cursor: '1-0', safe: false });
    feed(tracker, event('2-0', { type: 'text-delta', id: 'a', delta: 'x' }));
    expect(tracker.resumePoint().safe).toBe(false);
    feed(tracker, event('3-0', { type: 'text-end', id: 'a' }));
    expect(tracker.resumePoint()).toEqual({ cursor: '3-0', safe: true });

    feed(tracker, event('4-0', { type: 'reasoning-start', id: 'r' }));
    expect(tracker.resumePoint().safe).toBe(false);
    feed(tracker, event('5-0', { type: 'reasoning-end', id: 'r' }));
    expect(tracker.resumePoint().safe).toBe(true);

    feed(tracker, event('6-0', { type: 'tool-input-start', toolCallId: 't1' }));
    expect(tracker.resumePoint().safe).toBe(false);
    feed(tracker, event('7-0', { type: 'tool-input-available', toolCallId: 't1' }));
    expect(tracker.resumePoint().safe).toBe(true);
  });

  it('keeps parts of different ids apart', () => {
    const tracker = createSseCursorTracker();
    feed(tracker, event('1-0', { type: 'text-start', id: 'a' }));
    feed(tracker, event('2-0', { type: 'text-start', id: 'b' }));
    feed(tracker, event('3-0', { type: 'text-end', id: 'a' }));
    expect(tracker.resumePoint().safe).toBe(false);
  });

  it('reports the terminator, and forgets it for the next response', () => {
    const tracker = createSseCursorTracker();
    feed(tracker, event(null, '[DONE]'));
    expect(tracker.sawDone).toBe(true);
    tracker.beginResponse();
    expect(tracker.sawDone).toBe(false);
  });

  it('counts an error chunk as an intended end: the server closes after it', () => {
    const tracker = createSseCursorTracker();
    feed(tracker, event('3-0', { type: 'error', errorText: 'boom' }));
    expect(tracker.sawDone).toBe(true);
  });

  it('keeps the cursor across responses and forgets it on reset', () => {
    const tracker = createSseCursorTracker();
    feed(tracker, event('9-0', { type: 'start' }));
    tracker.beginResponse();
    expect(tracker.resumePoint().cursor).toBe('9-0');
    tracker.reset();
    expect(tracker.resumePoint()).toEqual({ cursor: null, safe: true });
  });
});

describe('trackSseResponse', () => {
  const streamResponse = (parts: string[], error?: Error) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          parts.forEach((part) => controller.enqueue(enc.encode(part)));
          if (error) controller.error(error);
          else controller.close();
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );

  it('passes the body through while tracking it, and reports a proper end', async () => {
    const tracker = createSseCursorTracker();
    const hooks = { onEnd: vi.fn(), onError: vi.fn() };
    const body = event('1-0', { type: 'start' }) + event(null, '[DONE]');

    const text = await trackSseResponse(streamResponse([body]), tracker, hooks).text();

    expect(text).toBe(body);
    expect(tracker.resumePoint().cursor).toBe('1-0');
    expect(hooks.onEnd).toHaveBeenCalledWith(true);
    expect(hooks.onError).not.toHaveBeenCalled();
  });

  it('reports an end without the terminator as a cut', async () => {
    const tracker = createSseCursorTracker();
    const hooks = { onEnd: vi.fn(), onError: vi.fn() };

    await trackSseResponse(
      streamResponse([event('1-0', { type: 'start' })]),
      tracker,
      hooks,
    ).text();

    expect(hooks.onEnd).toHaveBeenCalledWith(false);
  });

  it('reports a read error and still fails the consumer with it', async () => {
    const tracker = createSseCursorTracker();
    const hooks = { onEnd: vi.fn(), onError: vi.fn() };
    const boom = new TypeError('network error');

    const response = trackSseResponse(
      streamResponse([event('1-0', { type: 'start' })], boom),
      tracker,
      hooks,
    );

    await expect(response.text()).rejects.toThrow('network error');
    expect(hooks.onError).toHaveBeenCalledWith(boom);
    expect(hooks.onEnd).not.toHaveBeenCalled();
  });

  it('reports neither when the consumer cancels', async () => {
    const tracker = createSseCursorTracker();
    const hooks = { onEnd: vi.fn(), onError: vi.fn() };
    const response = trackSseResponse(
      streamResponse([event('1-0', { type: 'start' })]),
      tracker,
      hooks,
    );

    await response.body!.cancel();

    expect(hooks.onEnd).not.toHaveBeenCalled();
    expect(hooks.onError).not.toHaveBeenCalled();
  });

  it('leaves a 204 and an error response alone', () => {
    const tracker = createSseCursorTracker();
    const hooks = { onEnd: vi.fn(), onError: vi.fn() };
    const noContent = new Response(null, { status: 204 });
    const failed = new Response('{}', { status: 503 });

    expect(trackSseResponse(noContent, tracker, hooks)).toBe(noContent);
    expect(trackSseResponse(failed, tracker, hooks)).toBe(failed);
  });
});
