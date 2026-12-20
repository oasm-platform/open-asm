import type { Page, Route } from '@playwright/test';
import { test, expect } from '../helpers/auth';
import { TEST_USERS } from '../fixtures/test-data';

/**
 * Manual vulnerability creation (issue #993) against stubbed vulnerability and
 * host APIs, so the specs do not depend on what the shared test database
 * holds. Session and workspace calls still hit the real API; the permission
 * call is stubbed only where a spec needs a member without
 * `vulnerability.write`.
 */

const now = new Date().toISOString();
const host = { id: 'aaaaaaaa-1111-4111-8111-111111111111', host: 'billing.example.com' };
const createdId = '44444444-4444-4444-8444-444444444444';
const rejectedId = '55555555-5555-4555-8555-555555555555';
const mcpId = '66666666-6666-4666-8666-666666666666';

const base = {
  severity: 'high',
  detectionStatus: 'new',
  timesDetected: 1,
  resurfacedCount: 0,
  firstDetectedDate: now,
  lastSeenDate: now,
  fixedAt: null,
  dueAt: null,
  asset: { id: host.id, value: host.host, targetId: 'target-1' },
  tool: null,
  host: host.host,
  ports: ['443'],
  tags: [],
  references: [],
  authors: [],
  cveId: [],
  cweId: [],
  bidId: [],
  ceaId: [],
  iava: [],
  extractedResults: [],
  description: 'Reflected input in the search page.',
  analyzeStatus: 'not_analyzed',
  analyzeResult: '',
  dismissal: null,
  openIssue: null,
  reviewedByUser: null,
  fixClaimedByUser: null,
  createdAt: now,
  updatedAt: now,
};

const details: Record<string, unknown> = {
  [createdId]: {
    ...base,
    id: createdId,
    name: 'SQL injection in search',
    reviewStatus: 'pending_review',
    discoveredBy: 'manual',
    sources: [
      {
        id: 'src-user',
        kind: 'user',
        channel: 'console',
        tool: null,
        createdBy: { id: 'u1', name: TEST_USERS.admin.name, image: null },
        createdAt: now,
      },
    ],
  },
  [rejectedId]: {
    ...base,
    id: rejectedId,
    name: 'SQL injection in search',
    reviewStatus: 'rejected',
    discoveredBy: 'manual',
    reviewNote: 'Not reproducible',
    sources: [],
  },
  [mcpId]: {
    ...base,
    id: mcpId,
    name: 'SSRF in webhook',
    reviewStatus: 'pending_review',
    discoveredBy: 'ai',
    sources: [
      {
        id: 'src-mcp',
        kind: 'external_agent',
        channel: 'mcp',
        tool: null,
        clientName: 'claude-code 2.1.0',
        apiKey: { id: 'key-1', name: 'CI scanner key' },
        externalRef: 'run-42',
        evidence: {
          requests: ['POST /webhook url=http://169.254.169.254/'],
          responses: ['200 ami-id'],
          baseline: 'url=https://example.com → 200',
        },
        createdBy: { id: 'u1', name: TEST_USERS.admin.name, image: null },
        createdAt: now,
      },
    ],
  },
};

interface Stub {
  /** Bodies of every POST /vulnerabilities. */
  creates: unknown[];
}

/** Stubs the vulnerability and host APIs; `createStatus` is what POST /vulnerabilities answers. */
async function stubApis(
  page: Page,
  createStatus: 'created' | 'previously_rejected' = 'created',
): Promise<Stub> {
  const stub: Stub = { creates: [] };
  await page.route('**/api/assets/host**', (route: Route) =>
    route.fulfill({
      json: {
        data: [{ ...host, targetId: 'target-1', isEnabled: true, assetCount: 1, createdAt: now }],
        total: 1,
        page: 1,
        limit: 20,
        hasNextPage: false,
        pageCount: 1,
      },
    }),
  );
  await page.route('**/api/vulnerabilities**', async (route: Route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const json = (body: unknown, status = 200) => route.fulfill({ json: body, status });

    if (req.method() === 'POST' && path.endsWith('/api/vulnerabilities')) {
      stub.creates.push(req.postDataJSON());
      return createStatus === 'created'
        ? json({ status: 'created', vulnerabilityId: createdId, reviewStatus: 'pending_review' }, 201)
        : json({ status: 'previously_rejected', vulnerabilityId: rejectedId, reviewStatus: 'rejected' }, 201);
    }
    if (path.endsWith('/statistics'))
      return json({ data: [], byDetectionStatus: {}, newLast7Days: 0, resurfacedLast30Days: 0, fixedLast30Days: 0, overdue: 0, pendingReview: 0, mttr: [] });
    if (path.endsWith('/settings'))
      return json({ slaDays: { critical: 7, high: 30, medium: 90, low: 120, info: null }, slaRestartOnResurface: true, autoCloseEnabled: true, autoCloseMissedScans: 1, riskAcceptMaxDays: 180 });
    if (path.endsWith('/timeline')) return json({ data: [] });
    if (path.endsWith('/review/duplicates')) return json({ data: [] });
    const id = path.split('/').pop() ?? '';
    if (details[id]) return json(details[id]);
    if (path.endsWith('/api/vulnerabilities'))
      return json({ data: [], total: 0, page: 1, limit: 10, hasNextPage: false, pageCount: 1 });
    return route.continue();
  });
  return stub;
}

test.describe('Create vulnerability', () => {
  test('the list header opens the form for a member with vulnerability.write', async ({ adminPage: page }) => {
    await stubApis(page);
    await page.goto('/vulnerabilities');
    await page.getByRole('link', { name: 'Add vulnerability' }).click();
    await expect(page).toHaveURL(/\/vulnerabilities\/create$/);
    await expect(page.getByRole('combobox', { name: 'Asset' })).toBeVisible();
  });

  test('an empty form is refused before any request', async ({ adminPage: page }) => {
    const stub = await stubApis(page);
    await page.goto('/vulnerabilities/create');
    await page.getByRole('button', { name: 'Add', exact: true }).click();

    await expect(page.getByText('Pick the asset the finding is on')).toBeVisible();
    await expect(page.getByText('Name must be 3 to 300 characters')).toBeVisible();
    expect(stub.creates).toHaveLength(0);
  });

  test('files a finding in the review queue and opens it there', async ({ adminPage: page }) => {
    const stub = await stubApis(page);
    await page.goto('/vulnerabilities/create');

    await page.getByRole('combobox', { name: 'Asset' }).click();
    await page.getByRole('option', { name: host.host }).click();
    await page.getByLabel('Name').fill('SQL injection in search');
    await page.getByRole('combobox', { name: 'Severity' }).click();
    await page.getByRole('option', { name: 'High' }).click();
    await page.getByLabel('Ports').fill('443, 8080/tcp');
    await page.getByLabel('CVE').fill('cve-2024-1234');
    // Evidence starts folded
    await expect(page.getByLabel('Request')).toBeHidden();
    await page.getByRole('button', { name: 'Evidence' }).click();
    await page.getByLabel('Request').fill("GET /search?q=' HTTP/1.1");
    await page.getByRole('button', { name: 'Add', exact: true }).click();

    await expect.poll(() => stub.creates).toHaveLength(1);
    expect(stub.creates[0]).toEqual({
      assetId: host.id,
      name: 'SQL injection in search',
      severity: 'high',
      ports: ['443', '8080/tcp'],
      cveId: ['cve-2024-1234'],
      evidence: { requests: ["GET /search?q=' HTTP/1.1"] },
    });

    await expect(page).toHaveURL(new RegExp(`/vulnerabilities/${createdId}$`));
    await expect(page.getByText('Added to the review queue')).toBeVisible();
    // Not a finding until a reviewer approves it: the review card, with who added it
    await expect(page.getByTestId('proposal-card')).toContainText('Pending review');
    await expect(page.getByTestId('proposal-added-by')).toHaveText(TEST_USERS.admin.name);
  });

  test('prefills the host passed in the URL', async ({ adminPage: page }) => {
    const stub = await stubApis(page);
    await page.goto(`/vulnerabilities/create?assetId=${host.id}&host=${host.host}`);

    await expect(page.getByRole('combobox', { name: 'Asset' })).toHaveText(host.host);
    await page.getByLabel('Name').fill('Open redirect on login');
    await page.getByRole('button', { name: 'Add', exact: true }).click();

    await expect.poll(() => stub.creates).toHaveLength(1);
    expect(stub.creates[0]).toMatchObject({ assetId: host.id, name: 'Open redirect on login', severity: 'medium' });
  });

  test('a match of a rejected finding links to it instead of adding one', async ({ adminPage: page }) => {
    await stubApis(page, 'previously_rejected');
    await page.goto(`/vulnerabilities/create?assetId=${host.id}&host=${host.host}`);
    await page.getByLabel('Name').fill('SQL injection in search');
    await page.getByRole('button', { name: 'Add', exact: true }).click();

    await expect(page.getByText('A matching finding was rejected before; nothing was added')).toBeVisible();
    await expect(page).toHaveURL(/\/vulnerabilities\/create/);
    await page.getByRole('button', { name: 'View finding' }).click();
    await expect(page).toHaveURL(new RegExp(`/vulnerabilities/${rejectedId}$`));
    await expect(page.getByTestId('rejected-banner')).toContainText('Not reproducible');
  });

  test('a member without vulnerability.write gets no button and no form', async ({ adminPage: page }) => {
    await stubApis(page);
    await page.route('**/api/workspaces/current-permission', (route) =>
      route.fulfill({ json: { currentPermission: ['vulnerability.read'] } }),
    );
    await page.goto('/vulnerabilities');
    await expect(page.getByRole('tablist', { name: 'Vulnerability status' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Add vulnerability' })).toHaveCount(0);

    await page.goto('/vulnerabilities/create');
    await expect(page.getByRole('button', { name: 'Add', exact: true })).toHaveCount(0);
  });

  test('an MCP finding shows its client and API key in the review queue', async ({ adminPage: page }) => {
    await stubApis(page);
    await page.goto(`/vulnerabilities/${mcpId}`);

    await expect(page.getByTestId('proposal-card')).toContainText('Pending review');
    await expect(page.getByTestId('proposal-client')).toHaveText('MCP · claude-code 2.1.0');
    await expect(page.getByTestId('proposal-api-key')).toHaveText('CI scanner key');
    await expect(page.getByTestId('evidence-card')).toContainText('169.254.169.254');
  });
});
