import type { Tool } from '../entities/tools.entity';

/**
 * Tools the worker runs on its host from a command template, parsed by
 * `parser`. None is left: subfinder, httpx, naabu and screenshot ship as
 * preinstalled connectors.
 *
 * shortcut: the built-in dispatch and result-parsing path is unreachable
 * (this list is empty and the worker refuses a job without an image), but
 * still wired through tool sync, jobs-registry and workspace-proxies.
 * Removing it is a follow-up.
 */
export const builtInTools: Tool[] = [];
