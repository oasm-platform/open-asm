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
  const [failed, setFailed] = useState(false);
  if (!tech.iconUrl || failed) return null;
  return (
    <img
      src={tech.iconUrl}
      alt={tech.name}
      className={className}
      onError={() => setFailed(true)}
    />
  );
}

export function TechnologyTooltip({ tech }: TechnologyTooltipProps) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <OpenLink
          href={tech.website}
          onClick={(e) => e.stopPropagation()}
          className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full border border-input bg-background hover:bg-accent hover:text-accent-foreground text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring cursor-pointer h-7"
        >
          <TechIcon tech={tech} className="size-4" />
          {tech.name}
        </OpenLink>
      </TooltipTrigger>
      <TooltipContent className="max-w-[200px] bg-background text-foreground border">
        <div className="flex gap-2">
          <TechIcon tech={tech} className="size-8" />
          <div className="flex flex-col">
            <span className="font-medium">{tech.name}</span>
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
