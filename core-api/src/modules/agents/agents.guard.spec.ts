import { AgentsGuardService } from './agents.guard';
import { AgentToolRuleAction as A } from './enums/agent.enums';
import type { AgentToolRule } from './entities/agent-tool-rule.entity';

describe('AgentsGuardService.evaluate', () => {
  let rules: Partial<AgentToolRule>[];
  let projectId: string | null;
  let projectRules: Array<{ mode: string; type: string; value: string; resolved: string | null }>;
  let workspaceTargets: string[];

  const service = () => {
    const dataSource = {
      query: jest.fn((sql: string, params: unknown[]) => {
        if (sql.includes('FROM agent_conversations')) return Promise.resolve([{ projectId }]);
        if (sql.includes('FROM project_scope_rules')) return Promise.resolve(projectRules);
        if (sql.includes('FROM targets WHERE')) {
          return Promise.resolve(workspaceTargets.map((value) => ({ value })));
        }
        // known assets: only 203.0.113.9 is one
        const values = params[1] as string[];
        return Promise.resolve(values.filter((v) => v === '203.0.113.9').map((value) => ({ value })));
      }),
    };
    const repo = { find: jest.fn(() => Promise.resolve(rules)) };
    return new AgentsGuardService(repo as never, dataSource as never, {} as never);
  };
  const call = (tool: string, input: unknown, builtin = false) =>
    service().evaluate({ tool, input, workspaceId: 'w1', conversationId: 'c1', builtin });
  const rule = (over: Partial<AgentToolRule>): Partial<AgentToolRule> => ({
    id: `r${rules.length}`,
    toolName: 'execute_remote_command',
    pattern: null,
      priority: 0,
    ...over,
  });

  beforeEach(() => {
    rules = [];
    projectId = null;
    projectRules = [];
    workspaceTargets = ['acme.io', '10.0.0.0/24'];
  });

  it('refuses a built-in deny before anything else, even with an allow rule', async () => {
    rules = [rule({ action: A.ALLOW, priority: 100 })];
    const verdict = await call('execute_remote_command', { command: 'rm -rf /' }, true);
    expect(verdict).toMatchObject({
      action: 'deny',
      policy: { source: 'builtin', ruleId: 'builtin:recursive-delete-root' },
    });
    expect(verdict.action === 'deny' && verdict.message).toMatch(/platform policy.*not a firewall/);
  });

  it('applies workspace rules: deny, ask, allow', async () => {
    rules = [
      rule({ id: 'deny', pattern: '*masscan*', action: A.DENY }),
      rule({ id: 'ask', toolName: 'save_*', action: A.ASK }),
      rule({ id: 'allow', pattern: 'whoami', action: A.ALLOW }),
    ];
    await expect(call('execute_remote_command', { command: 'masscan 10.0.0.1' })).resolves.toMatchObject({
      action: 'deny',
      policy: { source: 'rule', ruleId: 'deny' },
    });
    await expect(call('save_file', { name: 'a' })).resolves.toMatchObject({ action: 'ask' });
    await expect(call('execute_remote_command', { command: 'whoami' })).resolves.toMatchObject({ action: 'allow' });
    await expect(call('enumerate_assets', {})).resolves.toEqual({ action: 'default' });
  });

  it('refuses structured targets outside the workspace targets', async () => {
    await expect(call('run_tool_connector', { tool: 'nmap', target: 'api.acme.io:443' })).resolves.toEqual({
      action: 'default',
    });
    await expect(call('run_tool_connector', { tool: 'nmap', target: '203.0.113.9' })).resolves.toEqual({
      action: 'default',
    });
    await expect(call('dispatch_subagent', { name: 'recon', task: 't', targets: ['acme.io', 'evil.com'] })).resolves.toMatchObject({
      action: 'deny',
      policy: { source: 'scope', reason: 'evil.com is outside the workspace targets' },
    });
  });

  it('uses the project scope, where excludes win', async () => {
    projectId = 'p1';
    projectRules = [
      { mode: 'include', type: 'hostname', value: '*.shop.io', resolved: null },
      { mode: 'exclude', type: 'hostname', value: 'admin.shop.io', resolved: null },
    ];
    await expect(call('run_tool_connector', { target: 'https://www.shop.io' })).resolves.toEqual({ action: 'default' });
    await expect(call('run_tool_connector', { target: 'acme.io' })).resolves.toMatchObject({ action: 'deny' });
    await expect(call('run_tool_connector', { target: 'admin.shop.io' })).resolves.toMatchObject({
      action: 'deny',
      policy: { reason: "admin.shop.io is excluded from the project's scope" },
    });
  });

  it('asks for shell hosts outside scope, unless an allow rule covers the command', async () => {
    const curl = { command: 'curl -s https://evil.com/x' };
    await expect(call('execute_remote_command', curl, true)).resolves.toMatchObject({
      action: 'ask',
      policy: { source: 'scope' },
    });
    rules = [rule({ pattern: 'curl -s https://evil.com/*', action: A.ALLOW })];
    await expect(call('execute_remote_command', curl, true)).resolves.toMatchObject({
      action: 'allow',
      policy: { source: 'rule' },
    });
    await expect(call('execute_remote_command', { command: 'nmap 10.0.0.5' }, true)).resolves.toEqual({
      action: 'default',
    });
  });

  it('checks the URL a browser tool loads like the hosts of a command', async () => {
    await expect(call('browser_navigate', { url: 'https://app.acme.io/login' })).resolves.toEqual({
      action: 'default',
    });
    await expect(call('browser_navigate', { url: 'https://evil.com/' })).resolves.toMatchObject({
      action: 'ask',
      policy: { source: 'scope', reason: 'evil.com may be outside the workspace targets' },
    });
    await expect(call('browser_tab_new', { url: 'http://evil.com' })).resolves.toMatchObject({ action: 'ask' });
    // A new blank tab and the other tools name no host
    await expect(call('browser_tab_new', {})).resolves.toEqual({ action: 'default' });
    await expect(call('browser_click', { ref: 'https://evil.com' })).resolves.toEqual({ action: 'default' });
  });

  it('refuses a browser URL excluded from the project scope', async () => {
    projectId = 'p1';
    projectRules = [
      { mode: 'include', type: 'hostname', value: '*.shop.io', resolved: null },
      { mode: 'exclude', type: 'hostname', value: 'admin.shop.io', resolved: null },
    ];
    await expect(call('browser_navigate', { url: 'https://admin.shop.io/' })).resolves.toMatchObject({
      action: 'deny',
      policy: { reason: "admin.shop.io is excluded from the project's scope" },
    });
  });

  describe('browser URL parsed like the browser (WHATWG URL)', () => {
    const navigate = (url: string) => call('browser_navigate', { url });
    const asks = { action: 'ask', policy: { decision: 'ask', source: 'scope' } };

    it('still lets an ordinary in-scope URL through without approval', async () => {
      await expect(navigate('https://app.acme.io:8443/a?b=c#d')).resolves.toEqual({ action: 'default' });
      await expect(navigate('http://10.0.0.7/')).resolves.toEqual({ action: 'default' });
    });

    it.each([
      ['https:evil.com', 'evil.com'],
      ['https://%65vil.com', 'evil.com'],
      ['https://ev\til.com', 'evil.com'],
      ['https://evil.com\\@app.acme.io/', 'evil.com'],
      ['HTTPS://EVIL.com./x', 'evil.com'],
    ])('reads %j as the host the browser loads', async (url, host) => {
      await expect(navigate(url)).resolves.toMatchObject({
        ...asks,
        policy: { reason: `${host} may be outside the workspace targets` },
      });
    });

    it('compares an IDN host in its punycode (ASCII) form', async () => {
      await expect(navigate('https://évil.com/')).resolves.toMatchObject({
        ...asks,
        policy: { reason: 'xn--vil-9la.com may be outside the workspace targets' },
      });
      workspaceTargets = ['xn--vil-9la.com'];
      await expect(navigate('https://évil.com/')).resolves.toEqual({ action: 'default' });
      await expect(navigate('https://xn--vil-9la.com/')).resolves.toEqual({ action: 'default' });
    });

    it.each([
      'javascript:fetch("https://evil.com")',
      'file:///etc/passwd',
      'data:text/html,<script>1</script>',
      'about:blank',
      'not a url',
      '',
      'https://',
    ])('treats %j (no http(s) host) as out of scope, not as no target', async (url) => {
      await expect(navigate(url)).resolves.toMatchObject(asks);
      await expect(call('browser_tab_new', { url })).resolves.toMatchObject(asks);
    });

    it('treats a URL that is not a string as out of scope', async () => {
      await expect(call('browser_navigate', { url: 42 })).resolves.toMatchObject(asks);
    });

    it('still refuses an excluded host however the URL spells it', async () => {
      projectId = 'p1';
      projectRules = [
        { mode: 'include', type: 'hostname', value: '*.shop.io', resolved: null },
        { mode: 'exclude', type: 'hostname', value: 'admin.shop.io', resolved: null },
        { mode: 'exclude', type: 'hostname', value: 'xn--vil-9la.shop.io', resolved: null },
      ];
      for (const url of [
        'https://%61dmin.shop.io/',
        'https:admin.shop.io',
        'https://ADMIN.shop.io./',
        'https://admin.shop.io\\@www.shop.io/',
      ]) {
        await expect(navigate(url)).resolves.toMatchObject({ action: 'deny', policy: { source: 'scope' } });
      }
      await expect(navigate('https://évil.shop.io/')).resolves.toMatchObject({ action: 'deny' });
      await expect(navigate('https://www.shop.io/')).resolves.toEqual({ action: 'default' });
    });
  });
});
