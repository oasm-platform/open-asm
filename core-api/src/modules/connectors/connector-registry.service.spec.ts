import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  ConnectorRegistryService,
  type ConnectorManifestEntry,
} from './connector-registry.service';

describe('ConnectorRegistryService image registry', () => {
  const digest = 'sha256:' + 'b'.repeat(64);
  const entries = [
    { slug: 'httpx', image: 'ghcr.io/oasm-platform/connector-httpx:1.7.1', preinstalled: true },
    {
      slug: 'screenshot',
      image: `ghcr.io/oasm-platform/connector-obscura:0.2.9@${digest}`,
      preinstalled: true,
    },
    // Same image as httpx: listed once.
    { slug: 'httpx-alias', image: 'ghcr.io/oasm-platform/connector-httpx:1.7.1', preinstalled: true },
    { slug: 'nmap', image: 'ghcr.io/oasm-platform/connector-nmap:7.99' },
    { slug: 'thirdparty', image: 'docker.io/acme/scanner:1.0', preinstalled: true },
    { slug: 'imageless', image: '', preinstalled: true },
  ];
  let dir: string;
  const originalRegistry = process.env.CONNECTOR_IMAGE_REGISTRY;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oasm-registry-'));
    fs.mkdirSync(path.join(dir, 'resources', 'connectors'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'resources', 'connectors', 'manifest.json'),
      JSON.stringify({ generatedAt: 'now', connectors: entries }),
    );
    jest.spyOn(process, 'cwd').mockReturnValue(dir);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
    if (originalRegistry === undefined) delete process.env.CONNECTOR_IMAGE_REGISTRY;
    else process.env.CONNECTOR_IMAGE_REGISTRY = originalRegistry;
  });

  const load = async () => {
    const registry = new ConnectorRegistryService();
    await registry.onModuleInit();
    return registry;
  };

  it('keeps the manifest images without CONNECTOR_IMAGE_REGISTRY', async () => {
    delete process.env.CONNECTOR_IMAGE_REGISTRY;
    const registry = await load();

    expect(registry.getConnector('httpx')?.image).toBe('ghcr.io/oasm-platform/connector-httpx:1.7.1');
    expect(registry.getPreinstalledImages()).toEqual([
      'ghcr.io/oasm-platform/connector-httpx:1.7.1',
      `ghcr.io/oasm-platform/connector-obscura:0.2.9@${digest}`,
      'docker.io/acme/scanner:1.0',
    ]);
  });

  it('rewrites every oasm-platform image once, at load', async () => {
    process.env.CONNECTOR_IMAGE_REGISTRY = 'mirror.example.com/oasm/';
    const registry = await load();

    expect(registry.getConnector('httpx')?.image).toBe('mirror.example.com/oasm/connector-httpx:1.7.1');
    expect(registry.getConnector('screenshot')?.image).toBe(
      `mirror.example.com/oasm/connector-obscura:0.2.9@${digest}`,
    );
    expect(registry.getConnector('nmap')?.image).toBe('mirror.example.com/oasm/connector-nmap:7.99');
    expect(registry.getConnector('thirdparty')?.image).toBe('docker.io/acme/scanner:1.0');
    expect(registry.getAllConnectors().map((c) => c.image)).not.toContainEqual(
      expect.stringContaining('ghcr.io/oasm-platform/'),
    );
    expect(registry.getPreinstalledImages()).toEqual([
      'mirror.example.com/oasm/connector-httpx:1.7.1',
      `mirror.example.com/oasm/connector-obscura:0.2.9@${digest}`,
      'docker.io/acme/scanner:1.0',
    ]);
  });

  it('refuses to boot on an invalid CONNECTOR_IMAGE_REGISTRY', async () => {
    process.env.CONNECTOR_IMAGE_REGISTRY = 'https://mirror.example.com';
    await expect(load()).rejects.toThrow('CONNECTOR_IMAGE_REGISTRY');
  });
});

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
