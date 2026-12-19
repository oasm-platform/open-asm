import * as http from 'node:http';

export interface SseEvent {
  event: string;
  data: string;
}

/** Minimal SSE reader for the MCP transport: supertest buffers, this streams. */
export class SseStream {
  private readonly events: SseEvent[] = [];
  private waiters: Array<() => void> = [];

  private constructor(private readonly req: http.ClientRequest) {}

  static open(url: string, headers: Record<string, string>): Promise<SseStream> {
    return new Promise((resolve, reject) => {
      const req = http.get(url, { headers }, (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`SSE connection answered ${res.statusCode}`));
          return;
        }
        const stream = new SseStream(req);
        let buffer = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          buffer += chunk.replace(/\r\n/g, '\n');
          let end: number;
          while ((end = buffer.indexOf('\n\n')) >= 0) {
            const raw = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            stream.push(raw);
          }
        });
        resolve(stream);
      });
      req.on('error', reject);
    });
  }

  private push(raw: string): void {
    let event = 'message';
    const data: string[] = [];
    for (const line of raw.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
    }
    if (data.length === 0) return;
    this.events.push({ event, data: data.join('\n') });
    const waiters = this.waiters;
    this.waiters = [];
    waiters.forEach((wake) => wake());
  }

  /** The first event (already received or still to come) matching `predicate`. */
  async next(
    predicate: (event: SseEvent) => boolean,
    timeoutMs = 15_000,
  ): Promise<SseEvent> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const index = this.events.findIndex(predicate);
      if (index >= 0) return this.events.splice(index, 1)[0];
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('Timed out waiting for an SSE event');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, remaining);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  close(): void {
    this.req.destroy();
  }
}
