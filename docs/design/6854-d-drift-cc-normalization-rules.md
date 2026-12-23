---
title: "Design: the drift command's comparison steps and the Cloud Control read-back tables, and what each may equate (#6854)"
unlisted: true
---

# Design: the drift command's comparison steps and the Cloud Control read-back tables, and what each may equate (#6854)

This page is the `cdkd drift` command and Cloud Control slice of the
normalization audit (#6852 covers `src/analyzer/`, in its own page in this
directory). It lists every rule the drift command
applies outside the analyzer before it compares, the sibling-owned member
strips, and the Cloud Control read-back tables: what each equates, the AWS
behavior that makes the two spellings one value, and the boundary.

A rule may equate two values only when AWS treats them as one; where AWS
behavior is unknown the values compare as different. A rule that only changes
what an update SENDS (the Cloud Control read-back tables) equates nothing in a
comparison; it is listed with the request it shapes.

Tests: `tests/unit/cli/drift-cc-normalization-boundaries-6854.test.ts` holds a
positive and a negative case per comparison rule, beside each rule's own suite
(named in the table).

## Measurements (us-east-1, 2026-11-23)

| Probe | Result |
| --- | --- |
| Role trust policy naming a role whose path is `/prodcase6854/`, with the path upper-cased | `MalformedPolicyDocument`: Invalid principal in policy |
| The same with the role name lower-cased | `MalformedPolicyDocument`: Invalid principal in policy |
| The same with no path | `MalformedPolicyDocument`: Invalid principal in policy |
| The exact ARN; then the role deleted | Accepted; afterwards the trust policy reads back the `AROA…` unique id |
| S3 bucket policy, path upper-cased / name lower-cased | `MalformedPolicy`: Invalid principal in policy (exact ARN accepted) |
| `GetRole` with the role name lower-cased | Answers the role, with its stored-case ARN |
| `AddUserToGroup` with the group and user names lower-cased | Accepted; `ListGroupsForUser` and `GetGroup` answer the stored case |

Every probe resource was deleted afterwards and its absence checked.

## The rules

### Drift command steps (`src/cli/commands/drift/**`)

| Rule | Where | Why AWS treats the spellings as one | Boundary (what stays different) | Tests | Verdict |
| --- | --- | --- | --- | --- | --- |
| IAM unique id equals the principal's ARN (the live half) | `command.ts` `createIamPrincipalUniqueIdResolver` | IAM renders a role / user principal as `AROA…` / `AIDA…`; `GetRole` / `GetUser` prove the id belongs to the ARN. | The answer's ARN must equal the ARN being resolved (from either side) exactly. Another account, path, or a name or path in another case stays drift. IAM trust and S3 bucket policies refuse such an ARN (measured); other services are unmeasured, and a mismatch is reported, never hidden. | `drift-bucket-policy-recorded-principal-6680.test.ts` | Tightened: was case-insensitive |
| Derived Pattern B name | `compare.ts` `canonicalizeDerivedPatternBName` | Not an AWS equivalence: cdkd created the resource under the name its generator derives (legacy stack prefix, sanitize, truncate), and these names cannot change without replacement. | Only a live name the generator reproduces from the declared one under either prefix setting, in this stack's scope: another stack's prefix, another name, a case-only difference, a non-string or empty value stay drift. | `drift-derived-pattern-b-name.test.ts` | Keep |
| Rotation `AutomaticallyAfterDays` beside `ScheduleExpression` | `baseline-keys.ts` `stripDerivedEchoMembers` | Secrets Manager documents `AutomaticallyAfterDays` in a read as calculated from the schedule, and refuses both in one request. | Only beside a non-null `ScheduleExpression`, only for `AWS::SecretsManager::RotationSchedule`. Set alone it stays compared; the expression is always compared. | `drift-rotation-schedule-echo-6497.test.ts`, boundaries suite | Keep |
| Scheduled action `StartTime` beside `Recurrence` | `baseline-keys.ts` `stripDerivedEchoMembers` (top-level, `undeclaredOnly`) | AWS computes `StartTime` from `Recurrence` and advances it after every run (measured, #7212); a past one is refused on write. | Only when the record's `properties` do not declare `StartTime`, only for `AWS::AutoScaling::ScheduledAction`. A declared one stays compared. | `drift-scheduled-action-start-time-7212.test.ts` | Keep |
| A key the readback omits at its default | `revert-payload.ts` `withAbsentDefaultKeys` | Not an equivalence: it adds the key to the comparison. The provider hook naming the keys (`getDriftAbsentMeansDefaultKeys`) is audited with each provider. | Only a listed key the baseline lacks and AWS holds. | boundaries suite | Keep (compares more) |
| Key order | `revert-payload.ts` `deepEqualUnordered` | JSON objects are unordered. | Lists by position and length; `null`, absent and an `undefined` member differ; no type coercion; no case folding; two non-plain values (`Date`) are never proven equal. | boundaries suite | Keep |
| Inline policies paired by name in the plan | `plan.ts` `restoredInlinePolicies` | Display only: names a policy the revert restores. | A pair whose documents differ is listed. | `drift-plan-grant-members-6627.test.ts` | Not an equality rule |
| Read-only schema positions | `baseline-keys.ts` `readOnlyUncomparedDriftPaths`, `read-only-properties.ts` `getReadOnlyPropertyPaths` | CloudFormation drift compares only what a template can declare, and a registry `readOnlyProperties` position cannot be declared. | Only exact undeclared read-only paths of a Cloud Control readback; a declared one, a writable sibling of a read-only leaf, and a path through a list stay compared; an unreadable schema skips nothing. | boundaries suite | Keep (CloudFormation parity) |

### Uncompared keys (`src/cli/commands/drift/baseline-keys.ts`, `not-compared-policies.ts`)

Each of these leaves a key out of one resource's comparison. None equates two
values; each is listed with why leaving the key out hides nothing
CloudFormation drift would report.

| Rule | Where | Why it is not reported | Boundary (what stays compared) | Tests | Verdict |
| --- | --- | --- | --- | --- | --- |
| Keys another writer fills, undeclared | `undeclaredUncomparedDriftKeys` (`UNDECLARED_UNCOMPARED_KEYS`, #5741) | Bucket `NotificationConfiguration`, event bus `Policy`, managed policy `Roles` / `Users` / `Groups`, instance `BlockDeviceMappings` are written by other resources or tools; CloudFormation drift compares only declared properties. | A key the template declares is compared. | `drift-undeclared-uncompared-keys.test.ts` | Keep (CloudFormation parity) |
| Undeclared captured-empty keys | `drift-calculator.ts` `undeclaredEmptyObservedKeys` | A sibling or AWS fills many such keys after capture (#1498); CloudFormation compares only declared properties. | Every key in `UNDECLARED_EMPTY_COMPARED_KEYS` (#6651) is compared: AgentCore runtime configurations, IAM user `LoginProfile`, and CodeCommit `Triggers` (only `PutRepositoryTriggers` writes them; a `[]` put clears them, measured). | `drift-undeclared-empty-compared-6651.test.ts`, boundaries suite | Tightened (CodeCommit `Triggers`) |
| A pre-fix baseline the live resource and template agree against | `preFixBaselineUncomparedDriftKeys` (#5749, #6604, #6609) | Skipped only while the live value is the declared one (event source mapping `Enabled`, a table or queue / topic policy, own-write members, IAM lists, security group rules, `Tags`): CloudFormation compares live against the template, so it reports nothing either. | A live value other than the declared one; a recorded unique-id principal against a live ARN (#6680); an IAM list that is a superset or subset. Blind spot: an accepted change undone outside cdkd. | `drift-esm-enabled-baseline-heal.test.ts`, `drift-prefix-heal-recorded-unique-id-6680.test.ts`, `policy-baseline-after-own-write-6609.test.ts` and its slice suites | Keep (CloudFormation parity) |
| A stale table resource policy | `staleTablePolicyBaseline` (#6604) | `GetResourcePolicy` lags a put or delete, so the baseline could hold the replaced policy; skipped only while the live table holds the declared policy, or none is declared and none is live. | Any live policy other than the declared one. | `dynamodb-table-provider-table-policy-baseline-6604.test.ts` | Keep (CloudFormation parity) |
| Managed policy ARNs a same-stack policy reports | `not-compared-policies.ts` `notComparedManagedPolicyArns` (#6697) | Not a skip: it keeps an ARN COMPARED on the principal when that policy's own comparison did not run (read failed, aborted, refused). | A policy compared `clean` or `drifted` reports its own attachments. | `drift-not-compared-policies.test.ts` | Keep (compares more) |

### Sibling-owned member strips

A member another resource of the same stack writes onto the parent is removed
from both sides of the parent's comparison; the sibling resource compares it
as its own resource. A member the parent's template also declares stays
compared.

| Rule | Where | Why | Boundary | Tests | Verdict |
| --- | --- | --- | --- | --- | --- |
| Managed policy ARNs a sibling `AWS::IAM::ManagedPolicy` attaches | `iam-sibling-managed-policies.ts` `withoutSiblingAttachedArns`, `collectPrincipalsAttachingPolicy` | The attachment is that policy's own `Roles` / `Users` / `Groups`. | Exact ARN and principal name; IAM holds no duplicate attachment. | `drift-iam-sibling-managed-policy-6324.test.ts`, boundaries suite | Keep |
| Groups a sibling `AWS::IAM::UserToGroupAddition` adds | `iam-sibling-managed-policies.ts` `collectGroupsAddedBySiblings`, `withoutSiblingOwned` (`foldCase`) | IAM resolves `AddUserToGroup` names ignoring case and reports the stored case (measured); group and user names are unique ignoring case. | Case only; any other spelling stays compared. | boundaries suite | Keep |
| Security group rules a standalone `SecurityGroupIngress` / `Egress` authorizes | `sg-sibling-rules.ts` `sgRuleOwnershipIdentity` | EC2 identifies a rule by protocol, ports and peer, refusing a second rule differing only in `Description`; protocol numbers and names and a numeric port string are CloudFormation spellings of one value. | Exact peer strings for a group id or name and a prefix list; a CIDR keyed as EC2 stores it (`sgCidrKey`, go-to-k/cdkd#6854 lane B: EC2 stores `10.0.0.5/24` as `10.0.0.0/24` and IPv6 compressed and lower-cased, refuses a second rule at another spelling of one network as `InvalidPermission.Duplicate`, and refuses a leading-zero octet or a digit-less prefix as malformed, measured us-east-1 2026-11-23; another network or prefix, and a refused spelling, stay apart); exact parent group id; the peer owner id is not in the identity (`sg-` ids are unique in the region); a redacted or unparsable identity owns nothing. `Description` is compared on the standalone rule's own record. | `sg-sibling-rules-6418.test.ts`, boundaries suite | Keep |
| Table rows (ECS capacity provider associations, SNS subscriptions, lifecycle hooks, EMR task groups / fleets, EC2 attachments, EIP association) | `sibling-owned-members.ts`, `sibling-owned-members/rows.ts` | Each row's member is the sibling resource's configuration, compared on that resource. | Exact identity strings, counted as a multiset. An ECS `Cluster` ARN is matched by name only, since ECS refuses an association across accounts or regions. | `sibling-owned-members-6610.test.ts` | Keep |
| IAM inline policies a sibling `AWS::IAM::Policy` (or `RolePolicy` / `UserPolicy` / `GroupPolicy`) writes | `sibling-owned-members/rows.ts` | The member is the sibling policy's own configuration. Identity is `PolicyName` plus the key-sorted JSON of the document, a JSON-string document parsed first: IAM stores the document as JSON, so the string and object spellings and key order are one document. | Statement and array order are not folded; a changed document is another identity and stays compared. Residual: a baseline member whose name a sibling writes is dropped by name when the live read has none of that name (#6616's known limit). | `sibling-owned-members-6610.test.ts` | Keep |

### Cloud Control read-back

| Rule | Where | What it does | Boundary | Tests | Verdict |
| --- | --- | --- | --- | --- | --- |
| AWS-managed field strip | `src/analyzer/cc-api-strip.ts` | Removes timestamp, owner and generated-id names from the AWS side of a Cloud Control fallback readback (an SDK provider with no read and not deny-listed; `AWS::AppConfig::Environment` was one until its provider gained a read, #7538). | AWS side only, so a baseline holding the name reports it as removed, never equal. Nothing at or below a user-keyed free-form map (`Tags`, `Parameters`, `Variables`, `DockerLabels`, ...) is stripped: there the name is the user's key (cdk-real-drift's `FREE_FORM_MAP_PARENTS`). | `cc-api-strip.test.ts`, boundaries suite | Tightened (free-form maps) |
| Declared write-only properties on a template-only baseline | `baseline-keys.ts` `writeOnlyDriftPaths`, `compare.ts` | A Cloud Control read never returns a write-only property, and CloudFormation drift does not compare one. | Only a Cloud Control read of a record with no observed baseline; a path through a list too (#8428, `write-only-gaps.ts`); an unreadable schema skips nothing. An SDK read leaves out only its provider's unknown paths, a `*` one from both sides. | `drift-write-only-template-baseline-6854.test.ts`, `drift-write-only-gaps-population.test.ts` | Added (was phantom drift) |
| Read-back defaults | `cc-read-back-default-paths.ts` | Update send-side: omits a measured read-back value the update API refuses. | A row with a measured `value`: only that exact value, normally when the patch does not touch the path and the desired bag lacks it or holds that value; pruned from inside an ancestor `add` / `replace` op that carries it (#7212). An `anyValueWhenUndeclared` row (a scheduled action's computed `StartTime`, a FARGATE job definition's platform version, #8165) is removed whatever its value, only while the desired bag lacks it, and never pruned from an ancestor op (that op carries the template's value). A row with `onlyWhenPatched` applies only to a patch that writes that property (#8876). A `*` segment matches each array element. An `anyValueWhenUndeclared` row uses the live list (`EcsProperties.TaskProperties[*].PlatformVersion`, #8165). An always-invalid placeholder such as an empty Image Builder `AmiTags` map (#8219) is pruned from the live list or the list a revert writes, regardless of order. A list written by the template is sent as declared. Neither wildcard uses `revertRefusedUnless`. On `drift --revert` a `revertRefusedUnless` path (an EBS volume's `Iops` / `Throughput`) is removed, its ops dropped, beside a sibling value the update refuses it with (gp2, #7237), and pruned from inside an ancestor op that carries it (a Glue catalog's KMS key ids beside `DISABLED` / `false`, #7241). A path under one an earlier entry removes is not removed again (a VPC Lattice association's undeclared `DnsOptions` and its domains, #8055). | `cc-read-back-default-paths-6676.test.ts`, `cc-read-back-default-paths-7212.test.ts`, `cc-read-back-default-paths-7237.test.ts`, `cc-read-back-default-paths-7241.test.ts`, `cc-read-back-default-paths-8055.test.ts`, `cc-read-back-default-paths-8165.test.ts`, `cc-read-back-default-paths-invariant.test.ts` | Not an equality rule |
| Empty read-back keys | `cc-read-back-empty-keys.ts` | Update send-side: omits an empty read-back value the update API refuses. | Only listed keys, only an empty live value; a `""` over a live non-empty string is sent. | `cc-read-back-empty-keys-6569.test.ts` | Not an equality rule |
| Exclusive read-back keys | `cc-read-back-exclusive-keys.ts` | Update send-side: removes the read-back spelling when the patch touches the write-only key AWS refuses beside it. | Only when the patch has an op of any kind on or under a listed write-only key (#8046) and nothing declares the read-back key: the template on `drift --revert` (#8659), where a read-back op on that key instead drops the grafted write-only ops. | `cc-read-back-exclusive-keys-6818.test.ts`, `cc-patch-paths-8046-8048.test.ts` | Not an equality rule |
| Respelled declared strings | `cc-read-back-respelled-strings.ts` | Update send-side: sends the template's spelling of a string the read model respells (an Amplify app's YAML `CustomHeaders` read back as JSON, #8168). | A measured key (`CC_READ_BACK_RESPELLED_KEYS`) is sent up front whenever no op touches it: the declared string when the live string differs, and a `remove` of the live string while the template does not declare the key. The class net acts only after a content refusal of a deploy or rollback replay: one re-send with every declared top-level document string (YAML / JSON mapping or sequence) the read model respells, outside create-only / read-only / write-only / immutable keys. Neither layer runs on `drift --revert` or a protection flip; `drift --revert` sends a drifted measured key as declared when it parses to the baseline, else the baseline wrapped in the row's `readBackUnwraps` key, and `drift` compares a measured key by parsed value (`drift-respelled-documents.ts`, #8183). The class net never re-sends scalars, nested strings or in-array strings. | `cc-read-back-respelled-strings-8168.test.ts` | Not an equality rule |
| Declared read-only paths | `cc-declared-read-only-paths.ts` | Update send-side: drops a read-only value the template declares from both sides, as CloudFormation ignores it (#8048). | Only schema read-only paths a dotted path spells; an object emptied by the drop goes too. | `cc-patch-paths-8046-8048.test.ts` | Not an equality rule |
| Denied identity read | `identity-read-denied.ts` | Classifies an authorization refusal of a delete's identity read; credential and clock failures are not denials. | Classification only. | `loggroup-sfn-ecr-recorded-identity-6665.test.ts` | Not an equality rule |
