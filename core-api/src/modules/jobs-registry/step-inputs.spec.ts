import { DataKind, TargetType } from '@/common/enums/enum';
import { parseManifestCategories } from '../tools/tool-categories';
import { resolveStepInputs } from '../tools/tool-io';
import { resolveToolTargetTypes } from '../tools/tool-target-types';
import {
  kindsToLoad,
  planStepInputs,
  webUrl,
  type ScopeAsset,
  type ScopeData,
} from './step-inputs';

const apex: ScopeAsset = {
  id: 'a-apex',
  value: 'example.com',
  isPrimary: true,
  targetType: TargetType.DOMAIN,
};
const app: ScopeAsset = {
  id: 'a-app',
  value: 'app.example.com',
  isPrimary: false,
  targetType: TargetType.DOMAIN,
};
const repo: ScopeAsset = {
  id: 'a-repo',
  value: 'github.com/acme/web',
  isPrimary: false,
  targetType: TargetType.GIT_ORG,
};

/** app.example.com: SSH on 22, a web app on 8443 and plain HTTP on 80. */
const scope: ScopeData = {
  assets: [apex, app, repo],
  services: new Map([
    [
      'a-app',
      [
        { id: 's-22', assetId: 'a-app', value: 'app.example.com:22', port: 22 },
        { id: 's-8443', assetId: 'a-app', value: 'app.example.com:8443', port: 8443 },
        { id: 's-80', assetId: 'a-app', value: 'app.example.com:80', port: 80 },
      ],
    ],
  ]),
  web: new Map([
    [
      'a-app',
      [
        { id: 's-8443', assetId: 'a-app', value: 'app.example.com:8443', port: 8443, scheme: 'https' },
        { id: 's-80', assetId: 'a-app', value: 'app.example.com:80', port: 80, scheme: 'http' },
      ],
    ],
  ]),
  urls: new Map([
    ['a-app', [{ url: 'https://app.example.com:8443/login', assetId: 'a-app', serviceId: 's-8443' }]],
  ]),
};

const targets = (kinds: DataKind[]) =>
  planStepInputs(kinds, scope).map((p) => p.connectorInputs?.target ?? `repo:${p.assetId}`);

describe('planStepInputs', () => {
  it('target: only the asset a target was created with', () => {
    expect(targets([DataKind.TARGET])).toEqual(['example.com']);
  });

  it('host: every host, never a repository', () => {
    expect(targets([DataKind.HOST])).toEqual(['example.com', 'app.example.com']);
  });

  it('service: every open port, whatever it speaks', () => {
    const planned = planStepInputs([DataKind.SERVICE], scope);
    expect(planned.map((p) => p.serviceId)).toEqual(['s-22', 's-8443', 's-80']);
    expect(planned[0].connectorInputs).toEqual({ target: 'app.example.com:22' });
    expect(planned[0].commandValues).toEqual({ value: 'app.example.com:22', port: '22' });
  });

  it('web: one job per web service, its URL in target with the port kept', () => {
    const planned = planStepInputs([DataKind.WEB], scope);
    expect(planned.map((p) => [p.serviceId, p.connectorInputs])).toEqual([
      ['s-8443', { target: 'https://app.example.com:8443' }],
      ['s-80', { target: 'http://app.example.com' }],
    ]);
  });

  it('url: one job per discovered URL, on the service it was found on', () => {
    const planned = planStepInputs([DataKind.URL], scope);
    expect(planned).toEqual([
      expect.objectContaining({
        assetId: 'a-app',
        serviceId: 's-8443',
        connectorInputs: { target: 'https://app.example.com:8443/login' },
      }),
    ]);
  });

  it('repository: the repositories, with inputs left to the claim (credentials)', () => {
    expect(planStepInputs([DataKind.REPOSITORY], scope)).toEqual([
      expect.objectContaining({ assetId: 'a-repo', connectorInputs: null }),
    ]);
  });

  it('takes, per asset, the first kind that has something', () => {
    // app has web services: its URLs. The apex was never probed: the host.
    expect(targets([DataKind.WEB, DataKind.HOST])).toEqual([
      'example.com',
      'https://app.example.com:8443',
      'http://app.example.com',
    ]);
  });

  it('plans nothing when no asset has the kind (the step is skipped)', () => {
    expect(planStepInputs([DataKind.WEB], { assets: [apex] })).toEqual([]);
  });

  it('never takes vulnerabilities as input', () => {
    expect(planStepInputs([DataKind.VULNERABILITY], scope)).toEqual([]);
  });
});

describe('screenshot connector step', () => {
  // As the manifest declares it (oasm-connectors `screenshot/obscura`).
  const { categories } = parseManifestCategories([
    { name: 'screenshot', targetTypes: ['domain', 'ip', 'cidr'], inputs: ['web'], produces: [] },
  ]);
  const inputs = resolveStepInputs('screenshot', categories[0]);

  // The Obscura connector validates `target` as one absolute http(s) URL.
  it('gets each web service URL as its connector input', () => {
    expect(planStepInputs(inputs, scope).map((p) => p.connectorInputs)).toEqual([
      { target: 'https://app.example.com:8443' },
      { target: 'http://app.example.com' },
    ]);
  });

  // A CIDR target's own asset is the range, never a URL: the jobs come from
  // the web services of the hosts found under it.
  it('on a CIDR target, plans one job per web service of its hosts, none for the range', () => {
    // What jobs-registry hands the scope loader's `target.type IN (...)`.
    expect(resolveToolTargetTypes(categories[0])).toContain(TargetType.CIDR);
    const range: ScopeAsset = {
      id: 'a-range',
      value: '10.0.0.0/30',
      isPrimary: true,
      targetType: TargetType.CIDR,
    };
    const host = (n: number): ScopeAsset => ({
      id: `a-10.0.0.${n}`,
      value: `10.0.0.${n}`,
      isPrimary: false,
      targetType: TargetType.CIDR,
    });
    const web = (n: number, port: number, scheme: 'http' | 'https') => ({
      id: `s-${n}-${port}`,
      assetId: `a-10.0.0.${n}`,
      value: `10.0.0.${n}:${port}`,
      port,
      scheme,
    });
    const cidrScope: ScopeData = {
      assets: [range, host(1), host(2)],
      web: new Map([
        ['a-10.0.0.1', [web(1, 443, 'https'), web(1, 8080, 'http')]],
        ['a-10.0.0.2', []],
      ]),
    };

    const planned = planStepInputs(inputs, cidrScope);

    expect(planned.map((p) => [p.assetId, p.serviceId, p.connectorInputs])).toEqual([
      ['a-10.0.0.1', 's-1-443', { target: 'https://10.0.0.1' }],
      ['a-10.0.0.1', 's-1-8080', { target: 'http://10.0.0.1:8080' }],
    ]);
  });
});

describe('webUrl', () => {
  it('drops the default port of the scheme', () => {
    expect(webUrl('h', 'https', 443)).toBe('https://h');
    expect(webUrl('h', 'http', 80)).toBe('http://h');
    expect(webUrl('h', 'http', 443)).toBe('http://h:443');
  });

  // An IPv6 literal needs brackets in a URL, with or without a port.
  it('brackets an IPv6 host', () => {
    expect(webUrl('2001:db8::1', 'https', 443)).toBe('https://[2001:db8::1]');
    expect(webUrl('2001:db8::1', 'https', 8443)).toBe('https://[2001:db8::1]:8443');
    expect(webUrl('[2001:db8::1]', 'http', 8080)).toBe('http://[2001:db8::1]:8080');
  });

  // Connector subdomain results are stored unvalidated: a value with a port
  // is not an IPv6 literal and must not be bracketed.
  it('brackets only IPv6 literals', () => {
    expect(webUrl('a.example.com:8443', 'https', 443)).toBe('https://a.example.com:8443');
    expect(webUrl('10.0.0.1', 'http', 8080)).toBe('http://10.0.0.1:8080');
    expect(webUrl('::ffff:10.0.0.1', 'https', 443)).toBe('https://[::ffff:10.0.0.1]');
    expect(webUrl('1.2.3.4:8080', 'https', 443)).toBe('https://1.2.3.4:8080');
    expect(webUrl('cafe.de:8443', 'https', 443)).toBe('https://cafe.de:8443');
  });
});

describe('kindsToLoad', () => {
  it('loads services, web services and URLs only when asked for', () => {
    expect(kindsToLoad([DataKind.HOST])).toEqual({ services: false, web: false, urls: false });
    expect(kindsToLoad([DataKind.WEB, DataKind.URL])).toEqual({
      services: false,
      web: true,
      urls: true,
    });
  });
});
