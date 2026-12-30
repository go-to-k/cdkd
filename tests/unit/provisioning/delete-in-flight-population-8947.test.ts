/**
 * go-to-k/cdkd#8947: a delete AWS accepted, then a failed status read, made the caller send the
 * delete again, and AWS refused it because the first one was still running.
 *
 * Derived from the registered providers: every function a type's `delete()` reaches that sleeps
 * or polls is classed here, and every type that waits after its delete was accepted states what
 * AWS answers to a second delete. A new function that waits fails until both are written; a second
 * wait inside a function already classed is not seen.
 */
import { readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import ts from 'typescript-v6';
import { beforeAll, describe, expect, it } from 'vite-plus/test';
import { VERDICTS } from './delete-in-flight-verdicts.js';
import { DELETE_NAME_HOLD } from '../../../src/provisioning/delete-name-hold-inventory.js';

/**
 * before: runs before AWS takes the delete, or while deciding about a refusal.
 * rereads: follows an accepted delete; its loop reads again on a transient read failure.
 * sdkWaiter: follows an accepted delete; the SDK waiter polls again on any read error.
 * noThrow: follows an accepted delete; a read error warns and returns.
 */
type WaitClass = 'before' | 'rereads' | 'sdkWaiter' | 'noThrow';

const P = 'providers/';
const WAITS: Record<string, WaitClass> = {
  'delete-gone-wait.ts#waitForGoneAfterDelete': 'noThrow',
  [`${P}agentcore-runtime-provider.ts#waitDeps`]: 'noThrow',
  [`${P}ec2/nat-gateway.ts#deleteNatGateway`]: 'noThrow',
  [`${P}lambda-function/delete.ts#cleanupLambdaEnis`]: 'noThrow',
  [`${P}lambda-function/delete.ts#deleteEniWithRetry`]: 'noThrow',
  [`${P}lambda-function/delete.ts#waitForFunctionGone`]: 'rereads',
  [`${P}logs-loggroup/delete.ts#deleteAgainIfLateLambdaLogsReturn`]: 'noThrow',
  [`${P}route53/change-wait.ts#waitForRoute53ChangeInsync`]: 'noThrow',
  [`${P}ec2/instance-lifecycle.ts#terminateInstance`]: 'sdkWaiter',
  [`${P}asg/delete.ts#waitForGroupDeleted`]: 'rereads',
  [`${P}docdb/wait.ts#waitForClusterDeleted`]: 'rereads',
  [`${P}docdb/wait.ts#waitForInstanceDeleted`]: 'rereads',
  [`${P}dynamodb-globaltable/waits.ts#waitForReplicaGone`]: 'rereads',
  [`${P}dynamodb-globaltable/waits.ts#waitForTableGone`]: 'rereads',
  [`${P}ec2/gateway-attachment.ts#waitForVpnGatewayAttachment`]: 'rereads',
  [`${P}ecs/service-delete.ts#waitForServiceInactive`]: 'rereads',
  [`${P}efs/mount-target.ts#waitForMountTargetDeleted`]: 'rereads',
  [`${P}elasticache/cache-cluster.ts#waitForClusterDeleted`]: 'rereads',
  [`${P}emr-cluster/delete.ts#waitForClusterTerminated`]: 'rereads',
  [`${P}fsx-filesystem/lifecycle.ts#waitForFileSystemDeleted`]: 'rereads',
  [`${P}lakeformation-data-lake-settings-provider.ts#converge`]: 'rereads',
  [`${P}lakeformation-data-lake-settings-provider.ts#undo`]: 'rereads',
  [`${P}lambda-microvm-image-provider.ts#waitForDeleted`]: 'rereads',
  [`${P}lambda-network-connector-provider.ts#waitForGone`]: 'rereads',
  [`${P}lambda-web-function-endpoint-provider.ts#waitForGone`]: 'rereads',
  [`${P}lambda-web-function-revision-provider.ts#waitForGone`]: 'rereads',
  [`${P}neptune/waits.ts#waitForClusterDeleted`]: 'rereads',
  [`${P}neptune/waits.ts#waitForInstanceDeleted`]: 'rereads',
  [`${P}rds/waits.ts#waitForClusterDeleted`]: 'rereads',
  [`${P}rds/waits.ts#waitForInstanceDeleted`]: 'rereads',
  [`${P}servicediscovery/core.ts#pollOperation`]: 'rereads',
  ...Object.fromEntries(
    [
      '../deployment/intrinsic-resolver/dynamic-ref-lookups.ts#sendWithThrottleRetry',
      'cloud-control/handler-settle.ts#waitUnlessInterrupted',
      'final-snapshot/in-flight-delete.ts#sendDeleteOrJoin',
      `${P}agentcore-evaluator-provider.ts#sendDelete`,
      `${P}dynamodb-globaltable/autoscaling.ts#applyAutoScalingDiff`,
      `${P}dynamodb-globaltable/autoscaling.ts#deregisterRemovedReplicaScalableTargets`,
      `${P}dynamodb-globaltable/waits.ts#readReplicaTableRetired`,
      `${P}ec2/gateway-attachment.ts#detachVpcGateway`,
      `${P}ec2/igw-eip.ts#deleteInternetGateway`,
      `${P}ec2/igw-eip.ts#release`,
      `${P}ec2/igw-eip.ts#releaseOnceLetGo`,
      `${P}elbv2/target-group.ts#deleteOnceReleased`,
      `${P}glue/connection.ts#deleteOnceTested`,
      `${P}lambda-function/delete.ts#deleteImpl`,
      `${P}s3-bucket/adopt.ts#probeBucketRegion`,
      'dynamodb-index-busy-delete.ts#deleteTableWithIndexBusyRetry',
      'dynamodb-index-busy-delete.ts#waitForIndexesSettled',
      'dynamodb-tag-conflict.ts#sendAfterTableTags',
      'keyed-line.ts#untilSettled',
      'lambda-policy-turn.ts#inLambdaPolicyTurn',
      'lambda-policy-turn.ts#sendPolicyChange',
      'lambda-policy-turn.ts#waitBehind',
      'final-snapshot/in-flight-delete.ts#statusShowsDelete',
      'recorded-identity.ts#assertRecordedIdentity',
      'secret-written-versions.ts#readWrittenVersion',
      `${P}agentcore-runtime/wait.ts#waitForRuntimeSettledBeforeDelete`,
      `${P}asg/delete.ts#pause`,
      `${P}asg/delete.ts#scaleInThenDelete`,
      `${P}cloudfront-distribution/delete.ts#waitForDistributionStable`,
      `${P}cloudwatch-alarm-provider.ts#sendWithThrottleRetry`,
      `${P}connect-instance-provider.ts#retryWait`,
      `${P}db-instance-modify-retry.ts#modifyDbInstanceWhenAvailable`,
      `${P}deletion-protection-compensation/final-snapshot-wait.ts#deleteAfterProtectionFlipWithFinalSnapshot`,
      `${P}deletion-protection-compensation/final-snapshot-wait.ts#settleBeforeFinalSnapshot`,
      `${P}docdb/cluster-delete.ts#backOff`,
      `${P}docdb/cluster-delete.ts#deleteDBCluster`,
      `${P}docdb/cluster-delete.ts#deleteDBClusterOnce`,
      `${P}docdb/cluster-delete.ts#detachFromGlobalCluster`,
      `${P}docdb/instance.ts#deleteDBInstance`,
      `${P}docdb/wait.ts#deleteAfterProtectionFlip`,
      `${P}dynamodb-globaltable/replica-ops.ts#restoreReplicaDeletionProtection`,
      `${P}dynamodb-globaltable/replica-ops.ts#waitForGlobalTableSettled`,
      `${P}dynamodb-globaltable/replica-protection.ts#waitForReplicaProtectionSettled`,
      `${P}dynamodb-globaltable/waits.ts#waitForTableActiveAfterUpdate`,
      `${P}dynamodb-table/waits.ts#waitForTableActiveAfterUpdate`,
      `${P}ec2-vpc-endpoint-provider.ts#waitWhilePendingPrivateDns`,
      `${P}ec2/igw-eip.ts#deleteEip`,
      `${P}ec2/security-group.ts#deleteSecurityGroup`,
      `${P}ec2/subnet-attributes.ts#deleteSubnet`,
      `${P}ec2/vpc.ts#deleteVpc`,
      `${P}efs/file-system.ts#deleteFileSystem`,
      `${P}eventbridge-bus-delete.ts#deleteBusOnceManagedRulesClear`,
      `${P}fsx-filesystem/delete.ts#deleteImpl`,
      `${P}glue/crawler.ts#stopCrawlerAndWait`,
      `${P}glue/trigger.ts#waitForTriggerDeactivated`,
      `${P}iam-role/delete.ts#settledInstanceProfiles`,
      `${P}iam-user-group/group.ts#settledMembers`,
      `${P}lambda-eventsource/delete.ts#deleteWhenSettled`,
      `${P}lambda-function/update.ts#waitForLambdaUpdateCompleted`,
      `${P}lambda-microvm-image-provider.ts#delete`,
      `${P}lightsail-alarm-provider.ts#send`,
      `${P}lightsail-alarm-provider.ts#take`,
      `${P}neptune/cluster-delete.ts#deleteAfterProtectionFlip`,
      `${P}neptune/cluster-delete.ts#deleteDBCluster`,
      `${P}neptune/cluster-delete.ts#deleteDBClusterOnce`,
      `${P}neptune/instance.ts#deleteDBInstance`,
      `${P}neptune/instance.ts#deleteDBInstanceOnce`,
      `${P}pipes/settle.ts#waitForSettled`,
      `${P}rds/cluster-delete.ts#backOff`,
      `${P}rds/cluster-delete.ts#deleteAfterProtectionFlip`,
      `${P}rds/cluster-delete.ts#deleteDBCluster`,
      `${P}rds/cluster-delete.ts#deleteDBClusterOnce`,
      `${P}rds/cluster-delete.ts#detachFromGlobalCluster`,
      `${P}rds/instance-delete.ts#dbInstanceInFlightSite`,
      `${P}rds/instance-delete.ts#deleteDBInstance`,
      `${P}rds/instance-delete.ts#deleteDBInstanceOnce`,
      `${P}rds/instance-delete.ts#deleteInstanceAfterProtectionFlip`,
      `${P}route53/hosted-zone-delete.ts#ensureAcceleratedRecoveryDisabledForDelete`,
      `${P}route53/hosted-zone-delete.ts#waitFor`,
      `${P}route53/hosted-zone-delete.ts#waitForAcceleratedRecoveryMutable`,
      `${P}s3-tables/table-bucket.ts#settledTableBucketContents`,
      `${P}s3-vectors-provider.ts#settledHeldIndexes`,
      `${P}scheduler-schedule/delete.ts#deleteByRecordedIdentity`,
      `${P}servicediscovery/namespace.ts#deleteNamespace`,
      `${P}servicediscovery/service.ts#waitForInstancesDrained`,
      `${P}sns-topic/unsubscribe-before-delete.ts#unsubscribeTopicSubscriptions`,
    ].map((key): [string, WaitClass] => [key, 'before'])
  ),
};

/** Classed at each function that calls them, since the caller decides what they repeat. */
const RETRY_HELPERS = new Set(['withRetry', 'withGuardReadRetry', 'withDependencyViolationRetry']);

/** Runs a nested destroy with its own retries, not one AWS delete. */
const OWN_DESTROY = new Set(['AWS::CloudFormation::Stack']);

const ROOT = resolve(__dirname, '../../..');
type Fn = ts.FunctionLikeDeclaration & { body: ts.Node };

const nameOf = (fn: Fn): string => {
  const named = fn.name ?? (fn.parent as { name?: ts.Node }).name;
  return named?.getText() ?? '?';
};
const inPackages = (d: ts.Node): boolean => d.getSourceFile().fileName.includes('node_modules');

interface Reached {
  /** Functions holding a sleep or a poll, by `file#name`. */
  readonly waits: Map<string, Fn>;
  readonly calls: Set<string>;
}

function reachedDeletes(): Map<string, Reached> {
  const entry = resolve(ROOT, 'src/provisioning/register-providers.ts');
  const config = ts.getParsedCommandLineOfConfigFile(
    resolve(ROOT, 'tsconfig.json'),
    {},
    { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => undefined }
  );
  const program = ts.createProgram([entry], { ...config!.options, noEmit: true });
  const checker = program.getTypeChecker();
  const real = (s: ts.Symbol | undefined): ts.Symbol | undefined =>
    s && s.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(s) : s;

  const functionOf = (d: ts.Node): Fn | undefined => {
    const through = (s: ts.Symbol | undefined): Fn | undefined =>
      real(s)?.declarations?.map(functionOf).find(Boolean);
    if (ts.isShorthandPropertyAssignment(d)) {
      return through(checker.getShorthandAssignmentValueSymbol(d));
    }
    if ((ts.isFunctionDeclaration(d) || ts.isMethodDeclaration(d)) && d.body) return d as Fn;
    if (ts.isPropertyAssignment(d) && ts.isIdentifier(d.initializer)) {
      return through(checker.getSymbolAtLocation(d.initializer));
    }
    if (
      (ts.isVariableDeclaration(d) || ts.isPropertyDeclaration(d) || ts.isPropertyAssignment(d)) &&
      d.initializer &&
      (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))
    ) {
      return d.initializer as Fn;
    }
    return undefined;
  };

  const deleteOf = (provider: ts.Expression): Fn => {
    let cls = checker
      .getTypeAtLocation(provider)
      .symbol?.declarations?.find(ts.isClassDeclaration);
    while (cls) {
      const own = cls.members.find(
        (m) => ts.isMethodDeclaration(m) && m.body && m.name.getText() === 'delete'
      );
      if (own) return own as Fn;
      const base = cls.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword);
      cls = base
        ? real(checker.getSymbolAtLocation(base.types[0]!.expression))?.declarations?.find(
            ts.isClassDeclaration
          )
        : undefined;
    }
    throw new Error(`no delete() found for ${provider.getText()}`);
  };

  const scan = (type: string, start: Fn): Reached => {
    const seen = new Set<Fn>([start]);
    const queue = [start];
    const waits = new Map<string, Fn>();
    const visitIn = (fn: Fn) => {
      const hit = (): void => {
        const file = relative(resolve(ROOT, 'src/provisioning'), fn.getSourceFile().fileName);
        waits.set(`${file}#${nameOf(fn)}`, fn);
      };
      const visit = (n: ts.Node): void => {
        if (ts.isTypeNode(n)) return;
        if (ts.isSwitchStatement(n)) {
          const clauses = n.caseBlock.clauses;
          const labelled = (c: ts.CaseOrDefaultClause, want: (text: string) => boolean): boolean =>
            ts.isCaseClause(c) && ts.isStringLiteral(c.expression) && want(c.expression.text);
          if (clauses.some((c) => labelled(c, (text) => text.startsWith('AWS::')))) {
            let i = clauses.findIndex((c) => labelled(c, (text) => text === type));
            if (i < 0) i = clauses.findIndex(ts.isDefaultClause);
            for (; i >= 0 && i < clauses.length; i++) {
              clauses[i]!.statements.forEach(visit);
              if (clauses[i]!.statements.length > 0) break;
            }
            return;
          }
        }
        if (ts.isIdentifier(n)) {
          const parent = n.parent as ts.Node & { name?: ts.Node };
          const shorthand = ts.isShorthandPropertyAssignment(parent);
          if (parent.name !== n || ts.isPropertyAccessExpression(parent) || shorthand) {
            const symbol = real(
              shorthand
                ? checker.getShorthandAssignmentValueSymbol(parent)
                : checker.getSymbolAtLocation(n)
            );
            const declared = symbol?.declarations ?? [];
            const called = ts.isCallExpression(parent.name === n ? parent.parent : parent);
            if (RETRY_HELPERS.has(n.text)) {
              if (called) hit();
            } else if (n.text === 'setTimeout' || n.text === 'deadlineSleep') hit();
            else if (/^waitUntil/.test(n.text) && declared[0] && inPackages(declared[0])) hit();
            else if (/sleep/i.test(n.text) && !/budget/i.test(n.text) && called) {
              if (declared.some((d) => !inPackages(d))) hit();
            } else {
              for (const d of declared) {
                const next = inPackages(d) ? undefined : functionOf(d);
                if (next && !/sleep/i.test(nameOf(next)) && !seen.has(next)) {
                  seen.add(next);
                  queue.push(next);
                }
              }
            }
          }
        }
        ts.forEachChild(n, visit);
      };
      visit(fn.body);
    };
    for (let fn = queue.shift(); fn; fn = queue.shift()) visitIn(fn);
    return { waits, calls: new Set([...seen].map(nameOf)) };
  };

  const found = new Map<string, Reached>();
  const visit = (n: ts.Node): void => {
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === 'register' &&
      n.arguments[0] &&
      ts.isStringLiteral(n.arguments[0])
    ) {
      const type = n.arguments[0].text;
      if (!OWN_DESTROY.has(type)) found.set(type, scan(type, deleteOf(n.arguments[1]!)));
    }
    ts.forEachChild(n, visit);
  };
  visit(program.getSourceFile(entry)!);
  return found;
}

describe('deletes that wait after AWS accepted them (go-to-k/cdkd#8947)', () => {
  let types: Map<string, Reached>;
  const reaching = (...classes: WaitClass[]): string[] =>
    [...types]
      .filter(([, r]) => [...r.waits.keys()].some((k) => classes.includes(WAITS[k]!)))
      .map(([type]) => type)
      .sort();

  beforeAll(() => {
    types = reachedDeletes();
  }, 180_000);

  it('reads every registered type', () => {
    const source = readFileSync(resolve(ROOT, 'src/provisioning/register-providers.ts'), 'utf8');
    const registered = new Set(
      [...source.matchAll(/\.register\(\s*'(AWS::[^']+)'/g)].map((m) => m[1]!)
    );
    expect(registered.size).toBeGreaterThan(140);
    expect([...types.keys()].sort()).toEqual([...registered].filter((t) => !OWN_DESTROY.has(t)).sort());
  });

  it('registers no type by variable except for emulators', () => {
    const source = readFileSync(resolve(ROOT, 'src/provisioning/register-providers.ts'), 'utf8');
    const blocks = source.split(/\.register\(\s*(?=[A-Za-z_$][\w$.]*\s*,)/);
    expect(blocks.length - 1).toBeGreaterThan(0);
    for (const before of blocks.slice(0, -1)) {
      expect(before.slice(-400)).toMatch(/Emulator|Emulated/);
      expect(before.slice(-400)).toMatch(/isActive\(\)/);
    }
  });

  it('classes every wait a delete reaches, and lists no wait that is gone', () => {
    const reached = new Set([...types.values()].flatMap((r) => [...r.waits.keys()]));
    expect([...reached].sort()).toEqual(Object.keys(WAITS).sort());
  });

  it('gives a verdict on a second delete to every type whose wait can throw', () => {
    expect(reaching('rereads', 'sdkWaiter')).toEqual(Object.keys(VERDICTS).sort());
  });

  it('a wait classed as reading again does so', () => {
    const missing = [...types.values()]
      .flatMap((r) => [...r.waits])
      .filter(([key]) => WAITS[key] === 'rereads')
      .filter(
        ([, fn]) =>
          !/\b(readsStatusAgain|isTransientFsxError)\(|\bdescribeForPoll\b/.test(fn.getText())
      )
      .map(([key]) => key);
    expect(missing).toEqual([]);
  });

  it('a verdict naming a shared join helper reaches it', () => {
    const missing = Object.entries(VERDICTS)
      .filter(([type, v]) => v.via !== undefined && !types.get(type)!.calls.has(v.via))
      .map(([type]) => type);
    expect(missing).toEqual([]);
  });

  it('covers every type that holds its name until the delete ends', () => {
    const held = Object.entries(DELETE_NAME_HOLD)
      .filter(([, row]) => row.kind === 'held')
      .map(([type]) => type);
    const waiting = new Set(reaching('rereads', 'sdkWaiter', 'noThrow'));
    expect(held.length).toBeGreaterThan(20);
    expect(held.filter((type) => types.has(type) && !waiting.has(type))).toEqual([]);
  });
});
