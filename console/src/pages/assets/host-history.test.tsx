import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import HostHistory from './host-history';

const granted = vi.hoisted(() => ({ permissions: [] as string[] }));
const hasPermission = (permission: string) => granted.permissions.includes(permission);
vi.mock('@/hooks/usePermission', () => ({ usePermission: () => ({ hasPermission }) }));
vi.mock('@tanstack/react-router', () => ({
  getRouteApi: () => ({ useParams: () => ({ id: 'host' }), useSearch: () => ({ host: 'shop.example.com' }) }),
}));
vi.mock('./components/asset-history', () => ({ AssetHistory: () => <div>timeline</div> }));
vi.mock('@/components/common/page', () => ({
  default: ({ permission, children }: { permission: string; children: ReactNode }) =>
    hasPermission(permission) ? children : <div>no access</div>,
}));

describe('HostHistory', () => {
  it('shows the timeline only with every permission its API asks for', () => {
    granted.permissions = ['asset.read', 'workspace.read'];
    const { rerender } = render(<HostHistory />);
    expect(screen.getByText('no access')).toBeInTheDocument();

    granted.permissions = ['asset.read', 'vulnerability.read', 'workspace.read'];
    rerender(<HostHistory />);
    expect(screen.getByText('timeline')).toBeInTheDocument();
  });
});
