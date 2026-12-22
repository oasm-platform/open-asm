import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { TechnologyDetailDTO } from '@/services/apis/gen/queries';
import { TechnologyTooltip } from './technology-tooltip';

const renderChip = (tech: TechnologyDetailDTO) =>
  render(
    <TooltipProvider>
      <TechnologyTooltip tech={tech} />
    </TooltipProvider>,
  );

describe('TechnologyTooltip', () => {
  it('shows the detected version next to the name', () => {
    renderChip({ name: 'Nginx', version: '1.14.1' });
    expect(screen.getByText('Nginx 1.14.1')).toBeInTheDocument();
  });

  it('shows only the name when no version was detected', () => {
    renderChip({ name: 'Nginx' });
    expect(screen.getByText('Nginx')).toBeInTheDocument();
  });
});
