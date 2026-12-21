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

describe('ConnectorRegistryService formerSlugs', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oasm-former-'));
    fs.mkdirSync(path.join(dir, 'resources', 'connectors'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'resources', 'connectors', 'manifest.json'),
      JSON.stringify({
        generatedAt: 'now',
        connectors: [
          {
            slug: 'obscura',
            name: 'Obscura browser',
            image: 'ghcr.io/oasm-platform/connector-obscura:0.2.9',
            preinstalled: true,
            formerSlugs: ['screenshot', 42, '', 'obscura'],
            resourceDefaults: { cpu: '500m', memory: '1Gi', timeoutSeconds: 600 },
          },
          { slug: 'httpx', image: 'ghcr.io/oasm-platform/connector-httpx:1.7.1' },
        ],
      }),
    );
    jest.spyOn(process, 'cwd').mockReturnValue(dir);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const load = async () => {
    const registry = new ConnectorRegistryService();
    await registry.onModuleInit();
    return registry;
  };

  it('resolves a former slug to the connector that replaced it', async () => {
    const registry = await load();

    expect(registry.getConnector('screenshot')?.slug).toBe('obscura');
    expect(registry.getConnector('obscura')?.slug).toBe('obscura');
    expect(registry.getResourceDefaults('screenshot').memory).toBe('1Gi');
    expect(registry.getConnectorSchema('screenshot')).toBeNull();
  });

  it('lists a connector once, never again under a former slug', async () => {
    const registry = await load();

    expect(registry.getAllConnectors().map((c) => c.slug)).toEqual(['obscura', 'httpx']);
    expect(registry.getPreinstalledImages()).toEqual([
      'ghcr.io/oasm-platform/connector-obscura:0.2.9',
    ]);
  });

  it('exposes the former slugs and ignores malformed or self-referencing ones', async () => {
    const registry = await load();

    expect(registry.getFormerSlugs()).toEqual(['screenshot']);
    expect(registry.isFormerSlug('screenshot')).toBe(true);
    expect(registry.isFormerSlug('obscura')).toBe(false);
    expect(registry.isFormerSlug('httpx')).toBe(false);
  });

  it('never lets a former slug shadow a real connector', async () => {
    fs.writeFileSync(
      path.join(dir, 'resources', 'connectors', 'manifest.json'),
      JSON.stringify({
        generatedAt: 'now',
        connectors: [
          { slug: 'obscura', image: 'a', formerSlugs: ['httpx'] },
          { slug: 'httpx', image: 'b' },
        ],
      }),
    );
    const registry = await load();

    expect(registry.getConnector('httpx')?.image).toBe('b');
    expect(registry.isFormerSlug('httpx')).toBe(false);
  });
});

describe('ConnectorRegistryService.getAgentBrowser', () => {
  const navigate = {
    name: 'browser_navigate',
    description: 'Navigate to a URL',
    inputSchema: { type: 'object', properties: { url: { type: 'string' } } },
  };
  const snapshot = {
    name: 'browser_snapshot',
    description: 'Accessibility snapshot',
    inputSchema: { type: 'object' },
  };
  const agentBrowser = {
    protocol: 'mcp',
    readOnly: ['browser_snapshot'],
    tools: [navigate, snapshot],
  };
  let dir: string;
  const originalRegistry = process.env.CONNECTOR_IMAGE_REGISTRY;

  beforeEach(() => {
    delete process.env.CONNECTOR_IMAGE_REGISTRY;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
    if (originalRegistry === undefined) delete process.env.CONNECTOR_IMAGE_REGISTRY;
    else process.env.CONNECTOR_IMAGE_REGISTRY = originalRegistry;
  });

  const load = async (connectors: Record<string, unknown>[]) => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oasm-registry-'));
    fs.mkdirSync(path.join(dir, 'resources', 'connectors'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'resources', 'connectors', 'manifest.json'),
      JSON.stringify({ generatedAt: 'now', connectors }),
    );
    jest.spyOn(process, 'cwd').mockReturnValue(dir);
    const registry = new ConnectorRegistryService();
    await registry.onModuleInit();
    return registry;
  };

  it('returns the image, tools and read-only set of the entry that has agentBrowser', async () => {
    const registry = await load([
      { slug: 'httpx', image: 'ghcr.io/oasm-platform/connector-httpx:1.7.1' },
      { slug: 'screenshot', image: 'ghcr.io/oasm-platform/connector-obscura:0.2.9', agentBrowser },
    ]);

    const browser = registry.getAgentBrowser();
    expect(browser?.image).toBe('ghcr.io/oasm-platform/connector-obscura:0.2.9');
    expect(browser?.tools).toEqual([navigate, snapshot]);
    expect(browser?.readOnly).toEqual(new Set(['browser_snapshot']));
  });

  it('does not depend on the slug', async () => {
    const registry = await load([
      { slug: 'screenshot', image: 'ghcr.io/oasm-platform/connector-shot:1' },
      { slug: 'obscura', image: 'ghcr.io/oasm-platform/connector-obscura:0.2.9', agentBrowser },
    ]);

    expect(registry.getAgentBrowser()?.image).toBe('ghcr.io/oasm-platform/connector-obscura:0.2.9');
  });

  it('returns the image rewritten by CONNECTOR_IMAGE_REGISTRY', async () => {
    process.env.CONNECTOR_IMAGE_REGISTRY = 'mirror.example.com/oasm';
    const registry = await load([
      { slug: 'screenshot', image: 'ghcr.io/oasm-platform/connector-obscura:0.2.9', agentBrowser },
    ]);

    expect(registry.getAgentBrowser()?.image).toBe('mirror.example.com/oasm/connector-obscura:0.2.9');
  });

  it('is null when no entry has agentBrowser', async () => {
    const registry = await load([
      { slug: 'screenshot', image: 'ghcr.io/oasm-platform/connector-obscura:0.2.9' },
    ]);

    expect(registry.getAgentBrowser()).toBeNull();
  });

  it('is null when the manifest is missing', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oasm-registry-'));
    jest.spyOn(process, 'cwd').mockReturnValue(dir);
    const registry = new ConnectorRegistryService();
    await registry.onModuleInit();

    expect(registry.getAgentBrowser()).toBeNull();
  });

  it.each([
    ['not an object', 'mcp'],
    ['another protocol', { ...agentBrowser, protocol: 'cdp' }],
    ['tools not an array', { ...agentBrowser, tools: {} }],
    ['no valid tool', { ...agentBrowser, tools: [{ name: 'x' }] }],
  ])('ignores an agentBrowser with %s', async (_label, value) => {
    const registry = await load([
      { slug: 'screenshot', image: 'ghcr.io/oasm-platform/connector-obscura:0.2.9', agentBrowser: value },
    ]);

    expect(registry.getAgentBrowser()).toBeNull();
  });

  it('is null when the agentBrowser entry has no image', async () => {
    const registry = await load([{ slug: 'screenshot', image: '', agentBrowser }]);

    expect(registry.getAgentBrowser()).toBeNull();
  });

  it('drops malformed tools and read-only names that are not exposed tools', async () => {
    const registry = await load([
      {
        slug: 'screenshot',
        image: 'ghcr.io/oasm-platform/connector-obscura:0.2.9',
        agentBrowser: {
          ...agentBrowser,
          readOnly: ['browser_snapshot', 'browser_unknown', 42],
          tools: [
            navigate,
            snapshot,
            { name: 'no_schema', description: 'd' },
            { name: 'array_schema', description: 'd', inputSchema: [] },
            { name: 7, description: 'd', inputSchema: {} },
            null,
          ],
        },
      },
    ]);

    const browser = registry.getAgentBrowser();
    expect(browser?.tools.map((t) => t.name)).toEqual(['browser_navigate', 'browser_snapshot']);
    expect(browser?.readOnly).toEqual(new Set(['browser_snapshot']));
  });

  it('keeps only name, description and inputSchema of each tool', async () => {
    const registry = await load([
      {
        slug: 'screenshot',
        image: 'ghcr.io/oasm-platform/connector-obscura:0.2.9',
        agentBrowser: { ...agentBrowser, tools: [{ ...navigate, annotations: { title: 'x' } }] },
      },
    ]);

    expect(registry.getAgentBrowser()?.tools).toEqual([navigate]);
  });

  it('uses the first entry when several declare agentBrowser', async () => {
    const registry = await load([
      { slug: 'a', image: 'ghcr.io/oasm-platform/connector-a:1', agentBrowser },
      { slug: 'b', image: 'ghcr.io/oasm-platform/connector-b:1', agentBrowser },
    ]);

    expect(registry.getAgentBrowser()?.image).toBe('ghcr.io/oasm-platform/connector-a:1');
  });

  it('loads the synced manifest agent browser', async () => {
    const manifest = JSON.parse(
      fs.readFileSync(
        path.join(__dirname, '..', '..', '..', 'resources', 'connectors', 'manifest.json'),
        'utf-8',
      ),
    ) as { connectors: Record<string, unknown>[] };
    const registry = await load(manifest.connectors);

    const browser = registry.getAgentBrowser();
    expect(browser).not.toBeNull();
    const names = new Set(browser!.tools.map((t) => t.name));
    expect(names.has('browser_navigate')).toBe(true);
    for (const name of browser!.readOnly) expect(names.has(name)).toBe(true);
    expect(browser!.readOnly.has('browser_evaluate')).toBe(false);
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
