/**
 * go-to-k/cdkd#8832: once a state holding an access key's secret in the clear
 * (a record an older cdkd wrote) is loaded, no write the REAL `S3StateBackend`
 * or `ExportIndexStore` sends carries that secret, embedded or base64, by any
 * route: `saveState`, the rollback journal (`putRawObject`), a sidecar body,
 * `rewriteRawObjectIfUnchanged`, the exports index. A `physicalId` is kept.
 *
 * Every PutObject body the in-memory S3 receives is captured, so a writer
 * that bypassed the chokepoints shows up here as a body with the needle.
 */
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import { ExportIndexStore } from '../../../src/state/export-index-store.js';
import { resetCreateOnlyCredentialNeedles } from '../../../src/deployment/secret-redaction/create-only-credential-copies.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import { JournalS3, type Proc } from './_journal-s3.js';
import { parseOrThrow, tsFiles, walkNodes, type Node } from '../_choke-point-sites.js';

vi.mock('../../../src/utils/logger.js', () => {
  const l: Record<string, unknown> = {};
  Object.assign(l, {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => l,
  });
  return { getLogger: () => l };
});

vi.mock('../../../src/utils/aws-region-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/utils/aws-region-resolver.js')>()),
  resolveBucketRegion: vi.fn(async () => 'us-east-1'),
}));

// An obvious fake of an access key secret's length (40).
const SECRET = 'fake/unit-test/secret/value/0123456789AB';
const EMBED = `k=${SECRET}`;
const STACK = 'chokepoint-stack';
const REGION = 'us-east-1';

/** Every spelling a write must not carry: the value and its base64 at 3 alignments. */
function forbidden(): string[] {
  const out = [SECRET];
  for (let pad = 0; pad < 3; pad++) {
    const b64 = Buffer.from(`${'a'.repeat(pad)}${SECRET}`).toString('base64');
    // Drop the bytes the padding shares, keep the core.
    out.push(b64.slice(Math.ceil((8 * pad) / 6), Math.floor((8 * (pad + 40)) / 6)));
  }
  return out;
}

const legacyKey = (): ResourceState => ({
  physicalId: 'AKIAFAKEKEY',
  resourceType: 'AWS::IAM::AccessKey',
  properties: { UserName: 'u' },
  attributes: { SecretAccessKey: SECRET, Id: 'AKIAFAKEKEY' },
});

/** A reader record carrying the secret embedded, and its base64. */
const reader = (physicalId = 'arn:fake:param'): ResourceState => ({
  physicalId,
  resourceType: 'AWS::SSM::Parameter',
  properties: {
    Value: EMBED,
    UserData: Buffer.from(`#!/bin/sh\nexport ${EMBED}\n`).toString('base64'),
    Name: 'kept-name',
  },
  attributes: { Value: EMBED },
});

function legacyState(): StackState {
  return {
    version: 18,
    stackName: STACK,
    region: REGION,
    resources: { Key: legacyKey(), Reader: reader() },
    outputs: { Out: EMBED, Plain: 'plain' },
    lastModified: 1,
  } as unknown as StackState;
}

interface World {
  s3: JournalS3;
  client: S3Client;
  backend: S3StateBackend;
  puts: Array<{ key: string; body: string }>;
}

function world(): World {
  const s3 = new JournalS3(() => undefined);
  const proc: Proc = { id: 'p', dead: false, deletesFailed: 0 };
  const client = s3.clientFor(proc);
  const puts: Array<{ key: string; body: string }> = [];
  const send = client.send.bind(client) as (c: unknown) => Promise<unknown>;
  (client as unknown as { send: (c: unknown) => Promise<unknown> }).send = (command) => {
    if (command instanceof PutObjectCommand) {
      puts.push({ key: String(command.input.Key), body: String(command.input.Body) });
    }
    return send(command);
  };
  // One bucket name per world: the backend remembers its own writes per bucket + key.
  const backend = new S3StateBackend(client, {
    bucket: `chokepoint-${Math.random().toString(36).slice(2)}`,
    prefix: 'cdkd',
  });
  return { s3, client, backend, puts };
}

function seed(w: World, key: string, body: unknown): void {
  w.s3.objects.set(key, { body: JSON.stringify(body, null, 2), etag: 900, lastModified: 1 });
}

function expectNoNeedle(puts: ReadonlyArray<{ key: string; body: string }>): void {
  expect(puts.length).toBeGreaterThan(0);
  for (const { key, body } of puts) {
    for (const spelling of forbidden()) {
      expect({ key, leaked: body.includes(spelling) }).toEqual({ key, leaked: false });
    }
  }
}

async function loadLegacy(w: World): Promise<string | undefined> {
  seed(w, w.backend.getStateKey(STACK, REGION), legacyState());
  const loaded = await w.backend.getState(STACK, REGION);
  expect(loaded?.state?.resources['Key']?.attributes?.['SecretAccessKey']).toBe(SECRET);
  return loaded?.etag;
}

beforeEach(() => {
  resetCreateOnlyCredentialNeedles();
});

describe('state backend write chokepoints mask a loaded legacy credential (go-to-k/cdkd#8832)', () => {
  it('forbidden() spells the base64 cores the needle set masks', () => {
    // A self-check: the 3 cores differ and none is the value itself.
    const f = forbidden();
    expect(new Set(f).size).toBe(4);
    for (const core of f.slice(1)) expect(core.length).toBeGreaterThan(40);
  });

  it('saveState masks every copy in resources, orphans and superseded copies, keeps physicalId', async () => {
    const w = world();
    const etag = await loadLegacy(w);
    // The save holds no key record: the needle comes from the load alone.
    const next = {
      version: 18,
      stackName: STACK,
      region: REGION,
      resources: { Reader: reader(`id-${EMBED}`) },
      outputs: { Out: EMBED },
      orphans: [{ logicalId: 'Gone', state: reader() }],
      supersededResources: [{ logicalId: 'Old', state: reader() }],
      lastModified: 2,
    } as unknown as StackState;
    await w.backend.saveState(STACK, REGION, next, etag === undefined ? {} : { expectedEtag: etag });
    const statePuts = w.puts.filter((p) => p.key.endsWith('/state.json'));
    expect(statePuts).toHaveLength(1);
    // The physicalId is the one string kept as is (it is an address).
    const body = JSON.parse(statePuts[0]!.body) as StackState;
    expect(body.resources['Reader']!.physicalId).toBe(`id-${EMBED}`);
    expect(body.resources['Reader']!.properties['Name']).toBe('kept-name');
    expect(body.resources['Reader']!.properties['Value']).toBe('***');
    expect(body.resources['Reader']!.properties['UserData']).toBe('***');
    expect(body.outputs['Out']).toBe('***');
    expect((body.orphans as Array<{ state: ResourceState }>)[0]!.state.properties['Value']).toBe(
      '***'
    );
    expect(
      (body.supersededResources as Array<{ state: ResourceState }>)[0]!.state.attributes?.['Value']
    ).toBe('***');
    const withoutId = statePuts.map((p) => ({
      key: p.key,
      body: p.body.split(`"physicalId": "id-${EMBED}"`).join(''),
    }));
    expectNoNeedle(withoutId);
  });

  it('saveState of the legacy state itself masks the key attribute', async () => {
    const w = world();
    const etag = await loadLegacy(w);
    await w.backend.saveState(STACK, REGION, legacyState(), etag === undefined ? {} : { expectedEtag: etag });
    expectNoNeedle(w.puts);
    const body = JSON.parse(w.puts.at(-1)!.body) as StackState;
    expect(body.resources['Key']!.attributes).toEqual({ SecretAccessKey: '***', Id: 'AKIAFAKEKEY' });
    expect(body.resources['Key']!.physicalId).toBe('AKIAFAKEKEY');
    expect(body.outputs['Plain']).toBe('plain');
  });

  it('a state loaded through the legacy (pre-region) key notes the needle too', async () => {
    const w = world();
    seed(w, w.backend.getLegacyStateKey(STACK), legacyState());
    const loaded = await w.backend.getState(STACK, REGION);
    expect(loaded?.state?.resources['Key']?.attributes?.['SecretAccessKey']).toBe(SECRET);
    await w.backend.putRawObject('cdkd/_events/run.json', JSON.stringify({ message: EMBED }));
    expectNoNeedle(w.puts);
  });

  it('appendRollbackJournalSegment masks previousState and attemptedProperties', async () => {
    const w = world();
    await loadLegacy(w);
    const segment = {
      timestamp: 1,
      reason: 'failed',
      initialDeploy: false,
      operations: [
        {
          logicalId: 'Reader',
          changeType: 'UPDATE',
          resourceType: 'AWS::SSM::Parameter',
          physicalId: 'arn:fake:param',
          previousState: reader(),
        },
      ],
      failedOperations: [
        {
          logicalId: 'Reader',
          changeType: 'UPDATE',
          resourceType: 'AWS::SSM::Parameter',
          physicalId: 'arn:fake:param',
          previousState: reader(),
          attemptedProperties: { Value: EMBED },
        },
      ],
      previousOutputs: { outputs: { Out: EMBED } },
    } as unknown as RollbackJournalSegment;
    await w.backend.appendRollbackJournalSegment(STACK, REGION, segment);
    expectNoNeedle(w.puts);
    const journal = JSON.parse(w.puts.at(-1)!.body) as {
      segments: Array<{ operations: Array<{ physicalId: string; previousState: ResourceState }> }>;
    };
    expect(journal.segments[0]!.operations[0]!.physicalId).toBe('arn:fake:param');
    expect(journal.segments[0]!.operations[0]!.previousState.properties['Name']).toBe('kept-name');
  });

  it('a journal segment holding the key record in the clear is its own needle source', async () => {
    // No state load: the segment's previousState IS the legacy key record.
    const w = world();
    const segment = {
      timestamp: 1,
      reason: 'failed',
      initialDeploy: false,
      operations: [
        {
          logicalId: 'Key',
          changeType: 'UPDATE',
          resourceType: 'AWS::IAM::AccessKey',
          physicalId: 'AKIAFAKEKEY',
          previousState: legacyKey(),
        },
        {
          logicalId: 'Reader',
          changeType: 'UPDATE',
          resourceType: 'AWS::SSM::Parameter',
          previousState: reader(),
        },
      ],
    } as unknown as RollbackJournalSegment;
    await w.backend.appendRollbackJournalSegment(STACK, REGION, segment);
    expectNoNeedle(w.puts);
  });

  it('a legacy journal read by loadRollbackJournal notes its key record', async () => {
    const w = world();
    seed(w, w.backend.getRollbackJournalKey(STACK, REGION), {
      journalVersion: 1,
      stackName: STACK,
      region: REGION,
      segments: [
        {
          timestamp: 1,
          reason: 'failed',
          initialDeploy: false,
          operations: [
            {
              logicalId: 'Key',
              changeType: 'UPDATE',
              resourceType: 'AWS::IAM::AccessKey',
              physicalId: 'AKIAFAKEKEY',
              previousState: legacyKey(),
            },
          ],
        },
      ],
    });
    const journal = await w.backend.loadRollbackJournal(STACK, REGION);
    expect(journal).not.toBeNull();
    await w.backend.putRawObject('cdkd/_events/x.json', JSON.stringify({ text: EMBED }));
    expectNoNeedle(w.puts);
  });

  it('putRawObject masks an events-style JSON body and a non-JSON body', async () => {
    const w = world();
    await loadLegacy(w);
    await w.backend.putRawObject(
      'cdkd/_deployments/run-1/events.json',
      JSON.stringify({ events: [{ message: `create failed: ${EMBED}`, physicalId: 'kept' }] }, null, 2)
    );
    await w.backend.putRawObject('cdkd/_deployments/run-1/log.txt', `line ${EMBED}\n`, 'text/plain');
    expectNoNeedle(w.puts);
    const events = JSON.parse(w.puts[0]!.body) as { events: Array<Record<string, string>> };
    expect(events.events[0]).toEqual({ message: '***', physicalId: 'kept' });
    expect(w.puts[1]!.body).toBe('line k=***\n');
  });

  it('putRawObject leaves a body without the needle byte for byte', async () => {
    const w = world();
    await loadLegacy(w);
    const body = JSON.stringify({ a: 1 });
    await w.backend.putRawObject('cdkd/_deployments/run-1/clean.json', body);
    expect(w.puts.at(-1)!.body).toBe(body);
  });

  it('rewriteRawObjectIfUnchanged masks the rewritten body', async () => {
    const w = world();
    await loadLegacy(w);
    const key = 'cdkd/_deployments/run-1/meta.json';
    seed(w, key, { status: 'running' });
    const outcome = await w.backend.rewriteRawObjectIfUnchanged(key, () =>
      JSON.stringify({ status: 'failed', reason: EMBED })
    );
    expect(outcome).toBe('written');
    expectNoNeedle(w.puts);
  });

  it('ExportIndexStore writes mask an exported legacy value', async () => {
    const w = world();
    await loadLegacy(w);
    const store = new ExportIndexStore(w.client, 'b', 'cdkd', REGION, w.backend);
    await store.updateForStack(STACK, REGION, {
      'exp:Out': EMBED,
      'exp:Plain': 'plain',
    });
    const indexPuts = w.puts.filter((p) => !p.key.endsWith('/state.json'));
    expect(indexPuts.length).toBeGreaterThan(0);
    expectNoNeedle(indexPuts);
    expect(indexPuts.at(-1)!.body).toContain('plain');
  });
});

/**
 * Class closure (go-to-k/cdkd#8832): every `new PutObjectCommand(` under
 * `src/state/**`, keyed `<file>#<outermost named function>`, read with a real
 * parser. Each is either a write that masks the create-only credentials this
 * process has seen (its function calls a masking helper, and a behavioural
 * case above sends a needle through it), or a content-free writer that never
 * holds a resource bag, with the reason. A new state writer fails here until
 * it is classified.
 */
const MASKED: Readonly<Record<string, { count: number; via: string }>> = {
  'src/state/s3-state-backend/state-record.ts#saveState': {
    count: 1,
    via: 'noteAndMaskCreateOnlyCredentials',
  },
  // Every rollback-journal write and every sidecar (events, ledgers) goes through it.
  'src/state/s3-state-backend/listing.ts#putRawObject': {
    count: 1,
    via: 'maskCreateOnlyCredentialText',
  },
  'src/state/s3-state-backend/listing.ts#rewriteRawObjectIfUnchanged': {
    count: 1,
    via: 'maskCreateOnlyCredentialText',
  },
  'src/state/export-index-store.ts#writeIndex': {
    count: 1,
    via: 'maskCreateOnlyCredentialText',
  },
};

const CONTENT_FREE: Readonly<Record<string, { count: number; reason: string }>> = {
  'src/state/lock-manager/acquire.ts#putLockObject': {
    count: 1,
    reason: 'the lock body: owner, operation and timestamps, no resource record',
  },
  'src/state/s3-state-backend/markers.ts#ensureRetainedTombstone': {
    count: 1,
    reason: 'a constant empty retained.json',
  },
  'src/state/s3-state-backend/markers.ts#saveRetainedResources': {
    count: 1,
    reason: 'retained.json: logical id, type, physical id and a time; a physical id is never masked',
  },
  'src/state/gc-marker.ts#writeGcMarker': {
    count: 1,
    reason: 'the gc marker: a state word, a random run id and a time (go-to-k/cdkd#8870)',
  },
  'src/state/s3-state-backend/markers.ts#saveRefactorMarker': {
    count: 1,
    reason: 'the refactor marker: stack names, regions and logical ids of the moves',
  },
  'src/state/s3-state-backend/markers.ts#claimRegistryMarker': {
    count: 1,
    reason: 'the registry marker: the state prefix only',
  },
  'src/state/s3-state-backend/sidecars.ts#stackInstanceIdForFirstWrite': {
    count: 1,
    reason: 'the stack instance sibling: a minted id and a flag',
  },
};

describe('every PutObject under src/state is classified for create-only credentials (go-to-k/cdkd#8832)', () => {
  const ROOT_DIR = join(import.meta.dirname, '..', '..', '..');
  const sites = new Map<string, number>();
  const fnTexts = new Map<string, string>();
  for (const file of tsFiles(join(ROOT_DIR, 'src', 'state'))) {
    const text = readFileSync(file, 'utf8');
    if (!text.includes('PutObjectCommand')) continue;
    const rel = relative(ROOT_DIR, file).split('\\').join('/');
    const program = parseOrThrow(file, text);
    // Local names the class is imported under (an alias counts too).
    const locals = new Set<string>();
    walkNodes(program, (n) => {
      if (n.type !== 'ImportSpecifier') return;
      const imported = n['imported'] as Node & { name?: string; value?: string };
      if ((imported.name ?? imported.value) === 'PutObjectCommand') {
        locals.add((n['local'] as Node & { name: string }).name);
      }
    });
    const nameOf = (n: Node, parent: Node | undefined): string | undefined => {
      const id = (x: unknown): string | undefined =>
        x !== null && typeof x === 'object' && (x as Node).type === 'Identifier'
          ? ((x as Node)['name'] as string)
          : undefined;
      if (n.type === 'FunctionDeclaration') return id(n['id']);
      if (n.type === 'MethodDefinition' || n.type === 'PropertyDefinition') return id(n['key']);
      if (
        (n.type === 'ArrowFunctionExpression' || n.type === 'FunctionExpression') &&
        parent?.type === 'VariableDeclarator'
      ) {
        return id(parent['id']);
      }
      return undefined;
    };
    const walk = (n: Node, parent: Node | undefined, outer: Node | undefined, outerName: string | undefined): void => {
      const own = outerName === undefined ? nameOf(n, parent) : undefined;
      const fnName = outerName ?? own;
      const fnNode = outerName === undefined && own !== undefined ? n : outer;
      if (
        n.type === 'Identifier' &&
        locals.has(n['name'] as string) &&
        parent?.type !== 'ImportSpecifier'
      ) {
        // Any value reference counts, `new` or not: a class handed elsewhere
        // writes too.
        const key = `${rel}#${fnName ?? '<module>'}`;
        sites.set(key, (sites.get(key) ?? 0) + 1);
        if (fnNode !== undefined) fnTexts.set(key, text.slice(fnNode.start, fnNode.end));
      }
      for (const v of Object.values(n)) {
        if (Array.isArray(v)) {
          for (const c of v) {
            if (c !== null && typeof c === 'object' && typeof (c as Node).type === 'string') {
              walk(c as Node, n, fnNode, fnName);
            }
          }
        } else if (v !== null && typeof v === 'object' && typeof (v as Node).type === 'string') {
          walk(v as Node, n, fnNode, fnName);
        }
      }
    };
    walk(program, undefined, undefined, undefined);
  }

  it('finds the known writers (the scan is not empty)', () => {
    expect(sites.size).toBeGreaterThanOrEqual(Object.keys(MASKED).length);
  });

  it('classifies every site with its count, and no entry is stale', () => {
    const classified: Record<string, number> = {};
    for (const [k, v] of Object.entries(MASKED)) classified[k] = v.count;
    for (const [k, v] of Object.entries(CONTENT_FREE)) classified[k] = v.count;
    expect(Object.fromEntries([...sites].sort(([a], [b]) => a.localeCompare(b)))).toEqual(
      Object.fromEntries(Object.entries(classified).sort(([a], [b]) => a.localeCompare(b)))
    );
  });

  it('each masked writer calls its masking helper', () => {
    for (const [key, { via }] of Object.entries(MASKED)) {
      expect({ key, calls: new RegExp(`\\b${via}\\(`).test(fnTexts.get(key) ?? '') }).toEqual({
        key,
        calls: true,
      });
    }
  });
});
