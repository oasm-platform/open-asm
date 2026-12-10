import { agentFunctionWith } from '../agents.tools.testing';
import { WebFetchTools } from './web-fetch.tool';

// The upstream proxy refusal is AgentTool's (networkEgress), see
// agents.tools.spec.ts.
describe('WebFetchTools retrieve_web_page', () => {
  it('returns the status and body of a public URL', async () => {
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response('hello', { status: 200 }));
    const run = agentFunctionWith(WebFetchTools, 'retrieve_web_page', {})
      .execute as (input: unknown, options: unknown) => Promise<unknown>;
    await expect(
      run({ url: 'http://93.184.216.34/' }, { toolCallId: 't1' }),
    ).resolves.toMatchObject({ statusCode: 200, body: 'hello' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    fetchSpy.mockRestore();
  });
});
