# `cdkd export` — real-AWS integ test

End-to-end real-AWS test for `cdkd export` (cdkd → CloudFormation migration). Exercises the 2-phase IMPORT + UPDATE flow, the parameter / cross-stack / drift-baseline gates, and the underlying single-key + composite identifier resolution. The `VARIANT` env var selects between four flows that exercise different `cdkd export` flag combinations against the same fixture stack.

## Stack contents

- 1× `AWS::S3::Bucket` — single-key importable (`BucketName`).
- 1× `AWS::SNS::Topic` — single-key importable (`TopicArn`).
- 1× `AWS::IAM::Role` — single-key importable (`RoleName`), execution role for the CR Lambda.
- 1× `AWS::Lambda::Function` — single-key importable (`FunctionName`), backs the Custom Resource.
- 1× `AWS::CloudFormation::CustomResource` — Custom Resource, goes through phase-2 CREATE when `--include-non-importable` is set. The backing Lambda is idempotent AND does the cfn-response PUT (works against both cdkd's return-value fast path and real CFn's wire protocol).
- 1× `AWS::CloudFormation::CustomResource` (template-declared shape) plus a `CfnParameter` `Environment` (default `test`) used by the `parameter-override` variant.
- 1× HTTP API (`AWS::ApiGatewayV2::Api` single-key, plus `::Integration` / `::Route` / `AWS::Lambda::Permission` composite-identifier children and the `$default` `::Stage`, a composite-identifier import too). The default variant reads the stage's `CreatedDate` before and after the export: an unchanged value proves CloudFormation adopted the stage in place instead of cdkd deleting it and CloudFormation re-creating it (issue [#1772](https://github.com/go-to-k/cdkd/issues/1772)).
- 1× `AWS::IAM::Policy` — the IMPORT-unsupported type, which takes the pre-delete + phase-2 CREATE path.
- 1× granted `AWS::Lambda::Function` (`Worker`, `bucket.grantRead`) and 1× `s3deploy.BucketDeployment` from a local asset (`site/`). CDK puts `DependsOn` on each function's `ServiceRoleDefaultPolicy` (an `AWS::IAM::Policy`, re-CREATEd by phase 2), which the phase-1 IMPORT template must drop (issue [#7434](https://github.com/go-to-k/cdkd/issues/7434)). Phase 2 CREATEs the `Custom::CDKBucketDeployment`, which copies its asset from the CDK bootstrap bucket the template names, so the export publishes the stack's assets there before it changes anything (issue [#7435](https://github.com/go-to-k/cdkd/issues/7435)). Step 2c deletes `site/index.html` before the export, and step 4e asserts the Worker role's `WorkerServiceRoleDefaultPolicy*` inline policy and that phase 2 deployed `site/index.html` again. The region therefore needs the CDK bootstrap bucket (`cdk bootstrap`), as `cdk deploy` of this app would.
- EC2 networking: `AWS::EC2::VPC` + `::InternetGateway` + `::RouteTable` (single-key) and `::VPCGatewayAttachment` + `::Route` + `::VPCCidrBlock` (composite). The `VPCCidrBlock` carries an Amazon-provided IPv6 CIDR and is the type whose absent splitter used to abort the whole command (issue [#1788](https://github.com/go-to-k/cdkd/issues/1788)); it is also what makes the IPv6 route arm reachable. The default route is what makes the `AWS::EC2::Route` splitter reachable — without it `cdkd export` aborted on every public-subnet VPC (issue [#1771](https://github.com/go-to-k/cdkd/issues/1771)).
- 1× `AWS::EC2::EIP` — composite identifier whose BOTH fields are read-only, so it is the one resource whose `propertiesOverlay` must be empty.
- 1× `AWS::Lambda::EventInvokeConfig` on the CR handler — composite identifier with NO read-only fields, i.e. the whole-map-overlay arm of the same splitter family.
- No AppSync resources, deliberately (issue [#3414](https://github.com/go-to-k/cdkd/issues/3414)): a GraphQL API + key pair was added to prove the identifiers AWS re-declared in September 2026 against a real IMPORT changeset, and the run measured that CloudFormation refuses the API for IMPORT outright although its registry schema declares a read handler. The key alone imports (measured with a standalone `CreateChangeSet --change-set-type IMPORT`), but it cannot live in a stack without its API. `verify.sh` keeps the S3 object-version sweep the pair introduced; it costs nothing and closes the class for any secret-bearing resource added later.
- 1× `AWS::EC2::SecurityGroup` + 1× standalone `AWS::EC2::SecurityGroupIngress` — the first `COMPOSITE_PHYSICAL_ID_IDENTIFIERS` member in this fixture, a different family from every splitter above: cdkd's physical id is the composite `<groupId>|<ipProtocol>|<fromPort>|<toPort>`, while CFn's `primaryIdentifier` is the single read-only field `Id` holding the `sgr-…` rule id, which is not any segment of that composite. The identifier is therefore RESOLVED from the `Id` attribute `EC2Provider` records (issue [#1761](https://github.com/go-to-k/cdkd/issues/1761)) rather than split out, and only a real IMPORT changeset proves CFn accepts it. The three ARN-shaped siblings of that table (the two AppSync children and the S3 Tables table) remain unit-tested only — deliberately not named as type literals here, since the coverage matrix generator reads them out of this file as claimed coverage.

Both the IPv4 and IPv6 destination shapes of `AWS::EC2::Route` are covered. The IPv6 arm needs the VPC to carry an IPv6 CIDR, which needs an `AWS::EC2::VPCCidrBlock` — a composite-identifier type whose missing `COMPOSITE_ID_SPLITTERS` entry used to abort this export entirely, so the fixture could not carry one until issue [#1788](https://github.com/go-to-k/cdkd/issues/1788) registered it. The remaining destination shape (`DestinationPrefixListId`) is pinned by unit tests: it needs a managed prefix list, a per-account resource this fixture would have to create and tear down for no additional splitter coverage.

## Variants

`VARIANT=<name>` selects the flow. All four leave AWS clean on success (cdkd state empty, no CFn stack).

| Variant | Flag exercised | Assertion |
| --- | --- | --- |
| `default` (no `VARIANT`) | full `--include-non-importable -y` | 2-phase IMPORT + UPDATE; every resource type present in CFn, and the `PhysicalResourceId` CFn recorded for each composite-identifier resource matches the shape its splitter produced |
| `dry-run` | `--dry-run -y` | no CFn stack created; cdkd state preserved (rollback via `cdkd destroy`); the printed plan resolves each composite identifier to a real value (`RouteTableId=rtb-…, CidrBlock=0.0.0.0/0`, `AttachmentType=IGW, VpcId=vpc-…`, …) |
| `cfn-stack-name` | `--cfn-stack-name CdkdExportExampleCfnRenamed -y` | CFn stack exists under the renamed name; default-name stack does NOT |
| `parameter-override` | `--parameter Environment=prod -y` | `describe-stacks` reports `Environment=prod` in CFn stack Parameters (overriding template default `test`) |

## What every variant checks

1. `cdkd deploy` succeeds.
2. `cdkd export [flags] -y` succeeds (exit 0).
3. Per-variant terminal-state assertion (see above table).
4. cdkd state for the cdkd stack is gone (S3 `HeadObject` 404 on the state key) on every variant **except `dry-run`** which preserves state.
5. CFn stack deleted at the end (no AWS leftovers).

## Running

```bash
bash tests/integration/export/verify.sh                          # default variant
VARIANT=dry-run          bash tests/integration/export/verify.sh
VARIANT=cfn-stack-name   bash tests/integration/export/verify.sh
VARIANT=parameter-override bash tests/integration/export/verify.sh
```

Or via the cdkd integ skill (default variant only — the skill does not yet plumb `VARIANT` through; pass `bash ... verify.sh` directly for non-default variants):

```bash
/run-integ export
```

Requires:

- AWS credentials with admin-equivalent permissions (cdkd does NOT route through CloudFormation, so CDK CLI bootstrap roles are not sufficient — same constraint as every other cdkd integ).
- `cdkd bootstrap` to have created the state bucket.
- `cdk bootstrap` to have created the asset bucket (Lambda Code asset).
- Docker NOT required (no container Lambda fixtures here).

## Caveats

- The CR handler is inline JavaScript; CDK packages it as a ZIP asset uploaded to the CDK bootstrap bucket. Post-migration `cdk deploy` would see the same asset hash and not re-upload.
- The stack uses explicit physical names (`bucketName`, `roleName`, `functionName`, `apiName`) so the post-export `cdk deploy` does NOT propose a replacement on auto-generated-name diffs (the documented replacement-risk caveat). The Topic deliberately has NO `topicName` — it is the auto-generated-name path issue #319 fixed, and the post-export `cdk diff` assertion is what guards it.
- This integ does NOT verify post-migration `cdk deploy` works against the now-CFn-managed stack; that would require CDK CLI installation and is out of scope. Verified manually if the user wants end-to-end-end coverage.
