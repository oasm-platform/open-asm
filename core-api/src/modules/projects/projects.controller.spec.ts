import { ApiKeyAccess } from '@/common/decorators/api-key-access.decorator';
import { WorkspacePermissions } from '@/common/decorators/workspace-permissions.decorator';
import { Reflector } from '@nestjs/core';
import { ProjectsController } from './projects.controller';

describe('ProjectsController workspace permission guards', () => {
  const reflector = new Reflector();

  const read = ['project.read'];
  const write = ['project.write'];
  const cases: Array<[string, string, string[]]> = [
    ['getMany', 'GET /', read],
    ['create', 'POST /', write],
    ['getWorkflowTemplates', 'GET /workflow-templates', read],
    ['previewScope', 'POST /scope-preview', read],
    ['getById', 'GET /:id', read],
    ['update', 'PATCH /:id', write],
    ['delete', 'DELETE /:id', write],
    ['archive', 'POST /:id/archive', write],
    ['unarchive', 'POST /:id/unarchive', write],
    ['getOverview', 'GET /:id/overview', read],
    ['getAssets', 'GET /:id/assets', read],
    ['getAssetCandidates', 'GET /:id/assets/candidates', read],
    ['addAssets', 'POST /:id/assets', write],
    ['removeAssets', 'DELETE /:id/assets', write],
    ['getScopeRules', 'GET /:id/scope-rules', read],
    ['replaceScopeRules', 'PUT /:id/scope-rules', write],
    ['getWorkflows', 'GET /:id/workflows', read],
    ['createWorkflow', 'POST /:id/workflows', write],
    ['updateWorkflow', 'PATCH /:id/workflows/:bindingId', write],
    ['removeWorkflow', 'DELETE /:id/workflows/:bindingId', write],
    // Running a project workflow is a project action: whoever may schedule
    // the project's runs may also start one by hand.
    ['runWorkflow', 'POST /:id/workflows/:bindingId/run', write],
    ['getTriggers', 'GET /:id/triggers', read],
    ['createTrigger', 'POST /:id/triggers', write],
    ['updateTrigger', 'PATCH /:id/triggers/:triggerId', write],
    ['removeTrigger', 'DELETE /:id/triggers/:triggerId', write],
    ['getRuns', 'GET /:id/runs', read],
    ['getVulnerabilities', 'GET /:id/vulnerabilities', read],
    [
      'getVulnerabilityTimeline',
      'GET /:id/vulnerabilities/:vulnerabilityId/timeline',
      read,
    ],
    ['getFiles', 'GET /:id/files', read],
    ['presignFile', 'POST /:id/files/presign', write],
    ['completeFile', 'POST /:id/files/:artifactId/complete', write],
    ['removeFile', 'DELETE /:id/files/:artifactId', write],
  ];

  it.each(cases)('%s (%s) requires %j', (method, _route, keys) => {
    const handler = (
      ProjectsController.prototype as unknown as Record<string, unknown>
    )[method] as object;
    expect(handler).toBeDefined();
    const required = reflector.getAllAndOverride(WorkspacePermissions, [
      handler,
      ProjectsController,
    ]);
    expect(required).toEqual(keys);
  });

  it('guards every handler', () => {
    const handlers = Object.getOwnPropertyNames(
      ProjectsController.prototype,
    ).filter((name) => name !== 'constructor');
    expect(handlers.sort()).toEqual(cases.map(([method]) => method).sort());
  });
});

describe('ProjectsController API key allow-list', () => {
  const reflector = new Reflector();
  const proto = ProjectsController.prototype as unknown as Record<string, () => unknown>;
  const openRoutes = ['getMany', 'getWorkflowTemplates', 'previewScope', 'getById', 'create', 'update', 'archive', 'unarchive', 'getOverview', 'getAssets', 'getAssetCandidates', 'addAssets', 'removeAssets', 'getScopeRules', 'replaceScopeRules', 'getTriggers', 'getRuns', 'getVulnerabilities', 'getVulnerabilityTimeline', 'getFiles'];

  const allowsApiKey = (name: string): boolean =>
    reflector.getAllAndOverride(ApiKeyAccess, [proto[name], ProjectsController]) === true;

  it.each(openRoutes)('%s is open to API keys', (name) => {
    expect(allowsApiKey(name)).toBe(true);
  });

  // Returns full workflow definitions, which is more than project.read grants.
  it('getWorkflows is deliberately not open to API keys', () => {
    expect(allowsApiKey('getWorkflows')).toBe(false);
  });

  it('only the listed routes are open to API keys', () => {
    const open = Object.getOwnPropertyNames(proto)
      .filter((name) => name !== 'constructor')
      .filter((name) => typeof proto[name] === 'function')
      .filter(allowsApiKey)
      .sort();

    expect(open).toEqual([...openRoutes].sort());
  });
});
