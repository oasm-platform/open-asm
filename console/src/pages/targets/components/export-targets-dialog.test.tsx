import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ExportTargetsDialog } from './export-targets-dialog';

const { exportTargets } = vi.hoisted(() => ({ exportTargets: vi.fn() }));

vi.mock('@/services/apis/gen/queries', () => ({
  TargetExportFormat: { csv: 'csv', json: 'json', txt: 'txt' },
  TargetExportField: { value: 'value', type: 'type', projects: 'projects' },
  targetsControllerExportTargetsToCSV: exportTargets,
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const openDialog = (filters = {}) => {
  render(<ExportTargetsDialog filters={filters} total={2} />);
  fireEvent.click(screen.getByRole('button', { name: 'Export' }));
};
const submit = () => {
  fireEvent.click(screen.getByRole('button', { name: 'Export' }));
  return waitFor(() => expect(exportTargets).toHaveBeenCalledTimes(1));
};
const pickFormat = (name: string) =>
  fireEvent.click(screen.getByRole('radio', { name }));

describe('ExportTargetsDialog', () => {
  beforeEach(() => {
    exportTargets.mockReset().mockResolvedValue(new Blob(['x']));
    URL.createObjectURL = vi.fn(() => 'blob:x');
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  });

  it('exports every field as CSV with the filters of the list', async () => {
    openDialog({ type: 'DOMAIN', stale: undefined });
    await submit();

    expect(exportTargets).toHaveBeenCalledWith(
      {
        type: 'DOMAIN',
        stale: undefined,
        format: 'csv',
        fields: ['value', 'type', 'projects'],
      },
      { responseType: 'blob' },
    );
  });

  it('offers the formats as one labelled choice', () => {
    openDialog();

    expect(screen.getByRole('radiogroup', { name: 'Format' })).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'CSV' })).toBeChecked();
    expect(screen.queryByRole('tab')).toBeNull();
  });

  it('leaves the filters out once they are switched off', async () => {
    openDialog({ type: 'DOMAIN' });
    fireEvent.click(screen.getByRole('switch'));
    await submit();

    expect(exportTargets.mock.calls[0][0]).not.toHaveProperty('type');
  });

  it('offers the filter switch only when a filter is set', () => {
    openDialog({ value: '', type: undefined });
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('keeps the column order when a field is unticked and ticked again', async () => {
    openDialog();
    fireEvent.click(screen.getByRole('checkbox', { name: 'projects' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'value' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'value' }));
    pickFormat('JSON');
    await submit();

    expect(exportTargets.mock.calls[0][0]).toEqual({
      format: 'json',
      fields: ['value', 'type'],
    });
  });

  it('asks for no fields in the plain list', async () => {
    openDialog();
    pickFormat('List');
    expect(screen.queryByRole('checkbox')).toBeNull();
    await submit();

    expect(exportTargets.mock.calls[0][0]).toEqual({ format: 'txt' });
  });

  it('cannot export without a field', () => {
    openDialog();
    fireEvent.click(screen.getByRole('button', { name: 'Select none' }));
    expect(screen.getByRole('button', { name: 'Export' })).toBeDisabled();
  });
});
