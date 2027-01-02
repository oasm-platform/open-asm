import { describe, expect, it } from 'vitest';
import {
  capabilityOf,
  describeKinds,
  pipelineHint,
} from '@/pages/projects/components/tool-io';
import { isPipelineToolReady } from '@/pages/projects/components/tool-pipeline-builder';
import { entriesFromContent, toToolInputs } from '@/pages/projects/project-utils';
import {
  DataKind,
  ToolCategory,
  type Tool,
  type WorkflowContent,
} from '@/services/apis/gen/queries';

describe('a stored pipeline with template defaults', () => {
  const nuclei = { id: 't-1', name: 'nuclei', type: 'connector' } as unknown as Tool;
  const entriesOf = (job: object) =>
    entriesFromContent(
      { jobs: { scan: { run: 'nuclei', ...job } } } as unknown as WorkflowContent,
      [nuclei],
    );

  it('can be saved without a profile, and does not send the defaults', () => {
    const entries = entriesOf({ defaults: { rateLimit: 150 } });
    expect(isPipelineToolReady(nuclei, entries[0])).toBe(true);
    expect(toToolInputs(entries)).toEqual([{ toolId: 't-1' }]);
  });

  it('still needs a configuration when it has no defaults', () => {
    expect(isPipelineToolReady(nuclei, entriesOf({})[0])).toBe(false);
  });
});

describe('pipeline tool inputs', () => {
  it('needs no hint when every run has the first choice', () => {
    expect(pipelineHint([DataKind.host], [])).toBeUndefined();
  });

  it('needs no hint when an earlier step finds it', () => {
    expect(pipelineHint([DataKind.web, DataKind.host], [DataKind.web])).toBeUndefined();
  });

  it('explains the fallback when nothing earlier finds the first choice', () => {
    expect(pipelineHint([DataKind.web, DataKind.host], [DataKind.service])).toBe(
      'No earlier step finds web services, so it scans hosts unless an earlier run found their web services.',
    );
  });

  it('warns when it has no fallback', () => {
    expect(pipelineHint([DataKind.service], [])).toBe(
      'No earlier step finds open ports, so it only scans open ports found by earlier runs.',
    );
  });

  it('reads the chosen category, else the first', () => {
    const tool = {
      categories: [
        { name: ToolCategory.ports_scanner, targetTypes: [], inputs: [DataKind.host], produces: [DataKind.service] },
        { name: ToolCategory.vulnerabilities, targetTypes: [], inputs: [DataKind.host], produces: [DataKind.vulnerability] },
      ],
    };
    expect(capabilityOf(tool)?.name).toBe(ToolCategory.ports_scanner);
    expect(capabilityOf(tool, ToolCategory.vulnerabilities)?.produces).toEqual([DataKind.vulnerability]);
    expect(describeKinds([DataKind.web, DataKind.host])).toBe('web services, else hosts');
  });
});
