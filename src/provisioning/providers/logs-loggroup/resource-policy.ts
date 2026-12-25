import {
  DeleteResourcePolicyCommand,
  DescribeResourcePoliciesCommand,
  PutResourcePolicyCommand,
  type ResourcePolicy,
} from '@aws-sdk/client-cloudwatch-logs';
import type { LogsLogGroupProvider } from '../logs-loggroup-provider.js';
import type { ReadCurrentStateContext } from '../../../types/resource.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { hasOwnKey } from '../../../utils/own-keys.js';
import { noteUnreadKeys, unreadCause } from '../../unread-keys.js';

const KEY = 'ResourcePolicyDocument';
const DELIVERY_ACTIONS: ReadonlySet<unknown> = new Set([
  'logs:CreateLogStream',
  'logs:PutLogEvents',
]);

type Bag = Record<string, unknown>;

const isBag = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : [value]);

function parsed(document: unknown): unknown {
  if (typeof document !== 'string') return document;
  try {
    return JSON.parse(document) as unknown;
  } catch {
    return document;
  }
}

/**
 * A statement AWS itself adds to the policy of a log group that receives a service's logs. Without
 * the condition on this account, another account's deliveries could write here.
 */
function isLogDeliveryStatement(statement: unknown, resourceArn: string): boolean {
  if (!isBag(statement) || statement['Effect'] !== 'Allow') return false;
  const { Sid, Principal, Action, Resource, Condition } = statement;
  if (typeof Sid !== 'string' || !Sid.startsWith('AWSLogDeliveryWrite')) return false;
  const allOf = (value: unknown, test: (entry: unknown) => boolean): boolean => {
    const entries = value === undefined ? [] : listOf(value);
    return entries.length > 0 && entries.every(test);
  };
  const equals = isBag(Condition) ? Condition['StringEquals'] : undefined;
  return (
    isBag(Principal) &&
    Object.keys(Principal).length === 1 &&
    allOf(Principal['Service'], (service) => service === 'delivery.logs.amazonaws.com') &&
    allOf(Action, (action) => DELIVERY_ACTIONS.has(action)) &&
    allOf(Resource, (r) => typeof r === 'string' && r.startsWith(`${resourceArn}:`)) &&
    isBag(equals) &&
    allOf(equals['aws:SourceAccount'], (account) => account === resourceArn.split(':')[4])
  );
}

/** The log delivery statements of `document` whose `Sid` `own` does not hold. */
function addedByLogDelivery(document: unknown, own: unknown, resourceArn: string): unknown[] {
  if (!isBag(document)) return [];
  const statement = parsed(own);
  const sids = new Set(
    (isBag(statement) ? listOf(statement['Statement']) : []).map((s) =>
      isBag(s) ? s['Sid'] : undefined
    )
  );
  return listOf(document['Statement']).filter(
    (s) => isLogDeliveryStatement(s, resourceArn) && !sids.has((s as Bag)['Sid'])
  );
}

async function livePolicy(
  provider: LogsLogGroupProvider,
  resourceArn: string
): Promise<ResourcePolicy | undefined> {
  const { resourcePolicies } = await provider.logsClient.send(
    new DescribeResourcePoliciesCommand({ resourceArn, policyScope: 'RESOURCE' })
  );
  return resourcePolicies?.find((p) => p.policyDocument);
}

export async function readResourcePolicy(
  provider: LogsLogGroupProvider,
  logicalId: string,
  resourceArn: string,
  declared: unknown,
  context: ReadCurrentStateContext | undefined
): Promise<Record<string, unknown>> {
  // Not after an own write, which never adds this policy: that keeps a deploy's calls. One the
  // write removed is skipped too: a stale answer would record it.
  if (context === undefined) return {};
  if (
    context.afterOwnWrite === true &&
    (!hasOwnKey(context.previousBaseline ?? {}, KEY) ||
      (declared == null && context.previousProperties?.[KEY] != null))
  )
    return {};
  let document: string | undefined;
  try {
    document = (await livePolicy(provider, resourceArn))?.policyDocument;
  } catch (err) {
    provider.logger.warn(
      safeMsg`The ${KEY} of ${logicalId} was not read (${unreadCause(err, 'logs:DescribeResourcePolicies')}), so it is not compared.`
    );
    noteUnreadKeys(context, [KEY]);
    return {};
  }
  if (document === undefined) return {};
  const live = parsed(document);
  const added = addedByLogDelivery(live, declared, resourceArn);
  if (!isBag(live) || added.length === 0) return { [KEY]: live };
  const own = listOf(live['Statement']).filter((s) => !added.includes(s));
  return own.length === 0 ? {} : { [KEY]: { ...live, Statement: own } };
}

const ROOT_ARN = /^arn:aws[a-z-]*:iam::(\d{12}):root$/;

/** AWS reads an account principal back as its root ARN, a form it refuses to take. */
function withAccountPrincipals(document: Bag): Bag {
  const account = (value: unknown): unknown =>
    typeof value === 'string' ? value.replace(ROOT_ARN, '$1') : value;
  const principal = (value: unknown): unknown => {
    if (!isBag(value) || value['AWS'] === undefined) return value;
    const aws = value['AWS'];
    return { ...value, AWS: Array.isArray(aws) ? aws.map(account) : account(aws) };
  };
  const statement = (s: unknown): unknown => {
    if (!isBag(s)) return s;
    const out = { ...s };
    for (const key of ['Principal', 'NotPrincipal']) if (key in out) out[key] = principal(out[key]);
    return out;
  };
  const statements = document['Statement'];
  return {
    ...document,
    Statement: Array.isArray(statements) ? statements.map(statement) : statement(statements),
  };
}

export async function applyResourcePolicy(
  provider: LogsLogGroupProvider,
  resourceArn: () => Promise<string>,
  desired: unknown,
  previous: unknown
): Promise<void> {
  if (JSON.stringify(desired) === JSON.stringify(previous)) return;
  const arn = await resourceArn();
  // AWS refuses a change of an existing policy without its revision.
  const live = await livePolicy(provider, arn);
  const revision = live?.revisionId !== undefined && { expectedRevisionId: live.revisionId };
  const liveDocument = parsed(live?.policyDocument);
  // Dropping what AWS added for log delivery would stop another service's logs. `previous` holds
  // such a statement only when the template declared it.
  const kept = addedByLogDelivery(liveDocument, desired || previous, arn);
  if (!desired && kept.length === 0) {
    if (live === undefined) return;
    await provider.logsClient.send(
      new DeleteResourcePolicyCommand({ resourceArn: arn, ...revision })
    );
    return;
  }
  const own = desired ? parsed(desired) : { ...(liveDocument as Bag), Statement: [] };
  const document = isBag(own)
    ? withAccountPrincipals(
        kept.length === 0 ? own : { ...own, Statement: [...listOf(own['Statement']), ...kept] }
      )
    : own;
  await provider.logsClient.send(
    new PutResourcePolicyCommand({
      resourceArn: arn,
      policyDocument: typeof document === 'string' ? document : JSON.stringify(document),
      ...revision,
    })
  );
}
