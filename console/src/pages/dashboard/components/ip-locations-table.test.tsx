import { describe, expect, it } from 'vitest';
import { renderWithProviders, screen, waitFor } from '@/test/utils';
import IpLocationsTable from './ip-locations-table';

describe('IpLocationsTable', () => {
  it('links each country to the IP tab filtered by that country', async () => {
    renderWithProviders(
      <IpLocationsTable
        data={[
          { countryCode: 'VN', country: 'Vietnam', ipCount: 12 },
          { countryCode: 'US', country: 'United States', ipCount: 3 },
        ]}
        totalIps={15}
      />,
    );

    await waitFor(() => expect(screen.getAllByRole('link').length).toBeGreaterThan(0));
    const link = screen.getAllByRole('link').find((a) => a.textContent === 'Vietnam');
    // The router JSON-encodes the string `where`, so quotes arrive backslash-escaped.
    const href = decodeURIComponent(link?.getAttribute('href') ?? '').replaceAll('\\', '');
    expect(href).toContain('/assets');
    expect(href).toContain('tab=ip');
    expect(href).toContain('"field":"country"');
    expect(href).toContain('"value":"VN"');
  });
});
