import Page from '@/components/common/page';
import { useT } from '@/lib/i18n-dictionary';
import McpConnect from '@/pages/settings/components/mcp-connect';

/** Connect external MCP clients (VS Code, Cursor, Claude, ...) to the platform. */
export default function AgentConnectAgentsPage() {
  const t = useT();

  return (
    <Page
      title={t('shell.aiStudio.connectAgents')}
      description={t('settings.tabs.mcp.description')}
      // max-md:pt-10 clears the sidebar trigger floating at the top-left
      className="mx-auto w-full max-w-4xl max-md:pt-10"
      permission="apikey.write"
    >
      <div className="pb-6">
        <McpConnect />
      </div>
    </Page>
  );
}
