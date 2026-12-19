import type { Tool } from '../entities/tools.entity';

/**
 * Tools the worker runs on its host from a command template, parsed by
 * `parser`. None is left: subfinder, httpx, naabu and screenshot ship as
 * preinstalled connectors. The built-in path (tool sync, dispatch, result
 * parsing) is kept for a future host-side tool.
 */
export const builtInTools: Tool[] = [];
