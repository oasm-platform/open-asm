/**
 * The plan of a workspace, as the core sees it. The CE default has no plans; a
 * binding may replace it with one that asks a control plane.
 */
export type WorkspacePlanStatus = 'pending' | 'confirmed';

/** For display only. */
export interface WorkspacePlanSubscription {
  source: string;
  status: string;
  cancelAtPeriodEnd: boolean;
  currentPeriodEnd: Date | null;
}

export interface WorkspacePlanView {
  /** Null while no plan is known yet. */
  planCode: string | null;
  /** `pending` until the plan is confirmed. */
  status: WorkspacePlanStatus;
  /** What applies now. */
  features: Record<string, boolean>;
  limits: Record<string, number>;
  /** Start of the plan's monthly periods. */
  periodAnchor: Date;
  nextPlanCode: string | null;
  /** When the scheduled change applies; null without one. */
  nextEffectiveAt: Date | null;
  subscription: WorkspacePlanSubscription | null;
  /** Last time the plan was fetched; null if never. */
  syncedAt: Date | null;
}

export interface WorkspacePlanPort {
  /** False while there are no plans. */
  isEnabled(): boolean;
  /** Fetches the plan again, e.g. right after a payment. */
  refresh(workspaceId: string): Promise<WorkspacePlanView>;
}

export const WORKSPACE_PLAN_PORT = Symbol('WORKSPACE_PLAN_PORT');
