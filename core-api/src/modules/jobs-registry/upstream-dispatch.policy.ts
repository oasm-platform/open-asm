import { WorkerType } from '@/common/enums/enum';
import type { WorkerInstance } from '@/modules/workers/entities/worker.entity';

type RoutingWorker = Pick<
  WorkerInstance,
  'type' | 'upstreamProxyCapable' | 'encryptionPublicKey'
>;

export const NO_ELIGIBLE_WORKER =
  'This workspace has upstream proxies enabled; no eligible worker';

/** What dispatch knows about a job when deciding upstream routing. */
export interface UpstreamJob {
  /** Not a connector image: runs on the worker host, outside its egress proxy. */
  isBuiltIn: boolean;
  toolName: string;
  /** Connector manifest `egress: direct`: bypasses the worker egress proxy. */
  directEgress: boolean;
}

/**
 * Whether `worker` can send a job's traffic through workspace upstream
 * proxies. Provider workers run their tool themselves, and the proxy
 * credentials can only travel sealed, so a worker without a key cannot.
 */
export function canRouteUpstream(worker: RoutingWorker): boolean {
  if (worker.type === WorkerType.PROVIDER) return false;
  if (!worker.encryptionPublicKey) return false;
  return worker.upstreamProxyCapable === true;
}

/**
 * Why `job` may not be dispatched to `worker` while its workspace has
 * enabled upstream proxies, or null when it may. Fail closed: a job that
 * would bypass the proxies is failed, never run direct.
 */
export function upstreamDispatchDenial(
  worker: RoutingWorker,
  job: UpstreamJob,
  proxiesEnabled: boolean,
): string | null {
  if (!proxiesEnabled) return null;
  if (job.isBuiltIn || job.directEgress) {
    return `${job.toolName} cannot run through upstream proxies, which are enabled in this workspace`;
  }
  if (!canRouteUpstream(worker)) return NO_ELIGIBLE_WORKER;
  return null;
}
