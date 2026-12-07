import { agentFunctionWith } from '../agents.tools.testing';
import { WebFetchTools } from './web-fetch.tool';

const PROXY_REFUSAL =
  'This workspace routes scan traffic through upstream proxies; agent network tools are not supported with upstream proxies yet.';

describe('WebFetchTools retrieve_web_page', () => {
  let fetchSpy: jest.SpyInstance;
  beforeEach(() => {
    fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response('hello', { status: 200 }));
  });
  afterEach(() => fetchSpy.mockRestore());

  const run = (hasEnabledProxies: jest.Mock) =>
    (
      agentFunctionWith(WebFetchTools, 'retrieve_web_page', {
        proxyGate: { hasEnabledProxies },
      }).execute as (input: unknown, options: unknown) => Promise<unknown>
    )({ url: 'http://93.184.216.34/' }, { toolCallId: 't1' });

  it('refuses retrieve_web_page when proxies enabled', async () => {
    const hasEnabledProxies = jest.fn().mockResolvedValue(true);
    await expect(run(hasEnabledProxies)).resolves.toEqual({
      error: PROXY_REFUSAL,
      url: 'http://93.184.216.34/',
    });
    expect(hasEnabledProxies).toHaveBeenCalledWith('w1');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('fetches when the workspace has no enabled proxy', async () => {
    await expect(
      run(jest.fn().mockResolvedValue(false)),
    ).resolves.toMatchObject({ statusCode: 200, body: 'hello' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
