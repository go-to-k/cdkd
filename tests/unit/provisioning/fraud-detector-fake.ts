/**
 * An in-memory Fraud Detector with the refusals measured on AWS for go-to-k/cdkd#9003: what is in
 * use, what may not be removed, what upserts and what does not.
 */

type Row = Record<string, unknown>;

export const ACCOUNT_ID = '123456789012';
export const fraudArn = (rest: string): string =>
  `arn:aws:frauddetector:us-east-1:${ACCOUNT_ID}:${rest}`;

const refusal = (name: string, message: string): Error =>
  Object.assign(new Error(message), {
    name,
    $fault: 'client',
    $metadata: { httpStatusCode: 400 },
  });
const missing = (what: string): Error => refusal('ResourceNotFoundException', `${what} not found`);
const conflict = (what: string): Error => refusal('ConflictException', `${what} is in use`);
const invalid = (message: string): Error => refusal('ValidationException', message);

const list = (value: unknown): string[] => (value as string[] | undefined) ?? [];

type Rule = { ruleId: string; ruleVersion: string };

export class FakeFraudDetector {
  readonly entities = new Map<string, Row>();
  readonly detectors = new Map<string, Row>();
  readonly versions = new Map<string, Row>();
  readonly rules = new Map<string, Row>();
  readonly tags = new Map<string, Map<string, string>>();
  readonly calls: Array<{ name: string; input: Row }> = [];
  /** Called before each command: throw to fail it. */
  before: (name: string, input: Row) => void = () => {};
  /** One item a page, to show that every page is read. */
  paged = false;
  private clock = Date.parse('2026-12-23T10:00:00.000Z');
  /** Milliseconds between two writes. */
  step = 1000;

  private now(): string {
    this.clock += this.step;
    return new Date(this.clock).toISOString();
  }

  sent(name: string): Row[] {
    return this.calls.filter((c) => c.name === name).map((c) => c.input);
  }

  writes(): string[] {
    return this.calls.map((c) => c.name).filter((name) => !/^(Get|Describe|List)/.test(name));
  }

  tagsOf(key: string): Record<string, string> {
    return Object.fromEntries(this.tags.get(fraudArn(key)) ?? []);
  }

  private tag(key: string, tags: unknown): void {
    const held = this.tags.get(fraudArn(key)) ?? new Map<string, string>();
    for (const { key: k, value } of (tags as Array<{ key: string; value: string }>) ?? []) {
      held.set(k, value);
    }
    this.tags.set(fraudArn(key), held);
  }

  private put(key: string, name: string, fields: Row, tags: unknown): void {
    const held = this.entities.get(key);
    const now = this.now();
    this.entities.set(key, {
      name,
      arn: fraudArn(key),
      ...fields,
      createdTime: held?.['createdTime'] ?? now,
      // Measured: the two can differ by 1 ms on a new one.
      lastUpdatedTime: held === undefined ? new Date(this.clock - 1).toISOString() : now,
    });
    // A put of an entity that exists ignores its tags.
    if (held === undefined) this.tag(key, tags);
  }

  private page(rows: Row[], field: string, input: Row, more: Row = {}): Row {
    if (!this.paged) return { ...more, [field]: rows };
    const at = Number(input['nextToken'] ?? 0);
    const next = at + 1 < rows.length ? { nextToken: String(at + 1) } : {};
    return { ...more, [field]: rows.slice(at, at + 1), ...next };
  }

  private get(kind: string, field: string, input: Row): Row {
    if (!/^[\w.-]+$/.test(String(input['name']))) throw invalid("Field 'name' must match the regex");
    const row = this.entities.get(`${kind}/${input['name']}`);
    if (row === undefined) throw missing(String(input['name']));
    return { [field]: [{ ...row }] };
  }

  private drop(kind: string, name: unknown, inUse: boolean): Row {
    if (inUse) throw conflict(`${kind} ${String(name)}`);
    this.entities.delete(`${kind}/${String(name)}`);
    this.tags.delete(fraudArn(`${kind}/${String(name)}`));
    return {};
  }

  private eventTypeUses(member: string, name: unknown): boolean {
    return [...this.entities].some(
      ([key, row]) => key.startsWith('event-type/') && list(row[member]).includes(String(name))
    );
  }

  private versionsOf(id: unknown): Row[] {
    return [...this.versions.values()].filter((v) => v['detectorId'] === id);
  }

  private rulesOf(id: unknown): Row[] {
    return [...this.rules.values()].filter((r) => r['detectorId'] === id);
  }

  private addRule(detectorId: string, ruleId: string, ruleVersion: string, input: Row): Row {
    const detector = this.detectors.get(detectorId);
    if (detector === undefined) throw missing(detectorId);
    const eventType = this.entities.get(`event-type/${String(detector['eventTypeName'])}`);
    for (const [, name] of String(input['expression']).matchAll(/\$(\w+)/g)) {
      if (!list(eventType?.['eventVariables']).includes(name!)) {
        throw invalid(`Request contains variables [${name}] not present in the eventType`);
      }
    }
    for (const outcome of list(input['outcomes'])) {
      if (!this.entities.has(`outcome/${outcome}`)) throw missing(outcome);
    }
    const key = `rule/${detectorId}/${ruleId}/${ruleVersion}`;
    this.rules.set(key, {
      detectorId,
      ruleId,
      ruleVersion,
      arn: fraudArn(key),
      expression: input['expression'],
      language: input['language'],
      outcomes: input['outcomes'],
      ...(input['description'] !== undefined && { description: input['description'] }),
    });
    this.tag(key, input['tags']);
    return { rule: { detectorId, ruleId, ruleVersion } };
  }

  send(name: string, input: Row): Row {
    this.calls.push({ name, input: structuredClone(input) });
    this.before(name, input);
    const entityName = String(input['name']);
    const detectorId = String(input['detectorId']);
    const described = input['description'] === undefined ? {} : { description: input['description'] };
    switch (name.replace(/Command$/, '')) {
      case 'GetVariables':
        return this.get('variable', 'variables', input);
      case 'GetLabels':
        return this.get('label', 'labels', input);
      case 'GetEntityTypes':
        return this.get('entity-type', 'entityTypes', input);
      case 'GetOutcomes':
        return this.get('outcome', 'outcomes', input);
      case 'GetEventTypes':
        return this.get('event-type', 'eventTypes', input);
      case 'CreateVariable': {
        const key = `variable/${entityName}`;
        if (this.entities.has(key)) throw invalid(`${entityName} already exists`);
        const { name: _name, tags, ...fields } = input;
        this.put(key, entityName, fields, tags);
        return {};
      }
      case 'UpdateVariable': {
        const key = `variable/${entityName}`;
        const held = this.entities.get(key);
        if (held === undefined) throw missing(entityName);
        this.put(key, entityName, { ...held, ...input }, undefined);
        return {};
      }
      case 'PutLabel':
        this.put(`label/${entityName}`, entityName, described, input['tags']);
        return {};
      case 'PutEntityType':
        this.put(`entity-type/${entityName}`, entityName, described, input['tags']);
        return {};
      case 'PutOutcome':
        this.put(`outcome/${entityName}`, entityName, described, input['tags']);
        return {};
      case 'PutEventType': {
        const key = `event-type/${entityName}`;
        const held = this.entities.get(key);
        for (const field of ['eventVariables', 'labels', 'entityTypes']) {
          if (list(held?.[field]).some((n) => !list(input[field]).includes(n))) {
            throw invalid(`Removing existing entries in the field '${field}' is not allowed`);
          }
        }
        this.put(
          key,
          entityName,
          {
            eventVariables: input['eventVariables'],
            labels: input['labels'],
            entityTypes: input['entityTypes'],
            eventIngestion: input['eventIngestion'] ?? held?.['eventIngestion'] ?? 'ENABLED',
            eventOrchestration: input['eventOrchestration'] ??
              held?.['eventOrchestration'] ?? { eventBridgeEnabled: false },
            ...described,
          },
          input['tags']
        );
        return {};
      }
      case 'DeleteVariable':
        return this.drop('variable', entityName, this.eventTypeUses('eventVariables', entityName));
      case 'DeleteLabel':
        return this.drop('label', entityName, this.eventTypeUses('labels', entityName));
      case 'DeleteEntityType':
        return this.drop('entity-type', entityName, this.eventTypeUses('entityTypes', entityName));
      case 'DeleteOutcome':
        return this.drop(
          'outcome',
          entityName,
          [...this.rules.values()].some((r) => list(r['outcomes']).includes(entityName))
        );
      case 'DeleteEventType':
        return this.drop(
          'event-type',
          entityName,
          [...this.detectors.values()].some((d) => d['eventTypeName'] === entityName)
        );
      case 'PutDetector': {
        const held = this.detectors.get(detectorId);
        const now = this.now();
        if (held !== undefined && held['eventTypeName'] !== input['eventTypeName']) {
          throw invalid('EventTypeName update not allowed');
        }
        const key = `detector/${detectorId}`;
        this.detectors.set(detectorId, {
          detectorId,
          eventTypeName: input['eventTypeName'],
          arn: fraudArn(key),
          ...described,
          createdTime: held?.['createdTime'] ?? now,
          lastUpdatedTime: held === undefined ? new Date(this.clock - 1).toISOString() : now,
        });
        if (held === undefined) this.tag(key, input['tags']);
        return {};
      }
      case 'GetDetectors': {
        if (!/^[\w.-]+$/.test(detectorId)) throw invalid("Field 'detectorId' must match the regex");
        const row = this.detectors.get(detectorId);
        if (row === undefined) throw missing(detectorId);
        return { detectors: [{ ...row }] };
      }
      case 'DescribeDetector':
        if (!this.detectors.has(detectorId)) throw missing(detectorId);
        return this.page(
          this.versionsOf(detectorId).map((v) => ({
            detectorVersionId: v['detectorVersionId'],
            status: v['status'],
          })),
          'detectorVersionSummaries',
          input,
          { detectorId }
        );
      case 'DeleteDetector':
        if (this.versionsOf(detectorId).length > 0 || this.rulesOf(detectorId).length > 0) {
          throw conflict(detectorId);
        }
        this.detectors.delete(detectorId);
        return {};
      case 'GetRules':
        return this.page(this.rulesOf(detectorId).map((r) => ({ ...r })), 'ruleDetails', input);
      case 'CreateRule':
        if (this.rulesOf(detectorId).some((r) => r['ruleId'] === input['ruleId'])) {
          throw invalid('Rule already exists');
        }
        return this.addRule(detectorId, String(input['ruleId']), '1', input);
      case 'UpdateRuleVersion': {
        const rule = input['rule'] as Rule & { detectorId: string };
        const latest = Math.max(
          ...this.rulesOf(rule.detectorId)
            .filter((r) => r['ruleId'] === rule.ruleId)
            .map((r) => Number(r['ruleVersion']))
        );
        if (Number(rule.ruleVersion) !== latest) throw invalid('not the most recent version');
        return this.addRule(rule.detectorId, rule.ruleId, String(latest + 1), input);
      }
      case 'DeleteRule': {
        const rule = input['rule'] as Rule & { detectorId: string };
        const used = this.versionsOf(rule.detectorId).some((v) =>
          (v['rules'] as Rule[]).some(
            (r) => r.ruleId === rule.ruleId && r.ruleVersion === rule.ruleVersion
          )
        );
        if (used) throw conflict(rule.ruleId);
        this.rules.delete(`rule/${rule.detectorId}/${rule.ruleId}/${rule.ruleVersion}`);
        return {};
      }
      case 'CreateDetectorVersion': {
        for (const r of input['rules'] as Rule[]) {
          if (!this.rules.has(`rule/${detectorId}/${r.ruleId}/${r.ruleVersion}`)) {
            throw missing(r.ruleId);
          }
        }
        const ids = this.versionsOf(detectorId).map((v) => Number(v['detectorVersionId']));
        const id = String(Math.max(0, ...ids) + 1);
        const key = `detector-version/${detectorId}/${id}`;
        const { tags, ...fields } = input;
        this.versions.set(key, {
          ...fields,
          detectorVersionId: id,
          status: 'DRAFT',
          arn: fraudArn(key),
        });
        this.tag(key, tags);
        return { detectorId, detectorVersionId: id, status: 'DRAFT' };
      }
      case 'GetDetectorVersion': {
        const row = this.versions.get(
          `detector-version/${detectorId}/${String(input['detectorVersionId'])}`
        );
        if (row === undefined) throw missing('detector version');
        return { ...row };
      }
      case 'UpdateDetectorVersionStatus': {
        const key = `detector-version/${detectorId}/${String(input['detectorVersionId'])}`;
        const row = this.versions.get(key);
        if (row === undefined) throw missing('detector version');
        if (input['status'] === 'ACTIVE') {
          for (const other of this.versionsOf(detectorId)) {
            if (other['status'] === 'ACTIVE') other['status'] = 'INACTIVE';
          }
        }
        row['status'] = input['status'];
        return {};
      }
      case 'DeleteDetectorVersion': {
        const key = `detector-version/${detectorId}/${String(input['detectorVersionId'])}`;
        if (this.versions.get(key)?.['status'] === 'ACTIVE') {
          throw conflict('an ACTIVE detector version');
        }
        this.versions.delete(key);
        return {};
      }
      case 'ListTagsForResource':
        return {
          tags: [...(this.tags.get(String(input['resourceARN'])) ?? [])].map(([key, value]) => ({
            key,
            value,
          })),
        };
      case 'TagResource':
        this.tag(String(input['resourceARN']).split(':').slice(5).join(':'), input['tags']);
        return {};
      case 'UntagResource':
        for (const key of list(input['tagKeys'])) {
          this.tags.get(String(input['resourceARN']))?.delete(key);
        }
        return {};
      default:
        throw new Error(`the fake has no ${name}`);
    }
  }
}
