import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AGENT_BROWSER_TOOLS,
  MAX_BROWSER_VIEWS,
  mergeBrowserScreenshot,
  urlOfCommand,
  type LiveBrowserScreenshot,
} from './browser-panel';

const shot = (
  toolCallId: string,
  extra: Partial<LiveBrowserScreenshot> = {},
): LiveBrowserScreenshot => ({
  toolCallId,
  command: `browser_click {"ref":"${toolCallId}"}`,
  image: toolCallId,
  browserSessionId: 'b-main',
  ...extra,
});

describe('mergeBrowserScreenshot', () => {
  it("replaces only its own session's picture, keeping the order", () => {
    const views = [
      shot('a1', { browserSessionId: 'b-a' }),
      shot('b1', { browserSessionId: 'b-b' }),
    ];
    const next = mergeBrowserScreenshot(
      views,
      shot('a2', { browserSessionId: 'b-a' }),
    );
    expect(next.map((v) => v.toolCallId)).toEqual(['a2', 'b1']);
  });

  it('adds a new session after the others', () => {
    const next = mergeBrowserScreenshot(
      [shot('a1', { browserSessionId: 'b-a' })],
      shot('s1', {
        browserSessionId: 'b-s',
        subagent: { id: 's1', name: 'recon' },
      }),
    );
    expect(next.map((v) => v.toolCallId)).toEqual(['a1', 's1']);
  });

  it('keys a view by its session alone', () => {
    const views = mergeBrowserScreenshot(
      [shot('a1', { browserSessionId: 'b-a' })],
      shot('a2', {
        browserSessionId: 'b-a',
        subagent: { id: 's1', name: 'recon' },
      }),
    );
    expect(views.map((v) => v.toolCallId)).toEqual(['a2']);
  });

  it('drops the view updated longest ago past the cap', () => {
    const views = Array.from({ length: MAX_BROWSER_VIEWS }, (_, i) =>
      shot(`v${i}`, { browserSessionId: `b-${i}`, receivedAt: i === 3 ? 0 : 10 + i }),
    );
    const next = mergeBrowserScreenshot(
      views,
      shot('new', { browserSessionId: 'b-new', receivedAt: 100 }),
    );
    expect(next).toHaveLength(MAX_BROWSER_VIEWS);
    expect(next.map((v) => v.toolCallId)).not.toContain('v3');
    expect(next.at(-1)?.toolCallId).toBe('new');
  });
});

describe('page URL of a view', () => {
  const navigate = (id: string, url: string) =>
    shot(id, { command: `browser_navigate {"url":"${url}"}` });

  it('reads the url of a navigation', () => {
    expect(urlOfCommand('browser_navigate {"url":"https://a.test/x"}')).toBe(
      'https://a.test/x',
    );
    expect(urlOfCommand('browser_tab_new {"url":"http://b.test"}')).toBe(
      'http://b.test',
    );
  });

  it('strips control and bidi characters that could fake the host', () => {
    expect(
      urlOfCommand('browser_navigate {"url":"https://\\u202eevil.test\\u200b/x\\n"}'),
    ).toBe('https://evil.test/x');
    expect(urlOfCommand('browser_navigate {"url":"\\u202e"}')).toBeNull();
  });

  it('reads no url from other tools, bad JSON or a non-string url', () => {
    expect(urlOfCommand('browser_click {"url":"https://a.test"}')).toBeNull();
    expect(urlOfCommand('browser_navigate {oops')).toBeNull();
    expect(urlOfCommand('browser_navigate {"url":3}')).toBeNull();
    expect(urlOfCommand('browser_navigate')).toBeNull();
  });

  it('keeps the last navigation url across later actions of the session', () => {
    const first = mergeBrowserScreenshot([], navigate('n1', 'https://a.test'));
    const next = mergeBrowserScreenshot(first, shot('c1'));
    expect(next[0].url).toBe('https://a.test');
    const moved = mergeBrowserScreenshot(next, navigate('n2', 'https://b.test'));
    expect(moved[0].url).toBe('https://b.test');
  });

  it('leaves the url unset until the session navigates', () => {
    expect(mergeBrowserScreenshot([], shot('c1'))[0].url).toBeUndefined();
  });
});

describe('AGENT_BROWSER_TOOLS', () => {
  it("lists exactly the agent browser's tools of the connector manifest", () => {
    const manifest = JSON.parse(
      readFileSync(
        resolve(__dirname, '../../../../../core-api/resources/connectors/manifest.json'),
        'utf8',
      ),
    ) as { connectors: { agentBrowser?: { tools: { name: string }[] } }[] };
    const browser = manifest.connectors.find((c) => c.agentBrowser)?.agentBrowser;
    expect([...AGENT_BROWSER_TOOLS].sort()).toEqual(
      (browser?.tools ?? []).map((t) => t.name).sort(),
    );
  });
});
