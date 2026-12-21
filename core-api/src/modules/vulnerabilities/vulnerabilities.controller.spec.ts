import { ApiKeyAccess } from '@/common/decorators/api-key-access.decorator';
import { WorkspacePermissions } from '@/common/decorators/workspace-permissions.decorator';
import { Reflector } from '@nestjs/core';
import { VulnerabilitiesController } from './vulnerabilities.controller';

describe('VulnerabilitiesController workspace permission guards', () => {
  const reflector = new Reflector();

  const cases: Array<[string, string, string[]]> = [
    ['createVulnerability', 'POST /', ['vulnerability.write']],
    ['scan', 'POST /scan', ['vulnerability.write']],
    ['getVulnerabilities', 'GET /', ['vulnerability.read']],
    ['getVulnerabilitiesStatistics', 'GET /statistics', ['vulnerability.read']],
    ['getVulnerabilityById', 'GET /:id', ['vulnerability.read']],
    ['analyzeVulnerability', 'POST /:id/analyze', ['vulnerability.write']],
    ['deleteVulnerabilityAnalysis', 'DELETE /:id/analyze', ['vulnerability.write']],
    ['bulkDismissVulnerabilities', 'POST /dismiss', ['vulnerability.write']],
    ['bulkReopenVulnerabilities', 'POST /reopen', ['vulnerability.write']],
    ['getSettings', 'GET /settings', ['vulnerability.read']],
    ['updateSettings', 'PUT /settings', ['workspace.config']],
    ['claimFix', 'POST /claim-fix', ['vulnerability.write']],
    ['getVulnerabilityTimeline', 'GET /:id/timeline', ['vulnerability.read']],
    ['getVulnerabilityCveEnrichment', 'GET /:id/cve-enrichment', ['vulnerability.read']],
    ['approveProposal', 'POST /:id/review/approve', ['vulnerability.write']],
    ['rejectProposal', 'POST /:id/review/reject', ['vulnerability.write']],
    ['mergeProposal', 'POST /:id/review/merge', ['vulnerability.write']],
    ['getProposalDuplicates', 'GET /:id/review/duplicates', ['vulnerability.read']],
    ['bulkApproveProposals', 'POST /review/approve', ['vulnerability.write']],
    ['bulkRejectProposals', 'POST /review/reject', ['vulnerability.write']],
  ];

  it.each(cases)('%s (%s) requires %j', (method, route, keys) => {
    const handler = (
      VulnerabilitiesController.prototype as Record<string, unknown>
    )[method] as object;
    const required = reflector.getAllAndOverride(WorkspacePermissions, [
      handler,
      VulnerabilitiesController,
    ]);
    expect(required).toEqual(keys);
  });
});

describe('VulnerabilitiesController API key allow-list', () => {
  const reflector = new Reflector();

  const allowsApiKey = (method: () => unknown): boolean =>
    reflector.getAllAndOverride(ApiKeyAccess, [method, VulnerabilitiesController]) === true;

  const handlerNames = (): string[] =>
    Object.getOwnPropertyNames(VulnerabilitiesController.prototype)
      .filter((name) => name !== 'constructor')
      .filter((name) => typeof VulnerabilitiesController.prototype[name] === 'function');

  const open = ['createVulnerability', 'scan', 'getVulnerabilities', 'getVulnerabilitiesStatistics', 'getActivity', 'getSettings', 'claimFix', 'getVulnerabilityById', 'getVulnerabilityCveEnrichment', 'getVulnerabilityTimeline', 'approveProposal', 'rejectProposal', 'mergeProposal', 'getProposalDuplicates', 'bulkApproveProposals', 'bulkRejectProposals', 'bulkDismissVulnerabilities', 'bulkReopenVulnerabilities'];

  it.each(open)('%s is open to API keys', (method) => {
    expect(allowsApiKey(VulnerabilitiesController.prototype[method])).toBe(true);
  });

  it('opens no other route to API keys', () => {
    const opened = handlerNames()
      .filter((name) => allowsApiKey(VulnerabilitiesController.prototype[name]))
      .sort();

    expect(opened).toEqual([...open].sort());
  });
});
