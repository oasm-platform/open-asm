import { renderWithProviders, screen } from '@/test/utils';
import { setLanguage } from '@/utils/languageState';
import { afterEach, describe, expect, it } from 'vitest';
import { RelativeTime } from './relative-time';

const twoHoursAgo = () => new Date(Date.now() - 2 * 3600_000).toISOString();

describe('RelativeTime', () => {
  afterEach(() => setLanguage('en'));

  it('says how long ago in the UI language', async () => {
    setLanguage('vi');
    renderWithProviders(<RelativeTime value={twoHoursAgo()} />);
    expect(await screen.findByText('khoảng 2 giờ trước')).toBeInTheDocument();
  });

  it('shows a dash for a date it cannot read', async () => {
    renderWithProviders(<RelativeTime value="not a date" />);
    expect(await screen.findByText('—')).toBeInTheDocument();
  });
});
