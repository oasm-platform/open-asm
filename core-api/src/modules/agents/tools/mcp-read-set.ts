/**
 * What the OASM MCP server (API key, no member) may read through the attack
 * surface query. The one source of that set: the query tool takes its MCP scope
 * from it, and `withMcpCeiling` (agents.tools.ts) requires the key to hold every
 * one of them before the tool is offered, so the gate and the query can never
 * disagree.
 */
export const MCP_FIXED_READ_SET = [
  'asset.read',
  'vulnerability.read',
  'target.read',
] as const;
