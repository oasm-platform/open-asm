import {
  ConnectorRegistryService,
  type ConnectorManifestEntry,
} from './connector-registry.service';

describe('ConnectorRegistryService.requiresConfig', () => {
  const registryWith = (configSchema?: Record<string, unknown>) => {
    const registry = new ConnectorRegistryService();
    (
      registry as unknown as {
        connectorsBySlug: Map<string, ConnectorManifestEntry>;
      }
    ).connectorsBySlug.set('c', { slug: 'c', configSchema } as ConnectorManifestEntry);
    return registry;
  };

  it('is false for an unknown connector', () => {
    expect(new ConnectorRegistryService().requiresConfig('nope')).toBe(false);
  });

  it('is false without a configSchema', () => {
    expect(registryWith().requiresConfig('c')).toBe(false);
  });

  it('is false when every field is optional', () => {
    expect(
      registryWith({ type: 'object', properties: { topPorts: {} } }).requiresConfig('c'),
    ).toBe(false);
    expect(registryWith({ type: 'object', required: [] }).requiresConfig('c')).toBe(false);
  });

  it('is true when the schema lists required fields', () => {
    expect(registryWith({ type: 'object', required: ['apiKey'] }).requiresConfig('c')).toBe(true);
  });
});
