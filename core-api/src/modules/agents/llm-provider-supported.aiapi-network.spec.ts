import { LLMProvider } from './enums/agent.enums';
import { getLLMProviderConfig } from './llm-provider-supported';

const provider = getLLMProviderConfig(LLMProvider.AIAPI_NETWORK)!;

const respond = (status: number, body: unknown = {}) =>
  jest.spyOn(global, 'fetch').mockResolvedValue(
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    }),
  );

afterEach(() => jest.restoreAllMocks());

describe('AI API (aiapi.network) provider', () => {
  it('lists only text models that can call tools', async () => {
    const fetchMock = respond(200, {
      data: [
        {
          id: 'glm-5.3-flash',
          name: 'GLM-5.3 Flash',
          type: 'text',
          features: ['tools'],
        },
        { id: 'deepseek-v4.1-flash', type: 'text', features: ['tools'] },
        { id: 'a-text-only-model', type: 'text', features: ['reasoning'] },
        { id: 'an-image-model', type: 'image' },
        { id: 'no-metadata' },
      ],
    });

    const models = await provider.fetchModels('test-key');

    expect(models).toEqual([
      { id: 'deepseek-v4.1-flash', name: 'deepseek-v4.1-flash' },
      { id: 'glm-5.3-flash', name: 'GLM-5.3 Flash' },
    ]);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.aiapi.network/v1/models',
      expect.objectContaining({
        headers: { Authorization: 'Bearer test-key' },
      }),
    );
  });

  it('returns no models for a rejected key, so the key is not saved', async () => {
    respond(401);
    await expect(provider.fetchModels('bad-key')).resolves.toEqual([]);
  });
});
