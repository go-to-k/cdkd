import { AsyncLocalStorage } from 'node:async_hooks';

/** Physical ids and identity tokens only, never a property value. */
export interface CreatedResourceReport {
  readonly physicalId: string;
  readonly createdResourceIdentity?: string;
}

export interface AcceptedCreateRequest {
  readonly requestToken: string;
  readonly acceptedAt?: number;
}

export class CreatedResourceSink {
  readonly logicalId: string;
  readonly resourceType: string;
  readonly nameGeneration: number | undefined;
  private readonly reports: CreatedResourceReport[] = [];
  /** The latest Cloud Control create request AWS accepted. */
  request: AcceptedCreateRequest | undefined;

  constructor(logicalId: string, resourceType: string, nameGeneration?: number) {
    this.logicalId = logicalId;
    this.resourceType = resourceType;
    this.nameGeneration = nameGeneration;
  }

  get report(): CreatedResourceReport | undefined {
    return this.reports.at(-1);
  }

  /** @internal */
  record(report: CreatedResourceReport): void {
    this.reports.push(report);
  }

  /** @internal */
  clear(): void {
    this.reports.length = 0;
    this.request = undefined;
  }

  /** @internal Every report of `physicalId`: that resource is gone. */
  retract(physicalId: string): void {
    for (let i = this.reports.length - 1; i >= 0; i--) {
      if (this.reports[i]!.physicalId === physicalId) this.reports.splice(i, 1);
    }
  }
}

const storage = new AsyncLocalStorage<CreatedResourceSink>();

export function collectCreatedResources<T>(
  sink: CreatedResourceSink,
  fn: () => Promise<T>
): Promise<T> {
  return storage.run(sink, fn);
}

/** Call once the resource is written to state, or a later failure also journals it as an orphan. */
export function clearCreatedReport(): void {
  storage.getStore()?.clear();
}

function anchoredSink(
  ownerLogicalId: string,
  resourceType: string
): CreatedResourceSink | undefined {
  const sink = storage.getStore();
  return sink !== undefined &&
    sink.logicalId === ownerLogicalId &&
    sink.resourceType === resourceType
    ? sink
    : undefined;
}

/**
 * Call right after the create returns and BEFORE any wait; never for a resource the create adopted
 * or found already held.
 */
export function reportCreatedResource(
  ownerLogicalId: string,
  resourceType: string,
  physicalId: string,
  createdResourceIdentity?: string
): void {
  try {
    if (typeof physicalId !== 'string' || physicalId === '') return;
    anchoredSink(ownerLogicalId, resourceType)?.record({
      physicalId,
      ...(typeof createdResourceIdentity === 'string' &&
        createdResourceIdentity !== '' && { createdResourceIdentity }),
    });
  } catch {
    // Unreportable: only the recovery is lost.
  }
}

/** Call once Cloud Control accepts the create: until its wait ends the token is the only trace. */
export function reportCreateRequest(
  ownerLogicalId: string,
  resourceType: string,
  request: AcceptedCreateRequest
): void {
  const sink = anchoredSink(ownerLogicalId, resourceType);
  if (sink !== undefined) sink.request = request;
}

/**
 * Callers must still compare createdResourceIdentity with the live resource: the name alone proves
 * nothing.
 */
export function reportedCreatedResource(
  ownerLogicalId: string,
  resourceType: string
): CreatedResourceReport | undefined {
  try {
    return anchoredSink(ownerLogicalId, resourceType)?.report;
  } catch {
    return undefined;
  }
}

export function retractCreatedResource(
  ownerLogicalId: string,
  resourceType: string,
  physicalId: string
): void {
  try {
    anchoredSink(ownerLogicalId, resourceType)?.retract(physicalId);
  } catch {
    // Nothing to withdraw.
  }
}
