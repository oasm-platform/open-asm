import { useT } from '@/lib/i18n-dictionary';
import { SidebarInset, SidebarProvider } from '@/components/ui/sidebar';
import { settingsTabGroups } from '@/pages/settings/settings';
import type { JSX, ReactNode } from 'react';
import { HeaderBar } from './header-bar';
import { AppSidebar, type NavGroup } from './menu-bar';

interface SettingsLayoutProps {
  children: ReactNode;
}

export default function SettingsLayout({
  children,
}: SettingsLayoutProps): JSX.Element {
  const t = useT();
  // Settings tab groups in the shape the shared sidebar expects, rebuilt each
  // render (useT re-renders on a language switch): the getters translate when read.
  // Permission/role filtering is done by AppSidebar.
  const settingsMenu: NavGroup[] = settingsTabGroups.map((group) => ({
    title: group.name,
    url: '#',
    roles: group.roles,
    items: group.tabs.map((tab) => ({
      title: tab.label,
      icon: tab.icon,
      url: tab.path,
      permission: tab.permission,
    })),
  }));
  return (
    <SidebarProvider>
      <AppSidebar
        groups={settingsMenu}
        primary={false}
        title={t('shell.settings.title')}
        showSwitchWorkspace
      />
      {/* min-w-0: wide content (long template lines) scrolls inside its own
          box instead of widening the page past the viewport. */}
      <SidebarInset className="min-w-0">
        {/* Mobile keeps the header: it holds the only sidebar trigger there. */}
        <HeaderBar className="md:hidden" />
        {/* No header from md up: the page title keeps the full top padding. */}
        <main className="flex flex-1 flex-col gap-4 p-4 md:p-6 md:[--page-title-shift:-0.375rem]">
          {children}
        </main>
      </SidebarInset>
    </SidebarProvider>
  );
}
