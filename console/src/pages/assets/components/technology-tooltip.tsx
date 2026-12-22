import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { OpenLink } from '@/components/ui/open-link';
import type { TechnologyDetailDTO } from '@/services/apis/gen/queries';
import { useState } from 'react';

interface TechnologyTooltipProps {
  tech: TechnologyDetailDTO;
}

/** The technology's logo; nothing at all when it has none or it fails to load. */
function TechIcon({ tech, className }: { tech: TechnologyDetailDTO; className: string }) {
  // The URL that failed: a changed logo URL gets its own try
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const { iconUrl } = tech;
  if (!iconUrl || failedUrl === iconUrl) return null;
  return (
    <img
      src={iconUrl}
      alt={tech.name}
      className={className}
      onError={() => setFailedUrl(iconUrl)}
    />
  );
}

export function TechnologyTooltip({ tech }: TechnologyTooltipProps) {
  const label = tech.version ? `${tech.name} ${tech.version}` : tech.name;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <OpenLink
          href={tech.website}
          onClick={(e) => e.stopPropagation()}
          className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full border border-input bg-background hover:bg-accent hover:text-accent-foreground text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring cursor-pointer h-7"
        >
          <TechIcon tech={tech} className="size-4" />
          {label}
        </OpenLink>
      </TooltipTrigger>
      <TooltipContent className="max-w-[200px] bg-background text-foreground border">
        <div className="flex gap-2">
          <TechIcon tech={tech} className="size-8" />
          <div className="flex flex-col">
            <span className="font-medium">{label}</span>
            {tech.categoryNames && (
              <div className="text-xs text-muted-foreground">
                {tech.categoryNames.join(', ')}
              </div>
            )}
          </div>
        </div>
        {tech.description && <p className="text-xs mt-2">{tech.description}</p>}
      </TooltipContent>
    </Tooltip>
  );
}
