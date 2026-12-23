import type { DagBuilder } from '../../../analyzer/dag-builder.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../types/state.js';
import type { phaseScopeForStack } from '../../../utils/phase-timings.js';
import type { DeployEngine, ProvisionCounts } from '../../deploy-engine.js';
import type { FailureToDiagnose } from '../../diagnosis/target.js';
import type { CompletedOperation, FailedOperation } from '../../rollback-executor.js';
import type { InFlightWrite } from '../../stack-records-scope.js';
import type { ReportedCreateToSettle } from './helpers.js';
import type { CreatedResourceSink } from '../../../provisioning/created-resource-sink.js';

export interface DeployRun {
  readonly engine: DeployEngine;
  readonly template: CloudFormationTemplate;
  readonly currentState: StackState;
  readonly changes: Map<string, ResourceChange>;
  readonly dag: ReturnType<DagBuilder['buildGraph']>;
  readonly stackName: string;
  readonly parameterValues: Record<string, unknown> | undefined;
  readonly conditions: Record<string, boolean> | undefined;
  readonly progress: { current: number; total: number } | undefined;
  readonly newResources: Record<string, ResourceState>;
  readonly actualCounts: ProvisionCounts;
  readonly completedOperations: CompletedOperation[];
  readonly failedOperations: FailedOperation[];
  readonly failuresToDiagnose: FailureToDiagnose[];
  readonly reportedCreatesToSettle: ReportedCreateToSettle[];
  readonly phaseScope: ReturnType<typeof phaseScopeForStack>;
  readonly saveStateAfterResource: (logicalId: string) => void;
  readonly deleteChanges: Set<string>;
  readonly startedUpdates: Set<string>;
  readonly settledUpdates: Set<string>;
  readonly inFlightWrites: Map<string, { write: InFlightWrite; settle: (ok: boolean) => void }>;
  readonly inFlightCreatedSinks: Map<string, CreatedResourceSink>;
}
