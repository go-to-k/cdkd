import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from 'vite-plus/test';
import { companionFiles } from '../../../scripts/provider-companion-files.ts';

const REPO_ROOT = join(import.meta.dirname, '../../..');
const DEPLOY_ENGINE_OPTIONS = readFileSync(
  join(REPO_ROOT, 'src/deployment/deploy-engine/options.ts'),
  'utf8'
);
const NESTED_STACK_PROVIDER_PATH = join(
  REPO_ROOT,
  'src/provisioning/providers/nested-stack-provider.ts'
);
const BOUNDARY_SPREAD = '\n      ...(parentCtx.options ?? {}),\n';
const OVERWRITTEN_AFTER_SPREAD = ((): string[] => {
  const holders = [NESTED_STACK_PROVIDER_PATH, ...companionFiles(NESTED_STACK_PROVIDER_PATH)]
    .map((file) => readFileSync(file, 'utf8').split(BOUNDARY_SPREAD))
    .filter((parts) => parts.length > 1);
  if (holders.length !== 1 || holders[0]!.length !== 2) {
    throw new Error(
      `expected exactly one parent→child options spread, found it in ${holders.length} file(s)`
    );
  }
  const rest = holders[0]![1]!;
  const end = rest.indexOf('\n    },');
  if (end === -1) throw new Error('the child options literal does not close after the spread');
  return [...rest.slice(0, end).matchAll(/^ {6}(?:(\w+)[:,]|\.\.\..*&& \{ (\w+)(?:: [^{}]*)? \}\),)/gm)].map(
    (m) => (m[1] ?? m[2])!
  );
})();

/**
 * Before adding a member, audit that a child engine can safely inherit it: it may name a stack or
 * resource.
 */
const AUDITED_MEMBERS = [
  'recreateTargets',
  'pinCcApi',
  'replaceResources',
  'onCurrentStateLoaded',
  'onFirstDeployLeftNoRecord',
  'parentStackInfo',
  'onDestructivePlan',
  // Overwritten: only the row whose child this engine deploys may set it.
  'beforeFirstChange',
  'onApprovalSettled',
  // Overwritten: each plan reports to the parent that asked for it, with `dryRun` beside it.
  'onOutputsPlanned',
  'crossPrefixHolder',
  'eventRecorder',
  'consumerCleanupQueue',
  'onNestedStackLeftBehind',
  'inRunStacks',
  'inRunConsumers',
  'concurrency',
  'dryRun',
  'lockTimeout',
  'parameters',
  'noRollback',
  'roleArn',
  'refusalRecovery',
  'resourceWarnAfterMs',
  'resourceTimeoutMs',
  'resourceWarnAfterByType',
  'resourceTimeoutByType',
  'unsettledRevertWait',
  'captureObservedState',
  'updatePolicy',
  'assetRedirect',
  'usedAssets',
  'inheritedSecrets',
  'inheritedPhysicalNameCopies',
  'inheritedReferenceProvenance',
  'passedParameterClasses',
  'passedParameterTexts',
  'passedNoEchoParameters',
  // Set per child by its row, and only names of that child's own parameters.
  'passedHeldTexts',
  'earlier',
  'untrimmed',
  // A comparison run's; a child deploys as today's cdkd.
  'numbersAsBound',
  // Set per child by its row: the texts its parent passes it.
  'inheritedNumberRespellings',
  'inheritedProducerRegions',
  'replace',
  'forceStatefulRecreation',
  'strictGetAtt',
  'cfnFallback',
  'producerLookup',
  'consumerAccount',
  'skipFinalSnapshot',
  'finalSnapshotClients',
  'allowChange',
  'requireApproval',
  'approveDeployment',
  'terminationProtection',
  'stackTags',
];

function interfaceBody(): string {
  const start = DEPLOY_ENGINE_OPTIONS.indexOf('export interface DeployEngineOptions {');
  if (start === -1) throw new Error('DeployEngineOptions interface not found');
  const end = DEPLOY_ENGINE_OPTIONS.indexOf('\n}', start);
  if (end === -1) throw new Error('DeployEngineOptions interface close not found');
  return DEPLOY_ENGINE_OPTIONS.slice(start, end);
}

const MEMBER_DECL = /^ {2}(?:readonly )?([A-Za-z_$][\w$]*)\??:/;

const NON_MEMBER_LINE = /^(?:\s*(?:\/\*\*|\*\/|\*|\/\/)| {2}(?:\}[,;]?|\)))/;

function declaredMembers(): string[] {
  return [...interfaceBody().matchAll(new RegExp(MEMBER_DECL.source, 'gm'))].map(
    (m) => m[1]!
  );
}

function structuralPart(line: string): string {
  return line
    .replace(/'(?:[^'\\]|\\.)*'/g, "''")
    .replace(/"(?:[^"\\]|\\.)*"/g, '""')
    .replace(/`(?:[^`\\]|\\.)*`/g, '``')
    .replace(/\/\/.*$/, '');
}

function braceBalance(line: string): number {
  let delta = 0;
  for (const ch of structuralPart(line)) {
    if (ch === '{' || ch === '(') delta++;
    else if (ch === '}' || ch === ')') delta--;
  }
  return delta;
}

interface Walk {
  unparsed: string[];
  endDepth: number;
}

function walkBody(): Walk {
  const unparsed: string[] = [];
  let depth = 0;
  let inStatement = false;
  for (const line of interfaceBody().split('\n').slice(1)) {
    if (line.trim() === '') continue;
    if (/^\s*(?:\/\*\*|\*\/|\*|\/\/)/.test(line)) continue;
    const structural = structuralPart(line).trimEnd();
    if (depth > 0 || inStatement) {
      depth += braceBalance(line);
      if (depth === 0 && structural.endsWith(';')) inStatement = false;
      continue;
    }
    if (NON_MEMBER_LINE.test(line) || MEMBER_DECL.test(line)) {
      depth += braceBalance(line);
      if (depth === 0 && !structural.endsWith(';')) inStatement = true;
      continue;
    }
    unparsed.push(line);
  }
  return { unparsed, endDepth: depth };
}

describe('the parent→child option boundary audit stays complete (#2567)', () => {
  it('finds the interface and a plausible number of members — the anti-vacuity floor', () => {
    expect(declaredMembers().length).toBeGreaterThanOrEqual(20);
  });

  it('parses every declaration in the interface body — fails CLOSED on an unmodelled one', () => {
    expect(
      walkBody().unparsed,
      'a DeployEngineOptions line was not recognised as a member declaration. Model it in ' +
        'MEMBER_DECL (and audit the member against the parent→child boundary), or add its ' +
        'shape to NON_MEMBER_LINE if it declares nothing.'
    ).toEqual([]);
  });

  it('the walk ends BALANCED — it did not skip a span', () => {
    expect(
      walkBody().endDepth,
      'the interface walk did not end at depth 0, so an unknown number of member ' +
        'declarations were never classified and the scan is inert over that span. Either a ' +
        'nested literal never closed, or a brace/paren that is not structure slipped past ' +
        '`structuralPart` — check that before assuming the interface is malformed.'
    ).toBe(0);
  });

  it('every DeployEngineOptions member has been walked against the boundary', () => {
    const unaudited = declaredMembers().filter((m) => !AUDITED_MEMBERS.includes(m));
    expect(
      unaudited,
      'a new DeployEngineOptions member is not in the audit. It is spread into every ' +
        'nested child engine by NestedStackProvider.runChildDeploy, so decide whether it ' +
        'names a stack (or a resource in one) and therefore needs scoping — then add it ' +
        'here with its verdict.'
    ).toEqual([]);
  });

  it('no audited member has been REMOVED without updating the audit', () => {
    const declared = declaredMembers();
    const vanished = AUDITED_MEMBERS.filter((m) => !declared.includes(m));
    expect(
      vanished,
      'the audit names DeployEngineOptions members that no longer exist — remove them here'
    ).toEqual([]);
  });

  it('the spread site overwrites exactly the members the audit says it does', () => {
    expect(OVERWRITTEN_AFTER_SPREAD).toEqual([
      'parameters',
      'onDestructivePlan',
      'beforeFirstChange',
      'inheritedSecrets',
      'inheritedPhysicalNameCopies',
      'inheritedReferenceProvenance',
      'passedParameterClasses',
      'passedParameterTexts',
      'passedNoEchoParameters',
      'passedHeldTexts',
      'earlier',
      'untrimmed',
      'numbersAsBound',
      'inheritedNumberRespellings',
      'inheritedProducerRegions',
      'stackTags',
      'onApprovalSettled',
      'onOutputsPlanned',
      'dryRun',
      'parentStackInfo',
    ]);
  });

  it('every inherited member the audit calls self-scoped carries the stack name to scope by', () => {
    const body = interfaceBody();
    for (const member of ['recreateTargets', 'pinCcApi', 'replaceResources']) {
      const start = body.indexOf(`\n  ${member}?: {`);
      expect(start, `${member} is no longer an object member`).toBeGreaterThan(-1);
      expect(body.slice(start, body.indexOf('\n  };', start)), member).toMatch(/\n {4}stackName: string;/);
    }
    for (const member of ['onCurrentStateLoaded', 'onFirstDeployLeftNoRecord']) {
      expect(body, member).toMatch(new RegExp(`\\n  ${member}\\?: \\(\\s*stackName: string`));
    }
  });
});
