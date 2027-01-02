import { DataKind, type ToolCategory } from '@/common/enums/enum';
import {
  buildWorkflowGraph,
  filterGraphByAssetsDiscovery,
  jobEntries,
  normalizeWorkflowContent,
  planAdvance,
  reconcileStepStates,
  validateWorkflowGraph,
  withStepDispatched,
  withStepFailed,
  withStepSkipped,
  WorkflowGraphError,
  withResolvedCategories,
  type RunStepState,
  type StepJobSummary,
  type WorkflowJobsInput,
  type WorkflowRunStepStates,
} from './workflow-graph';

/** Convenience: wrap job definitions in the shape buildWorkflowGraph accepts. */
function content(jobs: WorkflowJobsInput) {
  return { jobs };
}

function stateOf(
  entries: Record<string, Partial<RunStepState>>,
): WorkflowRunStepStates {
  const states: WorkflowRunStepStates = {};
  for (const [id, entry] of Object.entries(entries)) {
    states[id] = { status: 'pending', jobs: 0, ...entry };
  }
  return states;
}

function summary(
  tool: string,
  counts: Partial<Omit<StepJobSummary, 'tool'>>,
): StepJobSummary {
  return {
    tool,
    total: 0,
    pending: 0,
    inProgress: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    ...counts,
  };
}

/** The canonical chain: a → b → c, referenced by job id. */
const chainJobs: WorkflowJobsInput = {
  a: { name: 'Subfinder', run: 'subfinder' },
  b: { name: 'Naabu', run: 'naabu', needs: ['a'] },
  c: { name: 'HTTPX', run: 'httpx', needs: ['b'] },
};

describe('jobEntries', () => {
  it('keeps insertion order of the jobs map', () => {
    expect(jobEntries({ first: { run: 'a' }, second: { run: 'b' } })).toEqual([
      ['first', { run: 'a' }],
      ['second', { run: 'b' }],
    ]);
  });

  it('derives ids for the legacy array form from the name, then the tool', () => {
    expect(
      jobEntries([{ name: 'Port Scan', run: 'naabu' }, { run: 'httpx' }]),
    ).toEqual([
      ['Port Scan', { name: 'Port Scan', run: 'naabu' }],
      ['httpx', { run: 'httpx' }],
    ]);
  });

  it('handles missing jobs', () => {
    expect(jobEntries(undefined)).toEqual([]);
    expect(jobEntries(null)).toEqual([]);
  });
});

describe('buildWorkflowGraph', () => {
  it('keeps a needs-free workflow as parallel roots', () => {
    const graph = buildWorkflowGraph(
      content({
        port_scan: { run: 'naabu' },
        http_probe: { run: 'httpx' },
        vuln_scan: { run: 'nuclei' },
      }),
    );

    expect(graph.steps.map((step) => step.needs)).toEqual([[], [], []]);
    // Siblings come out by label, never in stored-map order.
    expect(graph.steps.map((step) => step.id)).toEqual([
      'http_probe',
      'port_scan',
      'vuln_scan',
    ]);
    expect(graph.steps.map((step) => step.order)).toEqual([0, 1, 2]);
  });

  // `content` is jsonb, which does not preserve key order — Postgres re-sorts
  // the keys. The graph must therefore order jobs by `needs`, not by the order
  // they happen to be stored in, or a recon chain renders out of order.
  it('orders a chain dependencies-first regardless of stored key order', () => {
    const graph = buildWorkflowGraph(
      content({
        take_screenshot: {
          name: 'Take Screenshot',
          run: 'screenshot',
          needs: ['http_probe'],
        },
        http_probe: { name: 'HTTP Probe', run: 'httpx', needs: ['port_scan'] },
        scan_subdomain: { name: 'Scan Subdomain', run: 'subfinder' },
        port_scan: { name: 'Port Scan', run: 'naabu', needs: ['scan_subdomain'] },
      }),
    );

    expect(graph.steps.map((step) => step.id)).toEqual([
      'scan_subdomain',
      'port_scan',
      'http_probe',
      'take_screenshot',
    ]);
    expect(graph.steps.map((step) => step.order)).toEqual([0, 1, 2, 3]);
  });

  it('orders parallel siblings by their display label', () => {
    const graph = buildWorkflowGraph(
      content({
        z_job: { name: 'Alpha', run: 'naabu' },
        a_job: { name: 'Zulu', run: 'httpx' },
      }),
    );

    expect(graph.steps.map((step) => step.id)).toEqual(['z_job', 'a_job']);
  });

  it('resolves a needs chain by job id', () => {
    const graph = buildWorkflowGraph(content(chainJobs));

    expect(graph.byId.get('c')?.needs).toEqual(['b']);
    expect(graph.dependents.get('a')).toEqual(['b']);
    expect(graph.dependents.get('c')).toBeUndefined();
  });

  it('falls back to the id when a job has no display name', () => {
    const graph = buildWorkflowGraph(
      content({ port_scan: { run: 'naabu' } }),
    );

    expect(graph.byId.get('port_scan')?.name).toBe('port_scan');
  });

  it('accepts a bare string for needs', () => {
    const graph = buildWorkflowGraph(
      content({ a: { run: 'naabu' }, b: { run: 'httpx', needs: 'a' } }),
    );

    expect(graph.byId.get('b')?.needs).toEqual(['a']);
  });

  it('deduplicates repeated needs', () => {
    const graph = buildWorkflowGraph(
      content({
        a: { run: 'naabu' },
        b: { run: 'httpx', needs: ['a', 'a'] },
      }),
    );

    expect(graph.byId.get('b')?.needs).toEqual(['a']);
  });

  it('supports a diamond dependency', () => {
    const graph = buildWorkflowGraph(
      content({
        a: { run: 'subfinder' },
        b: { run: 'naabu', needs: ['a'] },
        c: { run: 'httpx', needs: ['a'] },
        d: { run: 'screenshot', needs: ['b', 'c'] },
      }),
    );

    expect(graph.dependents.get('a')).toEqual(['b', 'c']);
    expect(graph.byId.get('d')?.needs).toEqual(['b', 'c']);
  });

  it('normalizes the legacy array form and resolves its needs', () => {
    const graph = buildWorkflowGraph(
      content([
        { name: 'Scan Subdomain', run: 'subfinder' },
        { name: 'Port Scan', run: 'naabu', needs: ['Scan Subdomain'] },
      ]),
    );

    expect(graph.steps.map((step) => step.id)).toEqual([
      'Scan Subdomain',
      'Port Scan',
    ]);
    expect(graph.byId.get('Port Scan')?.needs).toEqual(['Scan Subdomain']);
  });

  it('tolerates partial job failure unless the step opts out', () => {
    const graph = buildWorkflowGraph(
      content({
        lenient: { run: 'subfinder' },
        strict: { run: 'naabu', allowFailure: false },
      }),
    );

    expect(graph.byId.get('lenient')?.allowFailure).toBe(true);
    expect(graph.byId.get('strict')?.allowFailure).toBe(false);
  });

  it('throws on a duplicate job id', () => {
    expect(() =>
      buildWorkflowGraph(
        content([
          { name: 'Same', run: 'naabu' },
          { name: 'Same', run: 'httpx' },
        ]),
      ),
    ).toThrow(/duplicate job id/i);
  });

  it('throws on a tool repeated without categories', () => {
    expect(() =>
      buildWorkflowGraph(
        content({ first: { run: 'naabu' }, second: { run: 'naabu' } }),
      ),
    ).toThrow(/runs in several jobs/);
  });

  it('throws on an unknown need and lists the known job ids', () => {
    expect(() =>
      buildWorkflowGraph(
        content({ a: { run: 'naabu', needs: ['ghost'] } }),
      ),
    ).toThrow(/unknown job "ghost".*known jobs: a/i);
  });

  it('rejects a tool name used where a job id is required', () => {
    // The reference is the map key, never the display name or the tool.
    expect(() =>
      buildWorkflowGraph(
        content({
          port_scan: { name: 'Port Scan', run: 'naabu' },
          http_probe: { run: 'httpx', needs: ['Port Scan'] },
        }),
      ),
    ).toThrow(/unknown job "Port Scan"/);
  });

  it('throws on a self reference', () => {
    expect(() =>
      buildWorkflowGraph(content({ a: { run: 'naabu', needs: ['a'] } })),
    ).toThrow(/itself/i);
  });

  it('throws on a cycle', () => {
    expect(() =>
      buildWorkflowGraph(
        content({ a: { run: 'naabu', needs: ['b'] }, b: { run: 'httpx', needs: ['a'] } }),
      ),
    ).toThrow(/cycl/i);
  });

  it('throws when a job has no run tool', () => {
    expect(() =>
      buildWorkflowGraph(content({ a: { run: '' } })),
    ).toThrow(/run/i);
  });

  it('treats an empty workflow as an empty graph', () => {
    expect(buildWorkflowGraph(content({})).steps).toEqual([]);
    expect(buildWorkflowGraph(undefined).steps).toEqual([]);
  });
});

describe('normalizeWorkflowContent', () => {
  it('converts a legacy array into a map keyed by the old names', () => {
    const normalized = normalizeWorkflowContent({
      name: 'legacy',
      on: { target: [] },
      jobs: [
        { name: 'Scan Subdomain', run: 'subfinder' },
        { name: 'Port Scan', run: 'naabu', needs: ['Scan Subdomain'] },
      ],
    });

    expect(normalized.jobs).toEqual({
      'Scan Subdomain': { run: 'subfinder' },
      'Port Scan': { run: 'naabu', needs: ['Scan Subdomain'] },
    });
    // The rest of the content is untouched.
    expect(normalized.name).toBe('legacy');
  });

  it('keeps the map form stable and drops a display name equal to the id', () => {
    const normalized = normalizeWorkflowContent({
      jobs: {
        scan: { name: 'Scan Subdomain', run: 'subfinder' },
        same: { name: 'same', run: 'naabu' },
      },
    });

    expect(normalized.jobs).toEqual({
      scan: { name: 'Scan Subdomain', run: 'subfinder' },
      same: { run: 'naabu' },
    });
  });

  it('normalizes a bare-string need and preserves config + profile', () => {
    const normalized = normalizeWorkflowContent({
      jobs: {
        a: { run: 'naabu' },
        b: {
          run: 'httpx',
          needs: 'a',
          config: { retries: 2 },
          defaults: { threads: 10 },
          configProfileId: 'profile-1',
        },
      },
    });

    expect(normalized.jobs.b).toEqual({
      run: 'httpx',
      needs: ['a'],
      config: { retries: 2 },
      defaults: { threads: 10 },
      configProfileId: 'profile-1',
    });
  });

  it('keeps an opt-out from tolerant failure through a write', () => {
    const normalized = normalizeWorkflowContent({
      jobs: {
        strict: { run: 'naabu', allowFailure: false },
        lenient: { run: 'httpx' },
      },
    });

    expect(normalized.jobs).toEqual({
      strict: { run: 'naabu', allowFailure: false },
      lenient: { run: 'httpx' },
    });
  });

  it('throws on invalid content so callers can reject the write', () => {
    expect(() =>
      normalizeWorkflowContent({
        jobs: { a: { run: 'naabu', needs: ['ghost'] } },
      }),
    ).toThrow(WorkflowGraphError);
  });
});

describe('validateWorkflowGraph', () => {
  it('returns no errors for a valid graph', () => {
    expect(
      validateWorkflowGraph(content({ a: { run: 'naabu' } })),
    ).toEqual([]);
  });

  it('returns every structural error instead of throwing', () => {
    const errors = validateWorkflowGraph(
      content({
        a: { run: 'naabu', needs: ['ghost'] },
      }),
    );

    expect(errors.length).toBeGreaterThan(0);
    expect(errors.join(' ')).toMatch(/unknown job/i);
  });
});

describe('filterGraphByAssetsDiscovery', () => {
  const resolved = (jobs: WorkflowJobsInput, categories: Record<string, string>) =>
    withResolvedCategories(
      buildWorkflowGraph(content(jobs)),
      (step) => categories[step.id] as ToolCategory | undefined,
    );
  const chainCategories = { a: 'subdomains', b: 'ports_scanner', c: 'http_probe' };

  it('returns the graph untouched when assets discovery is enabled', () => {
    const graph = resolved(chainJobs, chainCategories);

    expect(filterGraphByAssetsDiscovery(graph, true).steps).toHaveLength(3);
  });

  it('drops SUBDOMAINS jobs and rewires their dependents when disabled', () => {
    const graph = resolved(chainJobs, chainCategories);

    const filtered = filterGraphByAssetsDiscovery(graph, false);

    expect(filtered.steps.map((step) => step.id)).toEqual(['b', 'c']);
    expect(filtered.byId.get('b')?.needs).toEqual([]);
    expect(filtered.byId.get('c')?.needs).toEqual(['b']);
  });

  it('keeps jobs whose category is unknown', () => {
    const graph = resolved({ a: { run: 'mystery-tool' } }, {});

    expect(filterGraphByAssetsDiscovery(graph, false).steps).toHaveLength(1);
  });

  it('drops only the step that runs subdomains, even when its tool has other steps', () => {
    const graph = resolved(
      {
        enum: { run: 'amass', category: 'subdomains' },
        vuln: { run: 'amass', category: 'vulnerabilities', needs: 'enum' },
      },
      { enum: 'subdomains', vuln: 'vulnerabilities' },
    );

    const filtered = filterGraphByAssetsDiscovery(graph, false);

    expect(filtered.steps.map((step) => step.id)).toEqual(['vuln']);
    expect(filtered.byId.get('vuln')?.needs).toEqual([]);
  });

  it('keeps a resolve-only host-input step when assets discovery is disabled', () => {
    const graph = resolved(
      { resolve: { run: 'renamed-resolver', category: 'subdomains', input: 'host' } },
      { resolve: 'subdomains' },
    );

    const filtered = filterGraphByAssetsDiscovery(graph, false);
    expect(filtered.steps.map((step) => step.id)).toEqual(['resolve']);
  });

  it('uses effective tool inputs when a resolve-only step omits input', () => {
    const graph = resolved(
      { resolve: { run: 'renamed-resolver', category: 'subdomains' } },
      { resolve: 'subdomains' },
    );

    const filtered = filterGraphByAssetsDiscovery(graph, false, (step) =>
      step.run === 'renamed-resolver' ? [DataKind.HOST] : undefined,
    );
    expect(filtered.steps.map((step) => step.id)).toEqual(['resolve']);
  });
});

describe('step category', () => {
  it('keeps a declared category and normalizes it back out', () => {
    const jobs = { scan: { run: 'nmap', category: 'vulnerabilities' } };

    expect(buildWorkflowGraph(content(jobs)).steps[0].category).toBe('vulnerabilities');
    expect(normalizeWorkflowContent(content(jobs)).jobs).toEqual(jobs);
  });

  it('leaves category undefined when omitted', () => {
    const jobs = { scan: { run: 'nmap' } };

    expect(buildWorkflowGraph(content(jobs)).steps[0].category).toBeUndefined();
    expect(normalizeWorkflowContent(content(jobs)).jobs).toEqual(jobs);
  });

  it('rejects an unknown category', () => {
    expect(
      validateWorkflowGraph(content({ scan: { run: 'nmap', category: 'teleport' } })),
    ).toContain('Unknown category "teleport" for job "scan"');
  });
});

describe('step input', () => {
  it('reads one kind or a list, stores the list', () => {
    const graph = buildWorkflowGraph(
      content({ one: { run: 'nuclei', input: 'web' }, two: { run: 'nikto', input: ['web', 'HOST', 'web'] } }),
    );

    expect(graph.byId.get('one')?.input).toEqual(['web']);
    expect(graph.byId.get('two')?.input).toEqual(['web', 'host']);
    expect(
      normalizeWorkflowContent(content({ scan: { run: 'nuclei', input: 'web' } })).jobs,
    ).toEqual({ scan: { run: 'nuclei', input: ['web'] } });
  });

  it("leaves input undefined when omitted: the tool's own inputs apply", () => {
    const jobs = { scan: { run: 'nuclei' } };

    expect(buildWorkflowGraph(content(jobs)).steps[0].input).toBeUndefined();
    expect(normalizeWorkflowContent(content(jobs)).jobs).toEqual(jobs);
  });

  it('rejects an unknown kind, and a kind that is never an input', () => {
    expect(
      validateWorkflowGraph(content({ scan: { run: 'nuclei', input: ['web', 'packet'] } })),
    ).toEqual([
      'Unknown input "packet" for job "scan" (expected one of target, host, service, web, url, repository)',
    ]);
    expect(
      validateWorkflowGraph(content({ scan: { run: 'nuclei', input: 'vulnerability' } })),
    ).toHaveLength(1);
  });
});

describe('same tool in several steps', () => {
  it('allows one tool twice with distinct explicit categories', () => {
    const graph = buildWorkflowGraph(
      content({
        ports: { run: 'nmap', category: 'ports_scanner' },
        vulns: { run: 'nmap', category: 'vulnerabilities', needs: 'ports' },
      }),
    );

    expect(graph.steps.map((step) => [step.id, step.category])).toEqual([
      ['ports', 'ports_scanner'],
      ['vulns', 'vulnerabilities'],
    ]);
  });

  it('rejects a repeated tool when one step omits its category', () => {
    expect(
      validateWorkflowGraph(
        content({ a: { run: 'nmap' }, b: { run: 'nmap', category: 'vulnerabilities' } }),
      ),
    ).toEqual(['Tool "nmap" runs in several jobs — set a different category on each']);
  });

  it('rejects a repeated tool where no step names a category, once', () => {
    expect(
      validateWorkflowGraph(content({ a: { run: 'nmap' }, b: { run: 'nmap' } })),
    ).toEqual(['Tool "nmap" runs in several jobs — set a different category on each']);
  });

  it('rejects the same tool and category twice', () => {
    expect(
      validateWorkflowGraph(
        content({
          a: { run: 'nmap', category: 'vulnerabilities' },
          b: { run: 'nmap', category: 'vulnerabilities' },
        }),
      ),
    ).toContain('Duplicate tool "nmap" with category "vulnerabilities"');
  });
});

describe('withResolvedCategories', () => {
  it('fills each step with its effective category and keeps the graph indexed', () => {
    const graph = withResolvedCategories(
      buildWorkflowGraph(
        content({ a: { run: 'naabu' }, b: { run: 'nmap', category: 'vulnerabilities', needs: 'a' } }),
      ),
      (step) => (step.category ?? 'ports_scanner') as ToolCategory,
    );

    expect(graph.byId.get('a')?.category).toBe('ports_scanner');
    expect(graph.byId.get('b')?.category).toBe('vulnerabilities');
    expect(graph.dependents.get('a')).toEqual(['b']);
  });
});

describe('planAdvance', () => {
  const chain = buildWorkflowGraph(content(chainJobs));

  it('dispatches every root of a needs-free graph', () => {
    const parallel = buildWorkflowGraph(
      content({
        a: { run: 'naabu' },
        b: { run: 'httpx' },
        c: { run: 'nuclei' },
      }),
    );

    const plan = planAdvance(parallel, stateOf({}));

    expect(plan.dispatch.map((step) => step.id)).toEqual(['a', 'b', 'c']);
    expect(plan.skip).toEqual([]);
    expect(plan.isComplete).toBe(false);
  });

  it('only dispatches the roots of a chain', () => {
    const plan = planAdvance(chain, stateOf({}));

    expect(plan.dispatch.map((step) => step.id)).toEqual(['a']);
  });

  it('does not dispatch while a dependency is still running', () => {
    const plan = planAdvance(
      chain,
      stateOf({ a: { status: 'dispatched', jobs: 1, dispatchedAt: 'now' } }),
    );

    expect(plan.dispatch).toEqual([]);
    expect(plan.isComplete).toBe(false);
  });

  it('dispatches the next job once the dependency is done', () => {
    const plan = planAdvance(
      chain,
      stateOf({ a: { status: 'done', jobs: 2, finishedAt: 'now' } }),
    );

    expect(plan.dispatch.map((step) => step.id)).toEqual(['b']);
  });

  it('unblocks dependents when a dependency was skipped with no inputs', () => {
    const plan = planAdvance(
      chain,
      stateOf({ a: { status: 'skipped', jobs: 0, reason: 'no-inputs' } }),
    );

    expect(plan.dispatch.map((step) => step.id)).toEqual(['b']);
  });

  it('skips dependents when a dependency failed', () => {
    const plan = planAdvance(
      chain,
      stateOf({ a: { status: 'failed', jobs: 1 } }),
    );

    expect(plan.dispatch).toEqual([]);
    expect(plan.skip).toEqual([
      { id: 'b', reason: 'blocked-by-failure' },
      { id: 'c', reason: 'blocked-by-failure' },
    ]);
    expect(plan.isComplete).toBe(true);
  });

  it('skips a job blocked by a run-cancelled dependency', () => {
    const plan = planAdvance(
      chain,
      stateOf({ a: { status: 'skipped', jobs: 1, reason: 'run-cancelled' } }),
    );

    expect(plan.skip).toEqual([
      { id: 'b', reason: 'blocked-by-failure' },
      { id: 'c', reason: 'blocked-by-failure' },
    ]);
  });

  it('reports completion once every job is terminal', () => {
    const plan = planAdvance(
      chain,
      stateOf({
        a: { status: 'done', jobs: 1 },
        b: { status: 'done', jobs: 1 },
        c: { status: 'done', jobs: 1 },
      }),
    );

    expect(plan.dispatch).toEqual([]);
    expect(plan.isComplete).toBe(true);
  });

  it('does not mutate the state it is given', () => {
    const state = stateOf({ a: { status: 'failed', jobs: 1 } });

    planAdvance(chain, state);

    expect(state.b).toBeUndefined();
    expect(state.a.status).toBe('failed');
  });
});

describe('reconcileStepStates', () => {
  const chain = buildWorkflowGraph(content(chainJobs));

  it('marks a job dispatched while its jobs are still running', () => {
    const state = reconcileStepStates(chain, stateOf({}), [
      summary('subfinder', { total: 2, pending: 1, inProgress: 1 }),
    ]);

    expect(state.a).toMatchObject({ status: 'dispatched', jobs: 2 });
  });

  it('keeps two steps of the same tool apart by category', () => {
    const graph = withResolvedCategories(
      buildWorkflowGraph(
        content({
          ports: { run: 'nmap', category: 'ports_scanner' },
          vulns: { run: 'nmap', category: 'vulnerabilities', needs: 'ports' },
        }),
      ),
      (step) => step.category,
    );

    const state = reconcileStepStates(graph, stateOf({}), [
      summary('nmap', { category: 'ports_scanner', total: 2, completed: 2 }),
      summary('nmap', { category: 'vulnerabilities', total: 1, pending: 1 }),
    ]);

    expect(state.ports).toMatchObject({ status: 'done', jobs: 2 });
    expect(state.vulns).toMatchObject({ status: 'dispatched', jobs: 1 });
  });

  // A tool used in one step can only have that step's jobs, so it is matched by
  // tool alone: if a deploy reorders the tool's categories mid-run, its default
  // changes but the jobs already created under the old one still count.
  it('matches a single-step tool by tool even when its resolved category changed', () => {
    const graph = withResolvedCategories(
      buildWorkflowGraph(content({ scan: { run: 'nmap' } })),
      () => 'vulnerabilities' as ToolCategory,
    );

    const state = reconcileStepStates(graph, stateOf({}), [
      summary('nmap', { category: 'ports_scanner', total: 2, completed: 2 }),
    ]);

    expect(state.scan).toMatchObject({ status: 'done', jobs: 2 });
  });

  it('marks a job done when every job row completed', () => {
    const state = reconcileStepStates(chain, stateOf({}), [
      summary('subfinder', { total: 3, completed: 3 }),
    ]);

    expect(state.a).toMatchObject({ status: 'done', jobs: 3 });
  });

  it('keeps a step done when only some of its jobs failed', () => {
    const state = reconcileStepStates(chain, stateOf({}), [
      summary('subfinder', { total: 2, completed: 1, failed: 1 }),
    ]);

    // A fan-out step routinely has unroutable inputs; the failures stay visible
    // on their own rows (and in `failed`) without failing the step.
    expect(state.a).toMatchObject({ status: 'done', failed: 1 });
  });

  it('fails a step when every one of its jobs failed', () => {
    const state = reconcileStepStates(chain, stateOf({}), [
      summary('subfinder', { total: 2, failed: 2 }),
    ]);

    expect(state.a.status).toBe('failed');
  });

  it('fails a step on any failure when it opts out of tolerance', () => {
    const strict = buildWorkflowGraph(
      content({
        a: { run: 'subfinder' },
        b: { run: 'naabu', needs: ['a'], allowFailure: false },
      }),
    );

    const state = reconcileStepStates(strict, stateOf({}), [
      summary('naabu', { total: 2, completed: 1, failed: 1 }),
    ]);

    expect(state.b.status).toBe('failed');
  });

  it('keeps a job dispatched when a sibling row is still running', () => {
    const state = reconcileStepStates(chain, stateOf({}), [
      summary('subfinder', { total: 2, inProgress: 1, failed: 1 }),
    ]);

    expect(state.a.status).toBe('dispatched');
  });

  it('marks a cancelled job skipped with the run-cancelled reason', () => {
    const state = reconcileStepStates(chain, stateOf({}), [
      summary('subfinder', { total: 1, cancelled: 1 }),
    ]);

    expect(state.a).toMatchObject({
      status: 'skipped',
      reason: 'run-cancelled',
    });
  });

  it('leaves jobs with no rows alone', () => {
    const state = reconcileStepStates(chain, stateOf({}), []);
    expect(state.a.status).toBe('pending');
    expect(state.b.status).toBe('pending');
  });

  it('preserves dispatchedAt across reconciliations', () => {
    const first = reconcileStepStates(chain, stateOf({}), [
      summary('subfinder', { total: 1, inProgress: 1 }),
    ]);
    const second = reconcileStepStates(chain, first, [
      summary('subfinder', { total: 1, completed: 1 }),
    ]);

    expect(second.a.dispatchedAt).toBe(first.a.dispatchedAt);
    expect(second.a.status).toBe('done');
  });

  it('reports the real completion time when a step is reconciled after the fact', () => {
    const state = reconcileStepStates(chain, stateOf({}), [
      {
        ...summary('subfinder', { total: 1, completed: 1 }),
        lastTerminalAt: '2026-01-01T00:05:00.000Z',
      },
    ]);

    expect(state.a).toMatchObject({
      status: 'done',
      finishedAt: '2026-01-01T00:05:00.000Z',
    });
  });

  it('uses the last terminal job time even when that job failed', () => {
    const state = reconcileStepStates(chain, stateOf({}), [
      {
        ...summary('subfinder', { total: 2, completed: 1, failed: 1 }),
        lastTerminalAt: '2026-01-01T00:09:00.000Z',
      },
    ]);

    expect(state.a.finishedAt).toBe('2026-01-01T00:09:00.000Z');
  });

  it('keeps state entries that are not part of the graph', () => {
    const state = reconcileStepStates(
      chain,
      stateOf({
        dropped_job: { status: 'skipped', reason: 'assets-discovery-off' },
      }),
      [],
    );

    expect(state['dropped_job']).toMatchObject({
      status: 'skipped',
      reason: 'assets-discovery-off',
    });
    expect(state.a.status).toBe('pending');
  });
});

describe('step state helpers', () => {
  it('withStepDispatched records the fan-out size and keeps the first dispatch time', () => {
    const first = withStepDispatched(stateOf({}), 'a', 3, () => 't1');
    const second = withStepDispatched(first, 'a', 0, () => 't2');

    expect(first.a).toMatchObject({
      status: 'dispatched',
      jobs: 3,
      dispatchedAt: 't1',
    });
    expect(second.a).toMatchObject({
      status: 'dispatched',
      jobs: 0,
      dispatchedAt: 't1',
    });
  });

  it('withStepSkipped marks the job terminal and keeps existing job counts', () => {
    const dispatched = withStepDispatched(stateOf({}), 'a', 2, () => 't1');
    const skipped = withStepSkipped(
      dispatched,
      'a',
      'no-inputs',
      0,
      () => 't2',
    );

    expect(skipped.a).toMatchObject({
      status: 'skipped',
      jobs: 2,
      reason: 'no-inputs',
      finishedAt: 't2',
    });
  });

  it('withStepFailed is terminal and idempotent about the timestamps', () => {
    const failed = withStepFailed(stateOf({}), 'a', () => 't1');
    const again = withStepFailed(failed, 'a', () => 't2');

    expect(failed.a.status).toBe('failed');
    expect(again.a.finishedAt).toBe('t1');
  });

  it('exposes WorkflowGraphError for callers that need the full list', () => {
    try {
      buildWorkflowGraph(content({ a: { run: '' }, b: { run: 'naabu' } }));
      throw new Error('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(WorkflowGraphError);
      expect((error as WorkflowGraphError).errors.length).toBeGreaterThan(0);
    }
  });
});
