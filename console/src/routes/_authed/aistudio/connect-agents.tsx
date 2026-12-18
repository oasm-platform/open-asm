import { createFileRoute } from '@tanstack/react-router';
import AgentConnectAgentsPage from '@/pages/agents/connect-agents';

export const Route = createFileRoute('/_authed/aistudio/connect-agents')({
  component: AgentConnectAgentsPage,
});
