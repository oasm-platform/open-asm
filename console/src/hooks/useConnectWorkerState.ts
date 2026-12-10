import createState from './createState';

/**
 * Which kind of worker the dialog connects: one of the selected workspace,
 * or a global worker (admins, from /admin/workers).
 */
export type ConnectWorkerScope = 'workspace' | 'cloud';

interface ConnectWorkerState {
  isOpen: boolean;
  scope: ConnectWorkerScope;
  networkId?: string;
  /**
   * Called with the new worker's id once a worker joins with the key this
   * dialog issued — e.g. to resume the submit that opened the dialog.
   */
  onJoined?: (workerId: string) => void;
}

export const useConnectWorkerState = createState<ConnectWorkerState>(
  'connectWorker',
  { isOpen: false, scope: 'workspace', networkId: undefined, onJoined: undefined },
  {
    openDialog: (state, networkId, onJoined) => ({
      ...state,
      isOpen: true,
      scope: 'workspace',
      networkId: typeof networkId === 'string' ? networkId : undefined,
      onJoined:
        typeof onJoined === 'function'
          ? (onJoined as (workerId: string) => void)
          : undefined,
    }),
    openGlobalDialog: (state, onJoined) => ({
      ...state,
      isOpen: true,
      scope: 'cloud',
      // A global worker serves every workspace, so it joins no network.
      networkId: undefined,
      onJoined:
        typeof onJoined === 'function'
          ? (onJoined as (workerId: string) => void)
          : undefined,
    }),
    closeDialog: (state) => ({
      ...state,
      isOpen: false,
      scope: 'workspace',
      networkId: undefined,
      onJoined: undefined,
    }),
  },
);
