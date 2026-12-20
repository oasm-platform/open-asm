import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import CreateVulnerability from '@/pages/vulnerabilities/create-vulnerability';

// Opened from an asset row: the asset comes pre-picked (`host` is its dropdown label).
const createVulnerabilitySearchSchema = z.object({
  assetId: z.string().uuid().optional().catch(undefined),
  host: z.string().max(2048).optional().catch(undefined),
});

export const Route = createFileRoute('/_authed/vulnerabilities/create')({
  validateSearch: createVulnerabilitySearchSchema,
  component: () => <CreateVulnerability />,
});
