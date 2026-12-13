import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { ColumnDef } from '@tanstack/react-table';
import type { GetIpAssetsDTO } from '@/services/apis/gen/queries';
import { ipAssetsColumn } from './ip-assets-column';

const countryCell = (row: GetIpAssetsDTO) => {
  const col = ipAssetsColumn.find((c) => c.id === 'country') as ColumnDef<GetIpAssetsDTO> & {
    cell: (ctx: { row: { original: GetIpAssetsDTO } }) => React.ReactNode;
  };
  return col.cell({ row: { original: row } });
};

describe('ip assets country column', () => {
  it('says the location is being resolved when the IP has no geo data and was never looked up', () => {
    render(<>{countryCell({ ip: '8.8.8.8', assetCount: 1, geoIp: null })}</>);
    expect(screen.getByText('Resolving…')).toBeInTheDocument();
  });

  it('shows a dash for an IP that was looked up but has no location', () => {
    render(
      <>{countryCell({ ip: '10.0.0.1', assetCount: 1, geoIp: null, geoUpdatedAt: '2026-12-01T00:00:00Z' })}</>,
    );
    expect(screen.getByText('-')).toBeInTheDocument();
  });
});
