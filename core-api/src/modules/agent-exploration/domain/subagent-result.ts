/**
 * What a subagent run handed back, normalized for the graph. Defined here, not
 * imported from the agents module, which maps its own `SubagentOutput` onto it.
 * Asset ids are the ones the run named; the service keeps only those it may anchor.
 */
export type RunOutcome = 'done' | 'partial' | 'blocked' | 'failed';

export interface ResultFact {
  /** Stable key such as `host:api.example.com`; two facts with one key are one fact */
  key?: string;
  value: string;
  assetIds?: string[];
}

export interface ResultCandidate {
  title: string;
  severity?: string;
  evidence?: string;
  assetIds?: string[];
  /** Short vulnerability class, for example a CWE */
  class?: string;
  location?: string;
  /** Steps or requests that reproduce it */
  replay?: string;
  /** Stored tool outputs the evidence cites */
  toolCallIds?: string[];
}

export type VerdictStatus = 'confirmed' | 'ruled_out' | 'inconclusive';

/** A verifier's conclusion about one candidate */
export interface ResultVerdict {
  candidateId: string;
  status: VerdictStatus;
  evidence: string;
}

export interface SubagentResultInput {
  outcome: RunOutcome;
  summary: string;
  /** Name of the specialist that ran, kept on the Result for whoever reads the graph */
  specialist?: string;
  /** What the run was asked to do */
  objective?: string;
  facts: ResultFact[];
  candidates: ResultCandidate[];
  openQuestions: string[];
  /**
   * Set by a verification run. `recordRunResult` ignores it: the caller
   * passes it to `applyVerdict` once the Result is recorded.
   */
  verdict?: ResultVerdict;
}

/** How a run relates to the rest of the graph */
export interface RunLinks {
  /** Nodes the run was launched from; none valid means the goal stands in */
  parentNodeIds: string[];
  /** Earlier runs whose results led to this one (`after` and `from`) */
  upstreamSubagentIds: string[];
}

export interface VerdictContent {
  status: VerdictStatus;
  evidence: string;
}
