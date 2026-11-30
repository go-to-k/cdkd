#!/usr/bin/env node
/**
 * scripts/build-scenario-coverage-matrix.ts
 *
 * Builds a `(canonical real-AWS scenario tag) -> (integ fixture)`
 * coverage map by reading per-fixture sidecar `.scenarios.json` files
 * and producing a markdown + json report.
 *
 * Mirrors the structural shape of build-integ-coverage-matrix.ts (the
 * provider-coverage Phase 1 tool). Differences:
 *
 *   - Phase 1 (provider-coverage) covers "did anyone exercise THIS AWS
 *     resource type at all?" — axis is the type registry.
 *   - Phase 2B (this script) covers "did anyone exercise THIS real-AWS
 *     regression pattern?" — axis is a curated taxonomy of patterns
 *     cdkd has historically broken (Lambda ENI release, NAT GW cleanup,
 *     cross-stack ImportValue, etc.).
 *
 * The two are complementary: a fixture can register-cover the AWS::Lambda
 * type without exercising the VPC-Lambda-ENI-release pattern, and a
 * pattern can affect multiple resource types at once.
 *
 * Inputs:
 *   - tests/integration/<fixture>/.scenarios.json (optional):
 *       { "scenarios": ["vpc-lambda-eni-release", "nat-gateway-cleanup"] }
 *     Empty `[]` = "intentionally no canonical scenario applies".
 *     Absent file = "not yet annotated"; surfaced as un-annotated.
 *   - KNOWN_SCENARIOS (this file): the canonical taxonomy. Each entry
 *     has a one-line description. A sidecar tag not in this set is
 *     rejected at parse time as a typo.
 *
 * Outputs:
 *   - docs/_generated/scenario-coverage.json: machine-readable matrix.
 *   - docs/scenario-coverage.md:              markdown report.
 *
 * Run from the repo root:
 *   node --experimental-strip-types scripts/build-scenario-coverage-matrix.ts
 *   (or: vp run scenario-coverage)
 *
 * Why a visibility report and not a commit-time gate:
 *   - Many cdkd fixtures legitimately exercise no canonical scenario
 *     (they're per-service smoke tests). Gating commits on "every new
 *     fixture must tag a scenario" would force false annotations or
 *     add per-fixture allowlist friction.
 *   - The intended consumer is the contributor reviewing "does THIS
 *     real-AWS pattern have a backstop?" — a question that benefits
 *     from a periodic regen + read rather than a fail-the-commit gate.
 *
 * CI auto-regen check (mirrors #399 for integ-coverage / #422 for
 * audit-provider-coverage): `vp run scenario-coverage` + `git diff
 * --quiet docs/_generated/scenario-coverage.json docs/scenario-coverage.md`
 * fails CI if a fixture sidecar was added without regenerating the
 * report. Wired in .github/workflows/ci.yml.
 *
 * Adding a new scenario:
 *   1. Add an entry to KNOWN_SCENARIOS with a one-line description.
 *   2. Tag the existing fixtures that exercise it (sidecar JSON or
 *      a new fixture).
 *   3. `vp run scenario-coverage` to regenerate.
 *
 * Removing a scenario (rare):
 *   - Remove from KNOWN_SCENARIOS. Any sidecar still referencing it
 *     will fail the parse-time validator on the next CI / pre-commit
 *     regen, surfacing the cleanup site list.
 */

import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, dirname, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { githubTree, githubBlob } from './github-links.ts';
import { escapeCell } from './markdown-table.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '..');

const INTEG_DIR = join(REPO_ROOT, 'tests/integration');
const OUTPUT_JSON = join(REPO_ROOT, 'docs/_generated/scenario-coverage.json');
const OUTPUT_MD = join(REPO_ROOT, 'docs/scenario-coverage.md');
const SIDECAR_NAME = '.scenarios.json';

/**
 * Canonical taxonomy of real-AWS regression patterns cdkd has
 * historically broken or that warrant explicit backstops. Each tag
 * names a CONCRETE failure mode, not a service. Adding a tag should
 * answer the question "what bug would surface if the only fixture
 * carrying this tag stopped exercising it?".
 *
 * Tag naming convention:
 *   - lowercase-hyphenated.
 *   - prefix the affected subsystem when the scope is local (`local-`,
 *     `state-`, `multi-stack-`).
 *   - describe the PATTERN, not the resource type (e.g.
 *     `vpc-lambda-eni-release`, not `lambda-vpc-config`).
 */
const KNOWN_SCENARIOS: Record<string, string> = {
  // ---- Real-AWS DAG / eventual-consistency patterns ----
  'vpc-lambda-eni-release':
    'Lambda hyperplane ENI cleanup after DeleteFunction (5-30 min eventually consistent).',
  'nat-gateway-cleanup':
    'NAT Gateway destroy + dependent route cleanup (unconditional `waitUntilNatGatewayDeleted` on destroy).',
  'lambda-vpc-subnet-sg-deletion-order':
    'Subnet/SecurityGroup must delete AFTER Lambda::Function to avoid ENI DependencyViolation.',
  'elbv2-listener-tg-lb-deletion-order':
    'ELBv2 destroy ordering web: Listener/ListenerRule before TargetGroup (ResourceInUse), TG + Listener before the LoadBalancer, and the LB hyperplane ENI + registered-target ENI release before Subnet/SecurityGroup delete (DependencyViolation).',
  'iam-policy-propagation-retry':
    'CREATE retry with exponential backoff after IAM-EC2/Lambda eventual-consistency race.',
  'sg-circular-dependency':
    'Circular Security Group reference (SG-A ingress from SG-B AND SG-B ingress from SG-A) modeled via standalone AWS::EC2::SecurityGroupIngress resources. DAG builder must not raise a false cycle; destroy must revoke both ingress rules BEFORE deleting either SG (SecurityGroup-after-SecurityGroupIngress implicit-delete-dep) or AWS rejects DeleteSecurityGroup with DependencyViolation.',
  'iam-fresh-role-immediate-assume':
    'Race detector: SEVERAL brand-new IAM roles each consumed within ~1s by a DIFFERENT service in ONE deploy (Lambda exec role -> CreateFunction; SFN role -> CreateStateMachine; EventBridge target role -> PutTargets; fresh principal -> SQS QueuePolicy + SNS TopicPolicy). Deploy SUCCESS is the pass condition — a failure is an unprotected consumer racing IAM propagation (the narrow #794/#805/#756 fixes cover only a few consumers).',
  'fresh-principal-consumer-race':
    'A consumer resource created moments after the fresh principal/resource it references in the SAME deploy: IAM InstanceProfile -> EC2 Instance (RunInstances validates the profile), Lambda::Permission granting a fresh S3 source (AddPermission validates SourceArn + function), S3 BucketPolicy referencing a fresh role principal ("Invalid principal in policy"), KMS key policy referencing a fresh role (CreateKey validates principals). Each is a distinct propagation-race edge from the original IAM-propagation-stress integ (Lambda exec role / SFN role / EventBridge target / SQS+SNS policy, #839). Pass condition = deploy SUCCEEDS, so the fixture is a race detector for missing transient-retry coverage in src/deployment/retryable-errors.ts.',
  'cdk-defensive-vpc-deps-relax':
    'CDK-defensive route DependsOn relaxation for VPC Lambda parallelization.',

  // ---- Intrinsic-function resolution patterns ----
  'intrinsic-hard-arg-shapes':
    'Resolver correctness on the harder / less-common intrinsic arg shapes feeding real resource values: `Fn::Select` over a list-returning intrinsic (`Fn::GetAZs` / `Fn::Split`), `Fn::FindInMap` enhanced 4th-arg `{DefaultValue}` + `Ref`-driven top key, `Fn::GetAtt` with a `Ref`-valued attribute name, the `Fn::Sub` `${!Literal}` escape, `Fn::Base64` of an intrinsic, a triple-nested `Fn::If`-in-`Fn::Sub`-in-`Fn::Join`, and `Fn::Cidr` IPv6. Sibling of `intrinsics-torture` (which found bug #838).',
  'deep-getatt-chain-resolution':
    'Long GetAtt chain where each resource POST-CREATE attribute (ARN / generated name only known after the AWS create call) feeds the next resource property, spanning a SDK + CC-API type mix. A wrong / late attribute resolution on either path (SDK `attributes` write or CC-API stored attributes + `constructAttribute` fallback) is pinpointed by the failing link. Critical hop: an unregistered CC-API type (`AWS::CloudWatch::CompositeAlarm`) whose `Arn` feeds downstream SDK-resource properties (issue: deep-getatt-chains fixture).',

  // ---- Cross-stack reference patterns ----
  'multi-stack-getstackoutput':
    'Cross-stack `Fn::GetStackOutput` weak reference resolution (cdkd-specific, no CFn Export).',
  'getstackoutput-cross-region':
    'Cross-REGION `Fn::GetStackOutput` (cdkd-specific): a CONSUMER stack deployed in region Y reads a PRODUCER stack output from region X via the `Region` argument. Works same-account because the cdkd state bucket is account-scoped (not region-scoped) — the resolver reads `cdkd/{Producer}/{regionX}/state.json` from the same bucket the consumer state lives in. No CFn equivalent (CFn Exports are region-scoped).',
  'destroy-manifest-dependents':
    'Destroy along the cloud assembly\'s stack dependencies (issue #6115): a dependency that is NOT an `Fn::ImportValue` -- a `crossRegionReferences` strong reference (CDK\'s `Custom::CrossRegionExportWriter` / `Reader`) or an explicit `addDependency()` -- widens `cdkd destroy <producer>` to the deployed dependents and destroys them first; `-e` / `--exclusively` keeps to the named stacks, and two named stacks are destroyed dependent first.',
  'destroy-targeted-region':
    'Destroy acts only in the region it targets (issue #7430): a stack pinned to `env.region`, or an env-agnostic stack with a named `--region`, whose name has state only in ANOTHER region is skipped with a warning and that deployment is left untouched, as `cdk destroy` finds no stack there; destroying from the deployed region still removes it.',
  'multi-stack-importvalue-strong-ref':
    'Cross-stack `Fn::ImportValue` strong-reference + persistent exports index (schema v4 imports[]).',
  'cfn-fallback-cross-stack':
    'CloudFormation fallback for cross-stack references (issue #1697): a cdkd-deployed consumer references a producer stack managed by CloudFormation ONLY (no cdkd state record) — `Fn::ImportValue` via the `ListExports` fallback AND `Fn::GetStackOutput` via the `DescribeStacks` outputs fallback — plus the weak-reference contract (no imports[]/outputReads[] recorded) and the `--no-cfn-fallback` opt-out failing at resolve time.',
  'multi-stack-outputs-only-export':
    'Outputs-only change on an already-deployed producer (issue #875): a downstream consumer starts referencing the producer, so CDK synth adds a new Output/Export to the producer WITHOUT changing any of its resources. The producer redeploy is a no-op at the resource level but must still persist the new export to state + the exports index, otherwise the consumer (deployed with --exclusively, so the producer is not redeployed to paper over the gap) fails to resolve its Fn::ImportValue. Also covers the PREVIEW half (issue #1921): `cdkd diff` must report the Outputs-only change — human Outputs section naming the `[export]` row, `--fail` exiting 1, and the entry in `--json` `outputChanges` — where it previously printed "No changes detected" and exited 0, steering the user away from the deploy that publishes the export; paired with a negative arm requiring the freshly-deployed producer to still diff clean.',
  'sdk-ccapi-crossref-boundary':
    'Heterogeneous SDK-Provider <-> Cloud Control API routing in ONE stack with `Ref` / `Fn::GetAtt` cross-references crossing the boundary in BOTH directions — an SDK-routed consumer reads a CC-routed producer, AND a CC-routed consumer reads an SDK-routed producer — against two kinds of CC-provisioned resource: a type with no SDK provider (pure Cloud Control fallback, read-only attribute via the CC read-back) and an SDK-registered type moved onto Cloud Control with `--recreate-via-cc-api`. Neither depends on a property the SDK provider leaves unhandled. Also covers the CC delete path bypassing the SDK provider delete().',

  // ---- Dynamic reference patterns ----
  'dynamic-reference-resolution':
    'CloudFormation dynamic references (`{{resolve:secretsmanager:...}}` / `{{resolve:ssm:...}}` / `{{resolve:ssm-secure:...}}`) resolved by cdkd itself (`resolveDynamicReferences`) BEFORE the property reaches the provider — JSON-key (`:SecretString:<key>`), whole-secret, and version-stage forms + plaintext SSM param; the deployed resource carries the RESOLVED value, never the literal token. Secret-bearing references are additionally REDACTED back to their expression in persisted state, decided by the parameter TYPE rather than the spelling: an `ssm:` reference to a SecureString parameter is redacted (issue #1901) while a String parameter beside it stays resolved. `ssm-secure:` is secret by SPELLING (issue #2482): its whole, embedded and `<name>:<version>` forms decrypt to the SecureString value and persist as the expression, with the parameter seeded out of band because CloudFormation cannot create a SecureString.',

  // ---- Custom Resource patterns ----
  'custom-resource-async-poll':
    'Custom Resource backed by Lambda + cfn-response via S3 pre-signed URL polling.',
  'vpc-lambda-cr-race':
    'Custom Resource invocation against a VPC Lambda mid-deploy (ENI-attach race window).',
  'custom-resource-getatt-data':
    "Custom Resource response `Data` consumed via `Fn::GetAtt(CR, 'Data.<key>')` / `Fn::GetAtt(CR, '<key>')` into ANOTHER resource's property (e.g. an SSM Parameter Value) — the fragile CR response-Data attribute path (#756 / #804: CR attributes only exist after the CR Lambda runs). Asserts the dependent's on-AWS value equals the value the CR handler returned, across multiple Data keys + an explicit dependent->CR dependency. A second custom resource carries the `NoEcho: true` arm (issue #2274) through the SIMPLE-HANDLER response shape, asserting both directions at once: the dependent's live SSM value is the real token, while the CR's `attributes`, the dependent's `properties`, `state.outputs` and the whole state blob hold none of it -- with the non-`NoEcho` resource above as the in-fixture negative control. An embedded arm (issue #2453) adds a parameter and an output that build a longer string around the token, asserted `***` WHOLE in state and the full string on AWS, and a second deploy with a rotated token (`CDKD_TEST_NOECHO_SEED`) that must reach AWS through both dependents while neither token reaches state.",
  'destroy-interrupt':
    'Graceful SIGINT on destroy (#816 — first Ctrl-C drains in-flight deletes, flushes trimmed state, releases the lock, exits non-zero; no 30m stranded lock) + Custom Resource replay fail-fast on re-run (#804 — the CR delete does NOT stall ~10 minutes invoking GetFunction against the already-deleted backing Lambda; the re-run resumes cleanly and quickly).',
  'deploy-force-quit-rollback':
    'Force-quit (two SIGINTs) and a closed terminal (a killed pseudo-terminal: SIGHUP, then EIO on every write) mid-deploy (#6894) — while a custom resource\'s 90 s update is in flight, the deploy exits after writing an `interrupted` rollback-journal segment (the completed updates, plus the in-flight custom resource as a failed operation); `cdkd force-unlock` + `cdkd rollback --force` put the SSM parameter, the SQS queue\'s visibility timeout and the Lambda environment back to v1.',

  // ---- Migration patterns ----
  'export-to-cfn-handover':
    'cdkd → CloudFormation migration via 2-phase IMPORT changeset + phase-2 UPDATE.',
  'migrate-from-cfn-handover':
    'CloudFormation → cdkd migration via `--migrate-from-cloudformation` (UpdateStack with Retain + DeleteStack).',
  'auto-import-cfn-generated-name':
    '`cdkd import` AUTO mode (no `--resource`, no `--migrate-from-cloudformation`) adopting a resource whose physical name CloudFormation GENERATED, after an upstream `cdk deploy`. Pins issue #1128: auto mode resolves ids by the template name property, then an `aws:cdk:path` tag walk that CANNOT match on real AWS (AWS rejects `aws:`-prefixed tag writes; CloudFormation keeps the value in template `Metadata` without promoting it to a tag), so a CFn-generated name returned `not found` until auto mode learned to consult `DescribeStackResources`. The fixture deliberately sets NO explicit physical name and passes NO override flag — both pre-existing import integs pass one of those and therefore never exercised this path, which is why the defect survived four rounds of #1091 tag-walk work.',
  'auto-import-composite-physical-id':
    "`cdkd import` AUTO mode adopting a resource whose cdkd physicalId is a COMPOSITE (`<databaseName>|<tableName>`) while CloudFormation's is a single bare segment (the table name). Pins issue #1651, the sibling of #1128 one layer down: #1128 fixed the RESOLUTION of a CFn-generated id, this is the provider REJECTING an id auto mode had already resolved — `importTable` split the bare form on `|`, found no second segment, and returned `not found` without calling AWS, so every `cdk deploy`-managed `AWS::Glue::Table` was unadoptable while the error told the user to pass the id it had just refused. The fixture renders `DatabaseName` as a `Ref` to the sibling database (what CDK emits, and the reason a bare table name can be paired with a database at all — `AWS::Glue::Database`'s CFn physicalId IS the database name, so the overrides map resolves the Ref to a literal before `provider.import()` runs), asserts CloudFormation's reported id carries no `|` before relying on it, and asserts the ADOPTED id is the COMPOSITE — recording CFn's bare name would look like success while leaving a state row that update / delete / getAttribute / readCurrentState cannot split.",
  'selective-import-attribute-persistence':
    'Selective `cdkd import --resource <LogicalId>=<physical>` adoption of an already-deployed resource whose provider `import()` returns a NON-EMPTY `attributes` map, asserting the map is persisted into the state row (issue #1098: `buildStackState` hardcoded `attributes: {}` and dropped it, leaving an adopted resource with no `Fn::GetAtt` backing while a deployed one had it). Uses `AWS::IAM::ManagedPolicy` (`import()` -> `{ PolicyArn }`) after a `cdkd state orphan` drops state while leaving the AWS resource live. Distinct from `migrate-from-cfn-handover`, which covers the CFn retirement path rather than the state-row shape.',
  'nested-stack-migrate-from-cfn':
    'CloudFormation → cdkd RECURSIVE nested-stack migration via `--migrate-from-cloudformation` (recursive DescribeStackResources walk, per-child v6 state writes, recursive DeletionPolicy: Retain injection, parent-side DeleteStack cascade). See #464 PR A.',
  'nested-stack-deep-deploy-cascade':
    'Recursive `cdk.NestedStack` deploy + destroy at depth >= 3 (root → child → grandchild → great-grandchild): per-level `<parent>~<logicalId>` v6 state-key derivation with populated `parentStack` / `parentLogicalId`, bidirectional cross-level refs (bottom-up `Fn::GetAtt` outputs AND top-down `Parameters` forwarding), `state list --tree` hierarchy rendering, and the full reverse-DAG destroy cascade that removes every level\'s resources + state files.',
  'cfn-macro-expansion':
    'CloudFormation macro / `Fn::Transform` expansion via transient CFn changeset round-trip (SAM, AWS::Include, AWS::LanguageExtensions, custom macros). See `docs/design/463-cfn-macros.md`.',

  // ---- Conditions / intrinsic-function patterns ----
  'conditions-and-if':
    'CloudFormation Conditions section + resource-level `Condition:` key + `Fn::If` / `Fn::Equals` / `Fn::And` / `Fn::Or` / `Fn::Not` evaluated by cdkd itself. Two deploys flip a CDK-context-driven CfnParameter Default so the SAME stack is asserted in both settings: condition-gated resource creation (PRESENT vs ABSENT on AWS), `Fn::If` property + tag branch values reaching AWS, and `Fn::If` -> `AWS::NoValue` genuinely OMITTING a property.',
  'raw-cfn-template-diff-parity':
    'Raw CloudFormation template (CfnInclude) carrying Parameters w/ defaults + Mappings + Conditions on resources AND outputs: deploy resolves them, a no-op `cdkd diff --fail` must exit 0 (no phantom replacement / phantom create — #1027), an inlined-parameter change updates in place, and a condition-false Output is skipped without a `Failed to resolve output` warn (#1028).',
  'conditions-update-semantics':
    'Harder CloudFormation-Conditions-on-UPDATE semantics beyond the simple flip in `conditions-and-if` (which surfaced #840). A CDK-context phase flip (-c phase=a|b) redeploys the SAME stack in place and asserts: a resource that MOVES gating conditions (IsPhaseA-gated -> condition-false -> DELETED) and its reverse (IsPhaseB-gated absent -> CREATED); `Fn::If` -> `AWS::NoValue` REMOVING a nested property block (SQS RedrivePolicy) on an in-place UPDATE (same physical id, not a replacement); a condition-gated OUTPUT present vs absent in cdkd state outputs; a `DependsOn` to a condition-EXCLUDED resource being dropped (the depender still deploys); and a `Ref` to a condition-excluded resource living inside another condition-excluded resource (both pruned together, no dangling-ref crash).',

  // ---- Drift / state patterns ----
  'drift-revert-roundtrip':
    'cdkd drift detection + `--revert` round-trip via each provider.update().',
  'warn-arm-effective-properties':
    'A provider warn arm that SKIPS or SUBSTITUTES a malformed DECLARED value must record what it actually SENT (`effectiveProperties`), not the declared value. The deploy SUCCEEDS, so recording the declared bag makes state describe something AWS does not hold: `readCurrentState` can never match it, every later `cdkd drift` re-reports the same difference, and `drift --revert` re-issues the same skipped call (issues #1591 / #1612 / #1653 / #1654). Only a real deploy can produce the record and only a real read-side run can prove it converges, so a mocked client agrees with whatever wire assumption the author had. Covered arms: the DynamoDB GlobalTable `StreamSpecification` warn-and-SKIP (retains the PREVIOUS value; drops it when the previous side is malformed too) and the Lambda URL `AuthType` warn-and-SUBSTITUTE (records the previous value on the substituted arm, drops the key on the OMITTED arm) — each asserting the recorded value, the untouched LIVE resource, and that the corrected template then diffs clean against that record (a `cdkd drift` assertion would be vacuous here: drift prefers the `observedProperties` baseline, which is a live read and therefore matches AWS either way). The Lambda arm additionally asserts the security consequence directly (the URL is still IAM-guarded) and that a reverse-replacement replay of a record with no `AuthType` ANNOUNCES the PUBLIC default it falls back to.',
  'update-replace-breadth':
    'Second-deploy property mutation exercising BOTH cdkd update paths in one stack: in-place provider.update() (S3 versioning toggle / Lambda env+memory / IAM inline-policy edit / SecurityGroup ingress add — physical id unchanged) AND replacement (S3 BucketName change per the replacement-rules registry — new physical id, old resource cleaned up). Regression net for provider update() paths + #807 replacement propagation + #809 Cloud Control write-only-property UPDATE on non-ECS types.',
  'replacement-fanout-propagation':
    'Replacement propagation (#807) at FAN-OUT scale: ONE base resource (SNS Topic, TopicName change -> new ARN) referenced by MANY (10) dependents via Fn::Sub of its Ref (10 SSM Parameters + an SNS TopicPolicy). A second deploy with `-c phase=b` replaces the base; `promoteReplacementDependents` (src/analyzer/diff-calculator.ts) must propagate the new ARN to EVERY dependent so none keeps the stale phase-a ARN. Catches fan-out gaps the narrow ECS-only #807 case cannot.',
  'update-policy-mutations':
    'Second-deploy mutation of CloudFormation template-level ATTRIBUTES (not properties) across a CDK context flip (`-c phase=a|b`): (1) `UpdateReplacePolicy: Retain` orphan-on-replace — an S3 `BucketName` change forces replacement, the OLD physical bucket must be RETAINED on AWS (not deleted) while the new one is created; (2) `DeletionPolicy` flip DESTROY->RETAIN on an SSM Parameter — the final destroy must honor the CURRENT (Retain) policy and leave it on AWS; (3) `DependsOn` add/remove between SNS topics — a metadata-only change that must update successfully without replacing either topic; (4) metadata-only / no-op identical redeploy reporting `No changes detected`. Intentional orphans (Retain bucket + Retain param) are cleaned by captured physical id in the verify.sh trap. Regression net for `diff-calculator.ts` attribute diff + `deploy-engine.ts` Retain-on-replace / DeletionPolicy destroy-skip paths.',
  'drift-revert-array-canonicalization':
    'cdkd drift no-false-positive on tag-list / resource-id / ARN array REORDER (issue #802 `drift-normalize.ts` canonicalization) and on an unordered OBJECT array at a provider-declared path (issue #1620 — ELBv2 `TargetGroup.Targets`, asserted by TWO consecutive clean drift runs, since one run cannot detect a reorder disagreement), while still detecting real value / Action / SG-rule / added-target drift.',
  'remove-protection-bypass':
    '`--remove-protection` flag bypassing AWS-side deletion-protection on supported types.',
  'multi-region-state-key':
    'Same stackName + different regions = independent state files (`version: 2` region-prefixed key layout).',
  'state-bucket-region-resolve':
    'State-bucket S3 clients (state backend + lock manager) auto-detect bucket region via `GetBucketLocation` regardless of caller-profile region.',
  'exports-index-region-resolve':
    'Exports index store (`Fn::ImportValue` tracking, `_index/{region}/exports.json`) auto-detects the bucket region via `GetBucketLocation` before its write/remove, so a cross-region state bucket no longer hits S3 301 PermanentRedirect (issue #819).',
  'state-schema-migration':
    'Legacy v1 / v2 state schema auto-migrates on next write; old binary fails clearly on a newer schema.',
  'import-adopt-live-resource-roundtrip':
    'End-to-end `cdkd import` adoption of a LIVE AWS resource: drop the resource from cdkd state with `cdkd orphan` (AWS untouched), re-adopt it with `cdkd import --resource <logicalId>=<physicalId>`, then destroy THROUGH the re-adopted record. Exercises the provider `import()` + `readCurrentState()` pair (the `observedProperties` baseline seeded post-import) and the selective-mode merge that must preserve unlisted sibling rows. Distinct from `nested-stack-migrate-from-cfn`, which covers the `--migrate-from-cloudformation` path; NO fixture covered the plain adopt mode before (issue #1090).',
  'legacy-bucket-name-fallback':
    'New region-free `cdkd-state-{account}` vs legacy `cdkd-state-{account}-{region}` bucket fallback resolution.',
  // NOTE: `partial-create-cleanup` (post-`Create*` wiring failure issues
  // best-effort `Delete*` before re-throwing — PRs #374 / #377 / #378 /
  // #379 / #380) is INTENTIONALLY NOT a canonical scenario tag. The
  // behavior is exercised end-to-end at the unit-test level
  // (`tests/unit/provisioning/*-partial-create-cleanup.test.ts`, ~12
  // providers covered), and mid-create-wiring failure injection on real
  // AWS is impractical — there is no AWS-side way to deterministically
  // reject `applyTags` / `PutIntegrationResponse` / `RegisterScalableTarget`
  // mid-flight after the parent `Create*Command` already succeeded. Keeping
  // the tag in the canonical taxonomy would surface as a permanent orphan
  // on every regen, which dilutes the orphan-as-signal value of the
  // matrix. The unit-test coverage IS the structural guarantee here; the
  // matrix is the real-AWS regression layer above it.
  'deletion-policy-retain':
    'DeletionPolicy: Retain skip on destroy (schema v5 recorded value wins over template).',
  'deletion-policy-snapshot':
    'DeletionPolicy / UpdateReplacePolicy: Snapshot honored on delete (issues #1352 / #1354 / #1357): final EBS snapshot created + waited to completed on the deploy engine template-removal DELETE path, on the REPLACEMENT delete site (an immutable AvailabilityZone change under --force-stateful-recreation, unblocked by the #1356 EC2 Volume classification), and on the destroy-runner path; --skip-final-snapshot opt-out.',
  'deletion-policy-snapshot-heavy':
    'DeletionPolicy: Snapshot pre-delete machinery for the CC-routed name-keyed snapshot APIs (issue #1353): Redshift Cluster CreateClusterSnapshot + ElastiCache ReplicationGroup CreateSnapshot, both waited to available before the delete.',
  'deployment-events':
    'Structured deployment events to S3 + `cdkd events` command (issue #808): per-run `deployments/{runId}.jsonl` + `index.json` (separate key family from state.json, no schema bump), events survive `cdkd destroy`, and carry error + metadata ONLY (no resource properties / secrets).',
  's3-asset-deploy':
    'File/ZIP asset publishing during `cdkd deploy`: a multi-file local directory is zipped + uploaded to the CDK bootstrap asset bucket by `FileAssetPublisher` (content-addressed, skip-if-exists), the Lambda `Code.S3Bucket`/`Code.S3Key` ref is wired to the uploaded object (CodeSize proves it is NOT inline), AND a generic `s3_assets.Asset` upload is read back at runtime via cdkd-resolved bucket/key env vars. Bootstrap-bucket asset objects persist by design across destroy.',
  'rollback-failure-injection':
    'deploy-engine ROLLBACK path on a RICH multi-resource stack (VPC+SG+IAM Role+Lambda-in-VPC+SSM Parameter): a self-contained env-gated (`ROLLBACK_INTEG_FAIL`) failing SQS Queue (out-of-range messageRetentionPeriod) wired to depend on the fast siblings forces a deploy failure AFTER siblings complete; verify.sh asserts the completed siblings are rolled back (no orphan VPC/SG/ENI/Role/Lambda/SSM, state empty) and the #808 events captured RESOURCE_FAILED + ROLLBACK_* + RUN_FINISHED=FAILED.',
  'ordinary-create-name-cooldown':
    "An ORDINARY `cdkd deploy` (no --replace, no rollback, a fresh process that never deleted anything itself) creating a resource whose NAME is still held by a prior `cdkd destroy`'s asynchronous delete, and riding the cooldown out instead of failing the deploy (issue #2116). Distinct from `rollback-reverse-replacement-name-cooldown`, which covers the sites where cdkd ITSELF just deleted the name holder and therefore consults `isRecreateRetryableError`: this one covers the reachable destroy-then-redeploy dev loop, where the only thing that can absorb the window is the generic transient classifier plus the name-cooldown backoff grid. Pass condition = the redeploy exits 0 and prints `Deployment completed successfully`; coverage is confirmed separately from a --verbose retry line quoting the AWS cooldown message, since a fully-closed window produces the same exit code. CAVEAT on reading this row as coverage: the tag is claimed unconditionally by the fixture, but the arm is OPPORTUNISTIC -- the window is a ~23s real-AWS timing property that the fixture's preceding 200s bucket poll can outlast, so a given run reports either `OK: COVERED` or `INCONCLUSIVE`, and the latter is likely the common one. Nothing forces a re-run on INCONCLUSIVE. The standing backstop for the classifier and the 64s backoff grid is the unit suite (tests/unit/deployment/retryable-errors.test.ts + retry.test.ts), which runs every time; this row records that a real-AWS arm EXISTS, not that the last run exercised it.",
  'rollback-reverse-replacement-name-cooldown':
    "`cdkd rollback` reverse-replacement re-create through the SQS same-name ~60s deletion cooldown (issue #1206): a custom-named queue rename-replacement (create-only QueueName, --force-stateful-recreation) plus an injected failing resource under --no-rollback is reverted immediately — the reverse-replacement's initial re-create must hit `QueueDeletedRecently`, retry through the window (asserted via the --verbose retry lines), restore the old-named queue, delete the new one, and exit 0.",
  'rollback-reverse-replacement-explicit-name-rewrite':
    "`cdkd rollback` reverse-replacement of an EXPLICITLY named resource whose provider rewrites even a user-supplied name (IAM Role via `generateResourceNameWithFallback`), under the user-supplied-name prefix flag the failed deploy recorded in its journal segment (issue #4018). The re-create must ask AWS for exactly the name the deploy sent (the bare name by default, `<stack>-<name>` for a deploy with --prefix-user-supplied-names, whatever the rollback's own environment says); the old role, kept by the failed deploy until its cleanup phase (issue #6374), is deleted out of band first so the replay reaches the re-create; an automatic rollback re-adopts the kept role (same RoleId); an in-place UPDATE revert of the same role must stay in place (same RoleId, no prefixed role). Pass condition = the journal segment's recorded flag read raw from S3, the old role kept and recorded as superseded after the failed deploy, and every restored/deleted role name read back from IAM. A squatter role created out of band under the deleted old role's name (issue #4010) must be REFUSED, not re-adopted (issue #6393): the rollback compares the RoleId the stack recorded with the live one, exits non-zero naming the old role and saying its RoleId differs, and leaves the squatter (same RoleId), the new role, state and the journal untouched.",
  'resource-type-change-replacement':
    "A resource `Type` change on an EXISTING logical id is a replacement whose two halves route on two types: the old resource is deleted through the STATE record's type and the new one created through the template's (issues #2668, #3036). Covers a stateful old type refused without --force-stateful-recreation, two types sharing one bare-name physical id, two types declaring an identical property bag (which a properties-only no-op check swallows), and both rollbacks (automatic, and `cdkd rollback` from a --no-rollback journal) re-creating each old type through its own provider. Pass condition = every old physical name confirmed gone and every new one read back from AWS, in both directions.",
  'failed-only-journal-retention-cycle':
    'Failed-only rollback-journal retention after a CLEAN automatic rollback (issue #1208): the journal survives as a SINGLE popped-and-re-recorded segment (reason=auto-rollback-clean / operations=[] / failedOperations=[<bad resource>], raw S3 read), the next deploy prints the --revert-failed note and its own clean auto-rollback PRESERVES the older failed-only segment (PR #1216, exactly 2 segments), `cdkd rollback --force --revert-failed` consumes it via the #1198 skip-with-warning for a physical-id-less failed CREATE (exit 2 accepted), and a NO-CHANGE fix-forward deploy (bad resource removed) clears the journal + note (the PR #1212 no-change gap).',
  'rollback-reverse-replacement-same-physical-id':
    "`cdkd rollback` of a replacement that deleted the old resource first and re-created it under the SAME physical id (a fixed-name resource under `cdkd deploy --replace`), issue #5096. The id cannot tell old from new, so the op used to be reverted in place, which cannot change a create-only property: the rollback printed success and wrote the old record while AWS kept the new resource. verify.sh changes a fixed-name DynamoDB table's key under --replace --force-stateful-recreation --no-rollback with a failing sibling, then asserts `cdkd rollback --force` restores the old key on the LIVE table (describe-table) and in state; and changes a fixed-name log group's class the same way, asserting the rollback REFUSES it before deleting anything (reversing it would delete the log stream stored inside it), keeps the journal, and that the named remedy (`cdkd deploy --replace` of the previous template) completes.",
  'rollback-replay-effective-properties':
    "Reverse-replacement rollback records the replay-CREATE's `effectiveProperties` (issue #1682). Distinct from `rollback-failure-injection`, which rolls back CREATEs (a delete): here the resource is REPLACED before the failure, so rollback re-creates the OLD one from `previousState.properties` — a cdkd STATE record, which can carry a malformed block an older binary wrote and which the provider WARNS about and SUBSTITUTES (the #1544 replayWarn downgrade) rather than refusing. Pre-fix the engine typed that call's result as `{physicalId, attributes?}` and rebuilt the record from `prev.properties`, discarding the substitution. The vehicle is `AWS::EC2::Route` rather than the `AWS::S3::Bucket` #1682 names, because a bucket's reverse-replacement re-create must re-acquire a just-deleted GLOBALLY unique name whose release is not immediate (flaky for an unrelated reason), while a route's `<RouteTableId>|<Destination>` identity is stack-scoped and deterministic; `createRoute`'s multi-destination warn arm is gated on the same `CreateContext.replayingState` flag, so the engine path is identical. verify.sh deploys v1, injects a second destination key into the state record, flips the create-only destination with a failure wired AFTER the route (so rollback classifies reverse-replacement, asserted via the substitution warning), then asserts the post-rollback record restored the v1 destination and DROPPED the injected key, that two consecutive `cdkd drift` runs converge, and that destroy leaves 0 orphans.",
  'rollback-replacement-updatereplacepolicy-retain':
    "Replacement rollback under `UpdateReplacePolicy: Retain` keeps the replacement's NEW physical copy (issue #2598). A live CloudFormation A/B (us-east-1, 2026-09-05) settled which attribute governs that delete: `UpdateReplacePolicy` does (DELETE_SKIPPED, new copy orphaned OUT of the stack) and `DeletionPolicy` does not (DELETE_COMPLETE) — so the fixture carries THREE `AWS::SSM::Parameter` subjects, one per row: RetainParam (UpdateReplacePolicy Retain, no DeletionPolicy — new copy must SURVIVE), ControlParam (no policies — new copy must be DELETED), DeletionPolicyParam (DeletionPolicy Retain only — new copy must be DELETED too, the row that refutes 'DeletionPolicy governs it'). All three rename their create-only `Name` in one deploy whose failing SQS queue DependsOn all of them, so every replacement COMPLETES and the rollback classifies each as a replacement; `--force-stateful-recreation` is required because AWS::SSM::Parameter is in STATEFUL_TYPES (the Retain arm is exempt from that guard and unaffected by the flag). verify.sh asserts the deploy engine ORPHANED the old retain copy, the rollback took reverse-replacement-readopt, the new retain copy is ALIVE in SSM while both control copies are GONE, and state names every OLD copy and the survivor NOWHERE. The load-bearing assertion is on the DURABLE channel rather than the log: a rollback runs during an already-failing deploy, usually non-TTY with the log discarded, so `cdkd events --run <failed> --format json` must show the retained subject's ROLLBACK_RESOURCE_SUCCEEDED carrying the survivor's `physicalId`, a `reason` naming both ids, and `provisionedBy` — while BOTH control rows carry neither field (an unconditional physicalId would point a cleanup pass at the resource the rollback just deleted). The warn grep is kept as the interactive-user channel, with a sentinel so a reworded message fails loudly instead of going blind. Finally, `cdkd destroy` must remove the tracked copies while leaving the untracked survivor standing — which the fixture then deletes itself, since Retain means cdkd will not clean up after it. Distinct from `rollback-replay-effective-properties`, which reaches the same reverse-replacement branch but only ever in its DELETE polarity: no other rollback fixture declares UpdateReplacePolicy: Retain on a replaced resource.",
  'rollback-restore-drift-baseline':
    "An automatic rollback that restores an UPDATED resource in place re-reads its drift baseline (issue #6526). An S3 bucket's lifecycle rule declared without an `Id` gets a fresh S3-generated id on the restore's re-PUT; verify.sh asserts the id changed (the premise), the restored record's `observedProperties` holds the new id, and `cdkd drift` after the rollback is clean.",
  'rollback-recreate-drift-baseline':
    "A rollback that RE-CREATES a resource records the re-created copy's drift baseline (issue #7129). A Route 53 CNAME renamed in a failing deploy is replaced delete-first inside the provider's update, so both the automatic rollback and `cdkd rollback` (from a --no-rollback journal) re-create the old record from its recorded properties, whose `TTL` CDK spells as the string \"300\". verify.sh asserts the reverse replacement ran (the premise), the live zone holds the old name only, the re-created record's `observedProperties.TTL` is the number 300, and `cdkd drift` is clean after each rollback.",
  'rollback-create-deletion-policy-snapshot':
    'DeletionPolicy: Snapshot on a ROLLED-BACK CREATE (issue #1358): a deploy whose second resource fails must snapshot the first one and DELETE it, not orphan it. verify.sh asserts the deploy fails, the old orphan log line is absent, a completed cdkd:final-snapshot-of EBS snapshot of the rolled-back volume exists, the volume is gone from AWS, and state.json is gone.',
  'stack-level-tag-propagation-multitype':
    'STACK-LEVEL tags (`cdk.Tags.of(app/stack).add(k, v)`) propagate to ALL taggable resources across MANY types on BOTH the SDK-provider path (S3 / SNS / SQS / SSM Parameter / IAM Role / Logs LogGroup / Lambda / DynamoDB) AND the Cloud Control API path (Athena WorkGroup, no SDK provider). Each AWS type accepts tags in a DIFFERENT wire shape ({Key,Value}[] list vs { k: v } map vs the CC-API forwarder) — notably `AWS::SSM::Parameter.Tags` is a CFn MAP (the historical `Tags.map()` deploy-crash type per feedback_ssm_parameter_tags_is_a_map). verify.sh reads live AWS tags per type via that type-specific list/describe API and asserts ALL stack-level tags landed with the right value; a dropped tag FAILs naming the type. Also asserts post-deploy `cdkd drift` is clean (no #802 tag-list-reorder false positive).',

  // ---- Multi-resource / broad-regression set ----
  'cross-cutting-deploy-destroy':
    'Broad real-AWS regression set (39+ resource VPC+NAT+CF+Lambda+SQS or comparable breadth). The run to make when a change is cross-cutting rather than feature-local.',
  'wide-dag-throttle-retry':
    'Wide (~100-resource: 80 SSM Parameters + 10 IAM Roles + 10 SNS Topics, 10-deep SSM Fn::Sub chain) single-stack burst deployed under a HIGH `--concurrency` to stress the concurrency limiter + event-driven DAG executor + throttle/retry classifier: a `TooManyRequests` / `Rate exceeded` / HTTP 429 during the burst must be RETRIED (deploy still succeeds) not fatal, the chained subset proves strict DAG ordering, and the destroy burst absorbs ~100 deletes with 0 orphans.',

  // ---- Intrinsic-function resolution patterns ----
  'intrinsics-torture':
    "Stress-test of cdkd's hand-rolled intrinsic-function resolver (`src/deployment/intrinsic-function-resolver.ts` and `intrinsic-resolver/*.ts`), which resolves EVERY intrinsic itself instead of deferring to CloudFormation. Each harder intrinsic computes an `AWS::SSM::Parameter` Value read back + asserted against an independently-computed expected value: `Fn::Cidr` (carve a /16 into eight /24s), `Fn::FindInMap` (Mappings region/env lookup), `Fn::GetAZs` + `Fn::Select`, `Fn::Base64`, nested `Fn::Split` + `Fn::Select` + `Fn::Join`, deeply-nested two-arg `Fn::Sub` (literal-map var via `Fn::Join` + `${AWS::Region}` + `${Resource.Arn}` GetAtt), and the string pseudo-parameters (AccountId / Region / Partition / StackName / URLSuffix). Goes beyond the `intrinsic-functions` fixture (which covers only Ref / GetAtt / Join / Sub).",

  // ---- Type-family-specific tricky patterns ----
  'globaltable-cross-region-replica':
    'DynamoDB GlobalTable cross-region replica add/remove serialization (AWS rejects multiple ReplicaUpdates per UpdateTable call).',
  'globaltable-billing-flip-with-gsi':
    'DynamoDB GlobalTable `PAY_PER_REQUEST` -> `PROVISIONED` billing flip on a table that HAS GSIs (issue #1421). AWS requires per-index `ProvisionedThroughput` in the SAME `UpdateTable` call that changes `BillingMode`, and an index the deploy REMOVES is still live at flip time (its Delete is issued later), so it must carry throughput in that call too — both claims were previously asserted only against a mocked DynamoDB client. Also pins the surviving index + table onto their `SeedCapacity` rather than `MinCapacity`, the one context AWS documents the seed for (issue #1435).',
  'cloudfront-oai-attribute-enrichment':
    'CloudFront OAI `S3CanonicalUserId` attribute enrichment (the attribute is not on `GetCloudFrontOriginAccessIdentity` directly).',
  'cc-api-getatt-enrichment-elasticache-replicationgroup':
    'CC-API attribute enrichment for `AWS::ElastiCache::ReplicationGroup` (no SDK provider): `Fn::GetAtt(<RG>, PrimaryEndPoint.Address / ReaderEndPoint.* / ConfigurationEndPoint.* / ReadEndPoint.Addresses)` must resolve to the real Redis endpoint via DescribeReplicationGroups, not fall through to the physicalId (the RG id).',
  'cc-api-getatt-enrichment-redshift-cluster':
    'CC-API attribute enrichment for `AWS::Redshift::Cluster` (no SDK provider): `Fn::GetAtt(<Cluster>, Endpoint.Address / Endpoint.Port)` must resolve to the real Redshift endpoint via DescribeClusters, not fall through to the physicalId (the cluster id).',
  'cc-api-getatt-enrichment-opensearch-domain':
    'CC-API attribute enrichment for `AWS::OpenSearchService::Domain` (no SDK provider): `Fn::GetAtt(<Domain>, DomainEndpoint / Arn)` must resolve to the real `*.es.amazonaws.com` endpoint / `arn:aws:es:...:domain/...` ARN via DescribeDomain, not fall through to the physicalId (the domain name).',
  'rds-aurora-cluster-instance':
    'RDS Aurora cluster + writer instance create/destroy with the 30-min wait budget + DBProxy/DBProxyTargetGroup family.',
  'rds-full-stack':
    'Realistic single-instance RDS deployment: L2 `rds.DatabaseInstance` (db.t3.micro, single-AZ, isolated subnets, no NAT) with an EXPLICIT DBSubnetGroup + DBParameterGroup + SecurityGroup + CDK-managed Secrets Manager credentials, plus an SSM Parameter consuming the DBInstance COMPUTED endpoint via `Fn::GetAtt(<DBInstance>, Endpoint.Address)`. Stresses event-driven DAG ordering (sub-groups before the instance), slow-create propagation (~5-10 min instance create), and intrinsic resolution of a computed attribute only known post-create (the SSM value must equal the live endpoint). A second SSM Parameter consumes `Fn::GetAtt(<DbSubnetGroup>, DBSubnetGroupArn)` (issue 1824) and must equal the live `describe-db-subnet-groups` ARN byte for byte — that ARN is read off the `CreateDBSubnetGroup` RESPONSE, a wire assumption every unit test hand-feeds to a mock, and pre-fix the reference HARD-FAILED the deploy on the resolver `*Arn` shape guard rather than resolving wrongly.',
  'apigateway-cors-preflight':
    'API Gateway CORS preflight (OPTIONS) handling — CDK auto-generates `Method` with both Integration.IntegrationResponses and MethodResponses arrays.',
  'eventsourcemapping-fresh-source-race':
    '`AWS::Lambda::EventSourceMapping` created against a FRESH source (SQS/Kinesis/DynamoDB-stream) + a FRESH execution role in the SAME deploy: the ESM create races source-readiness + role/policy propagation (cdkd dispatches with no level barrier), AND the orphan-ESM-on-redeploy collision class (a killed mid-deploy leaves an out-of-state ESM that collides on the next CREATE). The fixture pre-flight-scans for orphan ESMs by stack name, asserts the ESM reaches Enabled + actually delivers a probe message to the Lambda, and asserts no orphan ESM survives destroy.',

  // ---- Asset-publishing patterns ----
  'docker-image-asset-ecr-publish':
    "cdkd's deploy-time Docker ASSET pipeline (`DockerAssetPublisher`): `docker build` of a local Dockerfile -> ECR auth -> `docker push` to the CDK-managed container-assets repo, then an `AWS::Lambda::Function` with `PackageType=Image` pointing at the pushed image. Distinct from the local-emulation container scenarios (which never touch AWS) — this verifies the real build+push happens during `cdkd deploy`, the image runs (Lambda invoke), and the pushed image is gone after destroy.",
  'multi-asset':
    "Asset-publishing layer under concurrency: MANY assets of TWO kinds publish in ONE `cdkd deploy` — 1 Docker image asset (`DockerAssetPublisher` -> ECR build+push, ARM_64-pinned) + 3 distinct multi-file directory assets (three distinct `FileAssetPublisher` S3 uploads, one per zip Lambda) + 1 generic `s3_assets.Asset` (a 4th S3 upload read back at runtime via cdkd-resolved bucket/key env). Exercises FileAssetPublisher + DockerAssetPublisher concurrency, ECR + S3 in one run, and asset-ref intrinsics. Each Lambda returns a DISTINCT marker so a cross-wired asset (wrong Code ref) fails the test — proving each distinct asset uploaded AND was wired to the correct Lambda. Clean destroy: all 4 Lambdas + OUR pushed ECR image (by tag) gone; the shared bootstrap container-assets repo + asset bucket objects persist by design.",

  // ---- Local-execution patterns ----
  'local-lambda-rie-zip':
    '`cdkd local invoke` ZIP-runtime Lambda against the AWS Lambda Runtime Interface Emulator (RIE) container.',
  'local-lambda-rie-container':
    '`cdkd local invoke` container-Lambda (Code.ImageUri) against RIE — local-build OR ECR-pull asset resolution.',
  'local-apigateway-server':
    '`cdkd local start-api` HTTP server with route discovery + per-Lambda warm container pool.',
  'local-ecs-task':
    '`cdkd local run-task` ECS TaskDefinition with docker network + AWS-published metadata sidecar.',
  'local-ecs-awsvpc':
    '`cdkd local run-task` ECS TaskDefinition declaring `NetworkMode: awsvpc` — accepted and mapped to a docker bridge network with a startup warn (#461; docker cannot emulate ENI-per-task).',
  'local-ecs-service':
    '`cdkd local start-service` long-running ECS Service emulator: replica pool, restart-on-exit, SIGINT teardown.',
  'local-ecs-service-connect':
    '`cdkd local start-service` Service Connect + Cloud Map peer discovery: ServiceConnectConfiguration + ServiceRegistries parsing, in-process Cloud Map registry, docker `--add-host` DNS overlay (Issue #460).',
  'local-region-case-fold':
    "Region CASE folding on the `cdkd local` path (issues #1795 / #1814 / #1836): an upper-cased region is structurally valid and nothing rejects it, while AWS SDK endpoint resolution, the partition table and cdkd's own state-record / marker-key comparisons are all case-SENSITIVE. Covers the two ends a Docker / real-AWS run can observe — the CONTAINER's own `AWS_REGION` (every SDK client the handler builds) must arrive canonical from an upper-cased shell, and an upper-cased `--stack-region` must still read the canonically-keyed `cdkd/{stack}/{region}/state.json` record instead of silently falling back to no state at all.",
  'local-from-state-substitution':
    '`cdkd local invoke|run-task --from-state` substitutes intrinsic-valued env/secret/role references against deployed cdkd state + AWS pseudo parameters.',
  'local-from-cfn-stack-substitution':
    '`cdkd local invoke|start-api|run-task|start-service --from-cfn-stack` substitutes intrinsic-valued env/secret/image references against a deployed CloudFormation stack via ListStackResources + DescribeStacks + ListExports — for CDK apps deployed via the upstream CDK CLI (`cdk deploy`).',
  'local-websocket-api':
    '`cdkd local start-api` WebSocket API support: ws upgrade + $connect/$disconnect/$default/custom route dispatch + @connections data plane.',
  'local-agentcore-runtime':
    '`cdkd local invoke-agentcore` Bedrock AgentCore Runtime: HTTP `/invocations` / MCP `/mcp` / A2A `/a2a` / AGUI / WebSocket `--ws` protocols + inbound JWT auth verification + container artifact + CodeConfiguration managed-runtime source build.',
  'local-agentcore-from-state':
    '`cdkd local invoke-agentcore --from-state` end-to-end against a real-AWS deployed AgentCore Runtime — verifies the cdkd-port-specific 3-arg `createLocalStateProvider` shim resolves intrinsic-valued env vars (e.g. `Ref: <S3 bucket>`) against cdkd state after a real `cdkd deploy`.',

  // ---- cdkd-owned asset storage / gc patterns ----
  'cdkd-asset-storage':
    'cdkd-owned asset storage lifecycle against real AWS: `cdkd bootstrap` creates the asset bucket + container repo + per-region marker (default or custom `--asset-bucket` / `--container-repo` names), deploy-time asset-mode detection + publish redirection into the marker-named storage, and `cdkd bootstrap --destroy` marker-driven teardown with zero residue (issues #1002 / #1007 / #1010 / #1011).',
  'cdkd-asset-storage-import':
    'Import-driven adoption into a cdkd-assets region against real AWS (issue #1652): a stack deployed by the UPSTREAM `cdk deploy` (so AWS holds `cdk-<qualifier>-assets-*` everywhere, including the `AWS::IAM::Policy` that `s3deploy.BucketDeployment` grants on the asset bucket) is adopted with `cdkd import --migrate-from-cloudformation`; state must record the PRE-rewrite `cdk-*` values, `cdkd diff` must report a real UPDATE on that policy (pre-fix it classified NO_CHANGE because the rewrite reached `state.properties`), and the post-import `cdkd deploy` must leave the LIVE policy document naming the cdkd asset bucket.',
  'cdkd-gc':
    '`cdkd gc` garbage-collection precision against real AWS: whole-bucket state-file reference scan keeps every referenced asset, an unreferenced seeded object plus an unreferenced seeded ECR image are the only deletion candidates, `--dry-run` deletes nothing, `--older-than` age guard honored (issue #1012). Since issues #1792 / #1793 the ECR half is DISCRIMINATING rather than a re-run of the plain path: two live images are referenced only through WIDENED host forms — an UPPER-cased host carrying an UPPER-cased digest (collected yet unmatchable against ECR lower-case digests before the insert-time fold, so the live image was deleted) and the dual-stack FIPS `<acct>.dkr-ecr-fips.<region>.on.aws` form the grammar had missed entirely — and both must SURVIVE the run, since a missed reference deletes irreversibly.',
  'undeletable-pending-resource-skip':
    'Destroy of a resource AWS itself refuses to delete until it expires server-side — the canonical case is an SNS subscription in PendingConfirmation, which rejects Unsubscribe from EVERY caller and only disappears via ~3-day auto-expiry or topic deletion. The provider must treat the rejection as delete-success (CloudFormation parity: the resource is removed from the stack without unsubscribing) instead of failing the resource and wedging destroy/state-destroy permanently (issue #1301).',
  'destroy-data-guard':
    'CloudFormation-parity refusal to force-clean contained data on destroy (issue #1340): a non-empty S3 bucket WITHOUT the auto-delete opt-in and an image-carrying ECR repository WITHOUT EmptyOnDelete both FAIL the destroy with the data intact, while the opted-in siblings (aws-cdk:auto-delete-objects tag / EmptyOnDelete: true) are force-cleaned in the same run; after AWS-native data cleanup a second destroy completes with zero orphans.',
};

interface ScenarioCoverageReport {
  knownScenarios: { tag: string; description: string }[];
  fixtures: {
    name: string;
    /** true when a sidecar file exists, even if scenarios is []. */
    annotated: boolean;
    scenarios: string[];
  }[];
  perScenarioCoverage: {
    scenario: string;
    description: string;
    fixtures: string[];
  }[];
  orphanScenarios: string[];
  unannotatedFixtures: string[];
  invalidTagSites: { fixture: string; tag: string }[];
}

/**
 * Read a single fixture's sidecar. Returns:
 *   - {kind: 'absent'} when the file does not exist (un-annotated).
 *   - {kind: 'present', scenarios: string[]} when the file parses.
 *   - {kind: 'malformed', reason: string} when the file exists but
 *     fails JSON / shape validation. Triggers a hard error in main()
 *     because a malformed sidecar is a contributor error worth
 *     surfacing loudly.
 *
 * The sidecar shape is `{ "scenarios": ["tag1", "tag2"] }`. Empty
 * `[]` is legal and means "intentionally no canonical scenario
 * applies to this fixture".
 */
export type SidecarResult =
  | { kind: 'absent' }
  | { kind: 'present'; scenarios: string[] }
  | { kind: 'malformed'; reason: string };

export function readFixtureSidecar(fixtureDir: string): SidecarResult {
  const sidecarPath = join(fixtureDir, SIDECAR_NAME);
  if (!existsSync(sidecarPath)) return { kind: 'absent' };
  return parseSidecarContent(readFileSync(sidecarPath, 'utf8'));
}

export function parseSidecarContent(raw: string): SidecarResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { kind: 'malformed', reason: `invalid JSON: ${(err as Error).message}` };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { kind: 'malformed', reason: 'top-level value must be an object' };
  }
  const obj = parsed as Record<string, unknown>;
  if (!('scenarios' in obj)) {
    return { kind: 'malformed', reason: 'missing required key "scenarios"' };
  }
  const scenarios = obj.scenarios;
  if (!Array.isArray(scenarios)) {
    return { kind: 'malformed', reason: '"scenarios" must be an array' };
  }
  const seen = new Set<string>();
  for (let i = 0; i < scenarios.length; i++) {
    const tag = scenarios[i];
    if (typeof tag !== 'string' || tag.trim() === '') {
      return {
        kind: 'malformed',
        reason: `"scenarios[${i}]" must be a non-empty string`,
      };
    }
    if (seen.has(tag)) {
      return {
        kind: 'malformed',
        reason: `"scenarios[${i}]" duplicates an earlier entry "${tag}"`,
      };
    }
    seen.add(tag);
  }
  return { kind: 'present', scenarios: scenarios as string[] };
}

export function listFixtures(integDir: string = INTEG_DIR): string[] {
  if (!existsSync(integDir)) return [];
  return readdirSync(integDir)
    .filter((name) => {
      // Ignore hidden directories (e.g. `.scratch/`, IDE folders); the
      // matrix is scoped to real integ fixtures only.
      if (name.startsWith('.')) return false;
      const full = join(integDir, name);
      try {
        return statSync(full).isDirectory();
      } catch {
        return false;
      }
    })
    .sort();
}

export function buildReport(integDir: string = INTEG_DIR): ScenarioCoverageReport {
  const knownScenarios = Object.keys(KNOWN_SCENARIOS).sort();
  const fixtureDirs = listFixtures(integDir);
  const invalidTagSites: { fixture: string; tag: string }[] = [];
  const malformed: { fixture: string; reason: string }[] = [];

  const fixtures: ScenarioCoverageReport['fixtures'] = [];
  for (const name of fixtureDirs) {
    const result = readFixtureSidecar(join(integDir, name));
    if (result.kind === 'absent') {
      fixtures.push({ name, annotated: false, scenarios: [] });
      continue;
    }
    if (result.kind === 'malformed') {
      malformed.push({ fixture: name, reason: result.reason });
      continue;
    }
    const validated: string[] = [];
    for (const tag of result.scenarios) {
      if (!(tag in KNOWN_SCENARIOS)) {
        invalidTagSites.push({ fixture: name, tag });
      } else {
        validated.push(tag);
      }
    }
    fixtures.push({ name, annotated: true, scenarios: validated.sort() });
  }

  if (malformed.length > 0) {
    const lines = malformed.map((m) => `  - ${m.fixture}/.scenarios.json: ${m.reason}`);
    throw new Error(
      `scenario-coverage: ${malformed.length} malformed sidecar file(s):\n${lines.join('\n')}`
    );
  }

  // Per-scenario coverage map.
  const perScenario = new Map<string, string[]>();
  for (const tag of knownScenarios) perScenario.set(tag, []);
  for (const f of fixtures) {
    for (const tag of f.scenarios) {
      perScenario.get(tag)!.push(f.name);
    }
  }

  const perScenarioCoverage = knownScenarios.map((tag) => ({
    scenario: tag,
    description: KNOWN_SCENARIOS[tag],
    fixtures: (perScenario.get(tag) ?? []).sort(),
  }));

  const orphanScenarios = perScenarioCoverage.filter((e) => e.fixtures.length === 0).map((e) => e.scenario);
  const unannotatedFixtures = fixtures.filter((f) => !f.annotated).map((f) => f.name);

  return {
    knownScenarios: knownScenarios.map((tag) => ({ tag, description: KNOWN_SCENARIOS[tag] })),
    fixtures,
    perScenarioCoverage,
    orphanScenarios,
    unannotatedFixtures,
    invalidTagSites,
  };
}

// `escapeCell` moved to `scripts/markdown-table.ts` (issue #2636): five more
// generators had the same unescaped-prose defect this file's #2545 fix closed,
// and the escape's contract — which characters it neutralises, and the ones it
// deliberately leaves alone — is a single decision that copies drift away from
// one character at a time. The full rationale lives in that module's doc
// comment; the two call sites below keep the notes specific to THIS matrix.

export function renderMarkdown(report: ScenarioCoverageReport): string {
  const descriptionByTag = new Map(report.knownScenarios.map((k) => [k.tag, k.description]));
  const lines: string[] = [];
  lines.push('---');
  lines.push('title: "Scenario coverage matrix"');
  lines.push('unlisted: true');
  lines.push('---');
  lines.push('');
  lines.push('# Scenario Coverage Matrix');
  lines.push('');
  lines.push('<!-- AUTO-GENERATED by scripts/build-scenario-coverage-matrix.ts. Do not hand-edit. -->');
  lines.push('');
  lines.push('Run `vp run scenario-coverage` to regenerate.');
  lines.push('');
  const totalScenarios = report.knownScenarios.length;
  const covered = totalScenarios - report.orphanScenarios.length;
  const annotated = report.fixtures.length - report.unannotatedFixtures.length;
  const total = report.fixtures.length;
  lines.push(
    `**${covered} / ${totalScenarios} canonical scenarios** have at least one integ fixture exercising them. **${annotated} / ${total} integ fixtures** carry a \`.scenarios.json\` sidecar (with 0+ tags); the rest are un-annotated and contributor-reviewed below.`
  );
  lines.push('');
  lines.push('## How this is computed');
  lines.push('');
  lines.push(
    'Each `tests/integration/<fixture>/.scenarios.json` sidecar declares which canonical real-AWS regression patterns the fixture exercises. The canonical taxonomy lives in [scripts/build-scenario-coverage-matrix.ts](' +
      githubBlob('scripts/build-scenario-coverage-matrix.ts') +
      ') as `KNOWN_SCENARIOS` — sidecar tags outside the taxonomy are rejected at parse time so typos surface immediately.'
  );
  lines.push('');
  lines.push('**Sidecar shape**:');
  lines.push('');
  lines.push('```json');
  lines.push('{');
  lines.push('  "scenarios": ["vpc-lambda-eni-release", "nat-gateway-cleanup"]');
  lines.push('}');
  lines.push('```');
  lines.push('');
  lines.push('Empty `[]` means "intentionally no canonical scenario applies to this fixture" (per-service smoke tests). Absent file means "not yet annotated" — surfaced in the un-annotated section below.');
  lines.push('');
  lines.push('This report is a visibility tool, not a commit-time gate. Many cdkd fixtures legitimately exercise no canonical scenario, and forcing per-commit annotation would add friction without proportional value. Contrast with the provider-coverage matrix ([docs/integ-coverage.md](integ-coverage.md)) which IS gated because the "is every registered SDK Provider exercised?" question has a structural answer.');
  lines.push('');

  // --- Orphan scenarios ---
  if (report.orphanScenarios.length > 0) {
    lines.push(`## Orphan scenarios (${report.orphanScenarios.length})`);
    lines.push('');
    lines.push(
      'These canonical scenarios have NO integ fixture tagged with them. Each is a real-AWS verification gap — a regression against the named pattern would only surface in production. Either tag an existing fixture (when it already exercises the pattern) or write a new fixture.'
    );
    lines.push('');
    lines.push('| Scenario | Description |');
    lines.push('|---|---|');
    for (const tag of report.orphanScenarios) {
      // Resolved from the REPORT, not from the `KNOWN_SCENARIOS` module global
      // this loop used to read. Both carry the same string for every tag
      // `buildReport` produces (`orphanScenarios` is a subset of
      // `knownScenarios`), so the rendered page is unchanged — what changes is
      // that `renderMarkdown` is now a function of its argument alone, which is
      // what made this a SEPARATE emit site easy to miss when the sibling table
      // was fixed. `?? ''` for a tag carried in neither list: it used to
      // interpolate the literal string `undefined`.
      const desc = descriptionByTag.get(tag) ?? '';
      lines.push(`| \`${escapeCell(tag)}\` | ${escapeCell(desc)} |`);
    }
    lines.push('');
  } else {
    lines.push('## Orphan scenarios');
    lines.push('');
    lines.push('_None._ Every canonical scenario has at least one integ fixture tagged with it.');
    lines.push('');
  }

  // --- Per-scenario coverage table ---
  lines.push(`## Per-scenario coverage (${report.knownScenarios.length} scenarios)`);
  lines.push('');
  lines.push('| Scenario | Description | Integ Fixture(s) |');
  lines.push('|---|---|---|');
  for (const entry of report.perScenarioCoverage) {
    // Escaped AFTER composition, deliberately. The fixture name reaches the row
    // TWICE — as the link label and inside the URL — and escaping only the
    // label leaves a raw `|` in the href, which splits the row exactly the same
    // way. Row SHAPE is the invariant this function owes its reader, so the
    // whole cell is escaped and a fixture directory named with a `|` would ship
    // a broken link rather than a broken table. No such directory exists (these
    // are real names read off `tests/integration/`), and percent-encoding the
    // href is the fix if one ever does. The `<br>` join carries no `|`; a join
    // string that DID would have its own separator escaped here.
    const fixtures = entry.fixtures.length === 0
      ? '_(orphan)_'
      : entry.fixtures.map((f) => `[\`${f}\`](${githubTree(`tests/integration/${f}/`)})`).join('<br>');
    lines.push(
      `| \`${escapeCell(entry.scenario)}\` | ${escapeCell(entry.description)} | ${escapeCell(fixtures)} |`
    );
  }
  lines.push('');

  // --- Un-annotated fixtures ---
  if (report.unannotatedFixtures.length > 0) {
    lines.push(`## Un-annotated fixtures (${report.unannotatedFixtures.length})`);
    lines.push('');
    lines.push(
      'These integ fixtures have no `.scenarios.json` sidecar. They may or may not exercise a canonical scenario — contributor review needed. To opt out (per-service smoke tests with no canonical pattern), add a sidecar with `{ "scenarios": [] }`.'
    );
    lines.push('');
    for (const name of report.unannotatedFixtures) {
      lines.push(`- [\`${name}\`](${githubTree(`tests/integration/${name}/`)})`);
    }
    lines.push('');
  } else {
    lines.push('## Un-annotated fixtures');
    lines.push('');
    lines.push('_None._ Every integ fixture has a `.scenarios.json` sidecar (with 0+ tags).');
    lines.push('');
  }

  return lines.join('\n');
}

/**
 * True when the file is executed directly (`node scripts/build-...ts`),
 * false when imported by a test or another script. Mirrors the pattern
 * in scripts/build-integ-coverage-matrix.ts so importing the module
 * surface for unit tests does NOT trigger the matrix regeneration.
 */
const isMainModule = (): boolean => {
  if (!process.argv[1]) return false;
  return resolve(process.argv[1]) === __filename;
};

function main(): void {
  const report = buildReport();
  if (report.invalidTagSites.length > 0) {
    const lines = report.invalidTagSites.map(
      (s) => `  - ${s.fixture}/.scenarios.json: unknown tag "${s.tag}"`
    );
    const known = Object.keys(KNOWN_SCENARIOS).sort().map((t) => `  - ${t}`).join('\n');
    throw new Error(
      `scenario-coverage: ${report.invalidTagSites.length} invalid tag(s) — tags must be one of KNOWN_SCENARIOS in scripts/build-scenario-coverage-matrix.ts:\n${lines.join('\n')}\nKnown scenarios:\n${known}`
    );
  }
  mkdirSync(dirname(OUTPUT_JSON), { recursive: true });
  // Strip `invalidTagSites` from the on-disk JSON: `main()` throws above
  // on any non-empty value, so the committed snapshot would only ever
  // carry `invalidTagSites: []` (dead field). The report shape keeps it
  // for unit tests that exercise the validator surface directly.
  const { invalidTagSites: _, ...persistable } = report;
  writeFileSync(OUTPUT_JSON, JSON.stringify(persistable, null, 2) + '\n', 'utf8');
  writeFileSync(OUTPUT_MD, renderMarkdown(report), 'utf8');
  const annotated = report.fixtures.length - report.unannotatedFixtures.length;
  const total = report.fixtures.length;
  const orphan = report.orphanScenarios.length;
  const totalScenarios = report.knownScenarios.length;
  process.stderr.write(
    `scenario-coverage: wrote ${basename(OUTPUT_MD)} and ${basename(OUTPUT_JSON)} — ${annotated}/${total} fixtures annotated, ${totalScenarios - orphan}/${totalScenarios} scenarios covered (${orphan} orphan)\n`
  );
}

if (isMainModule()) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`scenario-coverage: failed — ${(err as Error).message}\n`);
    process.exit(1);
  }
}

// Internal exports for unit tests.
export { KNOWN_SCENARIOS };
