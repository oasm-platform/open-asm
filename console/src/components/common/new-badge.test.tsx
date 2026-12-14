import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { resolveDictText } from '@/lib/i18n-dictionary';
import { NEW_TONE, NewBadge } from './new-badge';

// The shipped Russian text: plural forms are picked per CLDR rules (one / few / many), not just "other".
const ruFiles = import.meta.glob<Record<string, string>>('../../../../core-api/src/i18n/ru/{components,assets}.json', { eager: true, import: 'default' });
const ru = Object.fromEntries(Object.entries(ruFiles).map(([file, table]) => [file.replace(/^.*\/(.+)\.json$/, '$1'), table]));

describe('NewBadge', () => {
  it('shows "New" for an item that is new', () => {
    const { container } = render(<NewBadge isNew />);
    expect(container.textContent).toBe('New');
  });

  it('counts the new part of an aggregate that is only partly new', () => {
    expect(render(<NewBadge count={2} />).container.textContent).toBe('+2 new');
    // A fully new item says "New", not a count.
    expect(render(<NewBadge isNew count={2} />).container.textContent).toBe(
      'New',
    );
  });

  it('renders nothing otherwise, including rows from before tracking', () => {
    expect(render(<NewBadge isNew={false} />).container.innerHTML).toBe('');
    expect(render(<NewBadge count={0} />).container.innerHTML).toBe('');
    expect(render(<NewBadge />).container.innerHTML).toBe('');
  });

  it('names the badge by its label and gives the title as the description, so it is announced once', () => {
    render(<NewBadge isNew title="Found by the latest finished scan" />);
    const badge = screen.getByRole('img');
    expect(badge).toHaveAttribute('title', 'Found by the latest finished scan');
    expect(badge).toHaveAttribute('aria-label', 'New');
    expect(badge).toHaveAccessibleName('New');
    expect(badge).toHaveAccessibleDescription('Found by the latest finished scan');
  });

  it('does the same for a partial count', () => {
    render(<NewBadge count={2} title="2 of its services were found by the latest finished scan" />);
    const badge = screen.getByRole('img');
    expect(badge).toHaveAccessibleName('+2 new');
    expect(badge).toHaveAccessibleDescription('2 of its services were found by the latest finished scan');
  });

  it('falls back to the visible label as its accessible name', () => {
    render(<NewBadge count={3} />);
    const badge = screen.getByRole('img', { name: '+3 new' });
    expect(badge).not.toHaveAttribute('title');
    expect(badge).toHaveAccessibleDescription('');
  });

  it('never shrinks or wraps and centres itself beside long text', () => {
    render(<NewBadge isNew />);
    const badge = screen.getByRole('img', { name: 'New' });
    expect(badge).toHaveClass(
      'shrink-0',
      'whitespace-nowrap',
      'self-center',
      'uppercase',
      'h-4',
      'text-[10px]',
    );
    // The tone survives class merging next to the size classes.
    for (const cls of NEW_TONE.split(' ')) {
      expect(badge.className).toContain(cls);
    }
  });

  it('supports a larger size and extra classes', () => {
    render(<NewBadge isNew size="md" className="ml-auto" />);
    const badge = screen.getByRole('img', { name: 'New' });
    expect(badge).toHaveClass('h-5', 'text-[11px]', 'ml-auto');
    expect(badge).not.toHaveClass('h-4');
  });
});

describe('NewBadge text in Russian', () => {
  const count = (n: number) => resolveDictText(ru, 'components.newBadge.count', { count: n }, 'ru');
  const partial = (n: number) => resolveDictText(ru, 'assets.newBadge.partialTitle', { count: n }, 'ru');

  it('has a form for each plural category of the count', () => {
    expect([1, 2, 5, 11, 21, 22, 25].map(count)).toEqual(['+1 новый', '+2 новых', '+5 новых', '+11 новых', '+21 новый', '+22 новых', '+25 новых']);
    expect(ru.components['newBadge.count.few']).toBeDefined();
    expect(ru.components['newBadge.count.many']).toBeDefined();
  });

  it('has the few and many forms of the explanation too', () => {
    expect(ru.assets['newBadge.partialTitle.few']).toBeDefined();
    expect(ru.assets['newBadge.partialTitle.many']).toBeDefined();
    expect(partial(1)).toBe('1 из его сервисов найден последним завершённым сканированием');
    expect(partial(3)).toBe('3 из его сервисов найдены последним завершённым сканированием');
  });
});
