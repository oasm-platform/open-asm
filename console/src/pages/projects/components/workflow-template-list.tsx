import { useT } from '@/lib/i18n-dictionary';
import { cn } from '@/lib/utils';
import type { WorkflowTemplateDto } from '@/services/apis/gen/queries';
import { Check } from 'lucide-react';
import { pipelineSteps } from '../project-utils';
import { PipelineSteps } from './pipeline-steps';

/** What each shipped template is for and when it runs. */
const DESCRIPTION_KEY: Record<string, string> = {
  'domain_discovery.yaml': 'projects.templates.domainDiscovery',
  'ip_address_discovery.yaml': 'projects.templates.ipAddressDiscovery',
  'repository_scan.yaml': 'projects.templates.repositoryScan',
  'url_discovery.yaml': 'projects.templates.urlDiscovery',
  'vulnerability_scan_basic.yaml': 'projects.templates.vulnerabilityScanBasic',
};

export function WorkflowTemplateList({
  templates,
  value,
  onChange,
}: {
  templates: WorkflowTemplateDto[];
  value?: string;
  onChange: (filePath: string) => void;
}) {
  const t = useT();
  return (
    <div className="flex flex-col gap-2">
      {templates.map((tpl) => {
        const selected = value === tpl.filePath;
        const descriptionKey = DESCRIPTION_KEY[tpl.filePath];
        return (
          <button
            key={tpl.filePath}
            type="button"
            aria-pressed={selected}
            onClick={() => onChange(tpl.filePath)}
            className={cn(
              'flex flex-col gap-2 rounded-md border p-3 text-left transition-colors hover:bg-accent/50',
              selected && 'border-primary bg-primary/5',
            )}
          >
            <span className="flex items-start justify-between gap-2">
              <span className="flex flex-col gap-1">
                <span className="text-sm font-medium">{tpl.name}</span>
                {descriptionKey && (
                  <span className="text-xs text-balance text-muted-foreground">
                    {t(descriptionKey)}
                  </span>
                )}
              </span>
              <span
                className={cn(
                  'mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border',
                  selected
                    ? 'border-primary bg-primary text-primary-foreground'
                    : 'border-muted-foreground/40',
                )}
              >
                {selected && <Check className="size-3" />}
              </span>
            </span>
            <PipelineSteps
              steps={pipelineSteps({
                name: tpl.name,
                jobs: Object.fromEntries(
                  tpl.jobs.map((job) => [job.id, { run: job.run, needs: job.needs }]),
                ),
              })}
            />
          </button>
        );
      })}
    </div>
  );
}
