---
title: Import Existing Resources
description: "Adopt already-deployed AWS resources into cdkd state with cdkd import: migrate a CloudFormation-managed stack, adopt hand-made resources, and go back."
---

# Import Existing Resources

`cdkd import` makes cdkd the manager of AWS resources that already exist. It
reads your CDK app, finds the real resource behind each one the app declares,
and writes a state record for it. The next `cdkd deploy` then updates those
resources in place instead of trying to create duplicates. An import does not
create, change or delete any AWS resource.

```bash
# preview what would be adopted
cdkd import MyStack --dry-run

# adopt a cdk deploy stack and retire it
cdkd import MyStack --migrate-from-cloudformation

# adopt one hand-made resource
cdkd import MyStack --resource MyBucket=acme-uploads

# adopt everything cdkd can find
cdkd import MyStack
```

```text diagram=import-ownership
  AWS resources, managed by CloudFormation or by nobody
                        │
                        ▼
  cdkd import          reads each physical id, changes no resource
                        │
                        ▼
  cdkd state           one record per adopted resource
                        │
                        ▼
  CloudFormation       only with --migrate-from-cloudformation:
  stack retired        every resource set to Retain, then DeleteStack
                        │
                        ▼
  Same AWS resources, managed by cdkd
```

Two words appear throughout these pages. A resource's **logical ID** is its
name in the synthesized template, such as `Uploads5E5E9B2F`. Its **physical
id** is what AWS calls the real resource, such as the bucket name
`acme-uploads`. An import pairs each logical ID with a physical id.

The examples assume cdkd reads the CDK app command from `cdk.json`. Pass
`--app "<command>"` when you run cdkd outside the CDK project directory.

## Pick your scenario

| You have | Run | Section |
| --- | --- | --- |
| A stack deployed with `cdk deploy` that cdkd should take over | `cdkd import MyStack --migrate-from-cloudformation` | [Migrating from `cdk deploy`](#migrating-from-cdk-deploy-cloudformation-to-cdkd) |
| One or a few resources created by hand or by another tool | `cdkd import MyStack --resource <logicalId>=<physicalId>` | [Adopt hand-made resources](#adopt-hand-made-resources) |
| A whole stack of existing resources with explicit names | `cdkd import MyStack` | [Adopt every resource cdkd can find](#adopt-every-resource-cdkd-can-find) |
| An import you want to undo | `cdkd state orphan MyStack` or `cdkd export MyStack` | [Go back](#go-back) |

## In this section

- [Import options and the import plan](import-reference.md): every flag, when
  `--force` is needed, how to read the plan, and how `cdkd import` differs
  from `cdk import`.
- [Importing by resource type](import-resource-types.md): the value
  `--resource` expects for each type, and the types with special behaviour.
- [After an import](import-after.md): what the first `cdkd diff` shows, what
  cdkd records for drift detection, and how to remove a secret that reached
  state.

## Migrating from `cdk deploy` (CloudFormation) to cdkd

`--migrate-from-cloudformation` moves a stack from CloudFormation to cdkd in
one command. It adopts every resource of the CloudFormation stack into cdkd
state and then deletes the CloudFormation stack while keeping its resources.
You pass no physical ids, because cdkd reads them from CloudFormation.

::: steps
1. Preview the import

   ```bash
   cdkd import MyStack --dry-run
   ```

   A plain `--dry-run` reads the physical ids from the CloudFormation stack of
   the same name and writes nothing. Check that every row of the plan is
   marked `✓`. A row with any other mark would be left unmanaged by the
   migration; [Read the import plan](import-reference.md#read-the-import-plan)
   explains each mark.

2. Adopt the stack and retire the CloudFormation stack

   ```bash
   cdkd import MyStack --migrate-from-cloudformation
   ```

   cdkd asks for confirmation twice: to write state, and to change and then
   delete the CloudFormation stack. `--yes` answers both. CI needs `--yes`,
   because the prompts refuse to run without a terminal. The run ends with:

   ```text
   [1/4] Inspecting CloudFormation stack 'MyStack'...
   [2/4] Injected DeletionPolicy=Retain and UpdateReplacePolicy=Retain.
   [3/4] Updating CloudFormation stack with Retain policies...
   ✓ State written: MyStack (us-east-1)
   [4/4] Deleting CloudFormation stack 'MyStack' (resources retained)...
   ✓ CloudFormation stack 'MyStack' retired. AWS resources are now solely managed by cdkd.
   ```

3. Compare the adopted state with your template

   ```bash
   cdkd diff MyStack
   ```

   A property that differs between AWS and the template shows as a change the
   next deploy will apply.

4. Deploy with cdkd from now on

   ```bash
   cdkd deploy MyStack
   ```
:::

When the CloudFormation stack has a different name from the cdkd stack, pass
that name after the flag. The preview in step 1 cannot read such a stack,
because a plain import looks only for a CloudFormation stack of the same name.

```bash
cdkd import MyStack --migrate-from-cloudformation LegacyCfnStackName --yes
```

Its `AWS::StackName` becomes `MyStack`, while its `AWS::StackId` stays the
CloudFormation stack's, so a value built from the StackId does not change.

A cdkd stack that already read this stack's exports recorded them under
`LegacyCfnStackName`, so until it deploys again a `cdkd destroy MyStack` is not
refused while it still imports them. The import warns before the prompt,
naming each such stack (a stack reading only its outputs, in a second warning):
run `cdkd deploy` on each after the import.

### What the migration does, in order

1. cdkd reads every logical ID and physical id from the CloudFormation stack
   with `DescribeStackResources`, and with `ListStackResources` too when the
   stack holds 100 resources or more. If that second call is denied, the
   migration stops before it changes anything. A `--resource` value you pass takes
   precedence over CloudFormation's.
2. cdkd reads the template CloudFormation last deployed with `GetTemplate`,
   and takes each resource's properties from it (see
   [Code you changed after the last `cdk deploy`](#code-you-changed-after-the-last-cdk-deploy)).
   It adopts each resource by its physical id, including one your code
   removed after that deploy. cdkd checks the resources of the stack and of
   every nested stack, before reading them in AWS and again before writing
   state: one missing a property its type requires, or declaring one its type
   does not have, stops the run before any state is written (with one
   exception in step 5), as CloudFormation refuses such a template. A
   condition that reads a nested stack's parameter, or the stack name, is
   left to the next deploy, which decides it.
3. cdkd updates the CloudFormation stack so that every resource has
   `DeletionPolicy: Retain` and `UpdateReplacePolicy: Retain`.
4. When that update completed, cdkd reads the ids again. If a root resource's
   id changed, it adopts every root resource again by the new ids; a resource
   it can no longer import stops the run before any state is written. If the
   re-import adopts a different number of resources than you confirmed, cdkd
   warns with both counts.
5. cdkd writes state: the root stack first, then each nested stack, each with
   its Outputs and exports. A stack whose Outputs read a nested stack's is
   written again once its nested stacks are. A nested
   stack's replaced resource is adopted by its new id when that nested stack is
   written; one it can no longer import stops the run there. So does a
   nested stack resource whose properties fail the step 2 check only once
   recorded from your code instead of the deployed template (a resource it
   references, which your code removed, could not be imported).
6. cdkd deletes the CloudFormation stack. Every resource is retained, so
   CloudFormation deletes none of them.

The update in step 3 usually changes template metadata only. CloudFormation
can still decide that it replaces a resource: an auto-named
`AWS::SSM::Document` with object `Content` is a known case. cdkd then warns,
naming the old and the new physical id, and state records the new resource
that the stack now holds. `UpdateReplacePolicy: Retain` keeps the old copy and
its data, so nothing is deleted. That copy is managed by neither tool: delete
it yourself once you no longer need it.

cdkd holds the stack lock from before the update through the retirement, so a
concurrent `cdkd deploy` cannot run in between.

### Code you changed after the last `cdk deploy`

The update in step 3 keeps the template CloudFormation last deployed, so AWS
keeps that configuration. State records each resource's properties from that
deployed template, not from your current code. A change you made after the last
`cdk deploy` then shows in the next `cdkd diff`, and `cdkd deploy` applies it,
as the next `cdk deploy` would have.

A change made in AWS outside CloudFormation before the migration (in the
console, say) is left alone by the next `cdkd deploy`, as CloudFormation's
next update leaves it. `cdkd drift` reports it, as CloudFormation's drift
detection does: for each property where AWS differs from the deployed
template, the drift baseline holds the deployed value, so `--revert` restores
it and `--accept` keeps AWS's. The migration names those resources and
properties in an info line, and warns instead where the property holds a
secret, which drift cannot compare.

cdkd keeps the properties from your current code instead, and warns naming the
resource, when the deployed ones cannot be resolved against your current
template:

| Case | Example |
| --- | --- |
| They reference something your template no longer declares | A renamed sibling resource, or a changed legacy asset parameter |
| They reference a sibling whose type changed | A `Ref` to a logical ID you moved to another type |
| They read another stack's value your code no longer reads | An `Fn::ImportValue` of an export the producer dropped |
| They use a condition or mapping your template defines differently | A `Conditions` entry you edited |
| The resource's type changed | A logical ID now used by another type |
| Your code spells a dynamic reference where the deployed template held a value | A `{{resolve:secretsmanager:...}}` replacing a pasted-in literal |
| Your code reads a `NoEcho` parameter or attribute where the deployed template held a literal value | A `Ref` to a `NoEcho` parameter replacing a pasted-in literal |

For such a resource, `cdkd diff` does not show your change. Compare the
resource in AWS with your template before you rely on the record.

For the `NoEcho` row, cdkd treats every attribute of a custom resource and
every output of a nested stack as possibly `NoEcho`. A deployed literal your
template still spells somewhere does not count. A key you deleted, or a list
element you removed (an IAM policy statement, say), in the same change that adds
a `NoEcho` read beside it cannot be told apart from a renamed key or a moved
element, so that resource keeps its synthesized properties too.

In a nested stack, a parameter the parent's nested stack resource fills from a
`NoEcho` parameter, a dynamic reference, or an attribute that may be `NoEcho`
counts as a `NoEcho` parameter for this row and for the masked id of a removed
resource below. Where a resource reads one, state holds `***` only when the
parent fills it from a `NoEcho` parameter (or from an attribute echoing one,
such as an SSM parameter's `Value`), as `cdkd deploy` writes it.

A resource your code added after the last deploy has nothing in the deployed
template, so it records your current properties, as before.

A nested stack row records its deployed `TemplateURL` too. When your code
changed the nested stack after the last deploy, the row shows as an update in
the next `cdkd diff`, and `cdkd deploy` runs the nested stack, as the next
`cdk deploy` would have. Pass `--recursive` to `cdkd diff` to see the nested
stack's own changes.

#### A resource your code removed after the last `cdk deploy`

The CloudFormation stack still holds such a resource, and the next `cdk deploy`
would have deleted it. The migration adopts it too, from the deployed
template: its properties, `DependsOn`, `DeletionPolicy` and
`UpdateReplacePolicy` as last deployed, read before cdkd adds its Retain
policies (a nested stack's too). The import plan marks it:

```text
  ✓ OldTopic (AWS::SNS::Topic) (arn:aws:sns:...:old) — removed from the code after the last 'cdk deploy': the next 'cdkd deploy' deletes it
```

| Its deployed `DeletionPolicy` | Next `cdkd diff` | Next `cdkd deploy` |
| --- | --- | --- |
| None, `Delete` or `Snapshot` | `[-]` | Deletes it from AWS |
| `Retain` or `RetainExceptOnCreate` | `[-] ... [orphan: its DeletionPolicy keeps it in AWS]` | Removes it from state and keeps it in AWS |

A resource whose deployed properties referenced it records those properties
too, so the deploy updates that resource before it deletes the removed one.

cdkd cannot adopt such a resource when its deployed properties cannot be
resolved against your current template (the cases in the table above), when
its type cannot be imported, or when its import fails. The same applies to one
whose deployed properties reference such a resource. cdkd then warns before
the confirmation, naming the resource, its type and its physical id (`***` when
its name is read from a dynamic reference, a `NoEcho` parameter, or an
attribute that may be `NoEcho`: any custom resource's attribute or nested
stack's output, so such a resource's id is masked even when the attribute is
not secret); a nested stack's are warned when that nested stack is written, after
the confirmation.
If you continue, it stays in AWS and neither tool manages it. The last line of
the run then says how many resources were left that way instead of claiming
that cdkd manages every resource.

When your code renamed a resource, or moved it between the stack and a nested
stack, and the import finds the same AWS resource under the new logical ID
(with `--resource`, or by its name), cdkd records it once, under the new ID,
and the next deploy does not delete it. If the record written first cannot be
corrected, the run fails before it deletes the CloudFormation stack and names
the record to remove with `cdkd state orphan`.

A re-run (`--force`) over a stack an earlier run already gave the Retain
policies cannot tell those from yours. Such a resource records `Retain`, so the
next deploy keeps it in AWS and drops it from state, and cdkd warns, naming it:
delete it yourself if its own `DeletionPolicy` would have deleted it.

The plain `cdkd import --dry-run` preview does not list such a resource: only
the migration adopts it.

The deployed template holds only each resource's own tags; CloudFormation added
the stack's tags to the resources. State records each taggable resource with
the tags the CloudFormation stack holds merged in. A nested stack's resources
get those plus the nested stack resource's own `Tags` as last deployed; a tag
whose value CloudFormation resolved (a `Ref` to a `NoEcho` parameter, a dynamic
reference) is not recorded, so no secret reaches state, and the next deploy
re-sends it. A [stack tag](cli-deploy.md#stack-tags) your code changed after
the last deploy then shows in the next `cdkd diff`, as any other change does.

### If the migration stops partway

If the run stops before step 5, cdkd has written no state.

- **The update failed.** CloudFormation rolled it back, and the error says why.
  A re-run repeats the update. When the cause is a replacement CloudFormation
  cannot perform (a custom-named resource whose update requires replacing
  it), the update fails the same way by hand too: give that resource no custom
  name or a new one, or take it out of the stack, then re-run. To retire the
  stack by hand instead: (1) update it with `DeletionPolicy: Retain` and
  `UpdateReplacePolicy: Retain` on every resource, (2) run `cdkd import`
  without the flag, which reads the ids from a same-named CloudFormation stack,
  (3) delete it. The import must adopt every resource before you delete the
  stack: check its summary.
- **The update completed, but the run stopped after it** (a failed re-read,
  an interrupted wait). A re-run skips the update, because the template already
  carries the policies, so it cannot report a replacement. The error says how
  to find replaced copies: in the stack's events, a row whose reason reads
  `Requested update requires the creation of a new physical resource` names
  the old physical id, which is retained and managed by neither tool.

If the run stops during step 5 because a nested stack's replaced resource could
not be imported, or one of its resources failed the step 2 check, the root stack's state and every nested stack written before
it are saved, the rest are not, and the CloudFormation stack is not deleted.
Run the same command again with `--force`, which is needed because state now
exists.

If step 6 fails, cdkd state is written and correct, and every resource carries
`DeletionPolicy: Retain`, so deleting the stack deletes no resource. The error
gives the stack's status when cdkd knows it. Delete the stack by hand once the
cause is resolved, for example an export that another stack still imports.

If you decline the second prompt, cdkd writes the state you confirmed and
leaves the CloudFormation stack unchanged.

### Nested stacks

A CloudFormation stack that contains `AWS::CloudFormation::Stack` children is
migrated as a tree, to any depth, and each nested stack gets its own cdkd
state file. Only the migration flag does this: a plain `cdkd import` reports
each nested stack row as `unsupported`. See
[Nested stacks](import-reference.md#nested-stacks).

### Edge cases

- **A resource could not be imported.** For the root stack, cdkd warns before
  it asks to retire the CloudFormation stack. If you continue, that resource stays in AWS and
  neither tool manages it. Import it first with `--resource`, or accept that.
  A nested stack's resources are imported after that question, and the
  retirement goes on when one of them fails. To see such a failure first, run
  without `--yes` and answer no to the second prompt: cdkd writes the state of
  every stack and keeps the CloudFormation stack. Then write the value the
  error names in the CDK code, run `cdk deploy`, and migrate again with
  `--force`, which is needed because state now exists. `--resource` cannot name
  a resource of a nested stack, so once the stack is retired, move the resource
  to the top-level stack and import it there.
- **`--dry-run` together with the flag.** This combination is not supported,
  because the stack update and delete cannot be simulated. Use a plain
  `cdkd import --dry-run` for the preview.
- **A large or YAML template.** Both work up to CloudFormation's 1 MB limit;
  see [Template size and format](import-reference.md#template-size-and-format).

## Adopt hand-made resources

Use `--resource` when a few resources already exist and the rest of the stack
does not: a bucket someone made in the console, or a queue another tool
created. cdkd imports only the resources you list.

::: steps
1. Declare the resource in your CDK app

   ```ts
   import * as cdk from 'aws-cdk-lib';
   import * as s3 from 'aws-cdk-lib/aws-s3';

   new s3.Bucket(this, 'Uploads', {
     bucketName: 'acme-uploads',
     removalPolicy: cdk.RemovalPolicy.RETAIN,
   });
   ```

2. Find its logical ID

   Run `cdkd synth` and read the logical ID, such as `Uploads5E5E9B2F`, from
   the template in `cdk.out/`.

3. Preview, then import

   ```bash
   cdkd import MyStack --resource Uploads5E5E9B2F=acme-uploads --dry-run
   cdkd import MyStack --resource Uploads5E5E9B2F=acme-uploads
   ```

   If the key is not a logical ID in the template, the run stops before any
   AWS call.

4. Review and deploy

   ```bash
   cdkd diff MyStack     # resources you did not list show as to create
   cdkd deploy MyStack
   ```
:::

The plan reports every resource you did not list as `out of scope` and leaves
it out of state, so the next `cdkd deploy` creates it. `cdk import
--resource-mapping` treats unlisted resources the same way.

When the stack already has state, cdkd adds the listed resources to it and
keeps the records already there. You need `--force` only when a listed
resource is already in state, because its record would be overwritten.

### The ID and the template must name the same parent

Some IDs also name what the resource belongs to: the ARN of an EventBridge
rule names its event bus, and the ARN of an ECS service names its cluster. A
later deploy takes the bus or cluster from the template. When the two differ,
cdkd refuses the import, because the deploy would create or change another
resource and leave the one you named behind. The error names the property to
correct.

This covers rules, ECS services, Lambda event invoke configs and permissions,
AppSync schemas, Route 53 record sets, S3 bucket policies, SQS queue policies,
SNS topic policies and security group ingress rules. cdkd does not
compare a property that the import cannot resolve yet, a record set that
names its zone with `HostedZoneName`, or a resource that Cloud Control
manages. A rule given by its bare name needs its ARN instead when the import
cannot resolve `EventBusName`.

### Several resources, or a mapping file

```bash
# --resource is repeatable
cdkd import MyStack \
  --resource Uploads5E5E9B2F=acme-uploads \
  --resource ResizeFn9A1B2C3D=acme-resize

# The same mapping as a JSON file: { "Uploads5E5E9B2F": "acme-uploads" }
cdkd import MyStack --resource-mapping mapping.json

# Or inline, for a CI script that does not want a file
cdkd import MyStack \
  --resource-mapping-inline '{"Uploads5E5E9B2F":"acme-uploads"}'
```

`--resource-mapping` and `--resource-mapping-inline` cannot be combined.

### Physical ids that contain `|`

Some resource types have a physical id made of several parts joined with `|`,
such as `<databaseName>|<tableName>` for a Glue table. Quote such a value,
because the shell reads an unquoted `|` as a pipe:

```bash
cdkd import MyStack \
  --resource 'EventsTable7C1D2E3F=analytics_db|events' \
  --resource 'GetMethod4B5C6D7E=a1b2c3d4e5|xy9z8w|GET'
```

A `--resource-mapping` JSON file needs no escaping. The joined form is what
`cdkd state show` and `cdkd state resources` print, and it is not always the
id CloudFormation shows. [Importing by resource type](import-resource-types.md)
lists the form for each type.

## Adopt every resource cdkd can find

With no `--resource` flag, cdkd tries to import every resource in the
template:

```bash
cdkd import MyStack --dry-run
cdkd import MyStack
```

This is also how you adopt a `cdk deploy` stack while leaving its
CloudFormation stack in place. Both tools then hold a record of the same
resources, so treat this as a preview or as a step towards
`--migrate-from-cloudformation`.

When the stack already has state, this form rebuilds every record from the
template and needs `--force`.

### How cdkd finds each resource

```text diagram=import-resolution
  --resource or a mapping file names it      used as given, in every mode
            │ not named
            ▼
  A CloudFormation stack of the same         DescribeStackResources supplies
  name exists                                the physical id
            │ no match
            ▼
  The template sets a name property          BucketName, RoleName, TopicName
            │ no match
            ▼
  Reported as not found                      pass --resource and run again
```

cdkd first reads the physical id from a CloudFormation stack that has the same
name as the cdkd stack, and prints the name of the stack it read from. This
also covers the names CloudFormation generated, as most CDK apps set none.
Without such a stack, cdkd looks a resource up by the name your template sets
for it.

A CDK app that sets no explicit names and has no CloudFormation stack of the
same name must use `--resource`. cdkd cannot find resources by the
`aws:cdk:path` tag, because AWS resources do not carry it: CloudFormation
keeps the construct path in template metadata.

A resource that names another by `Ref` or `Fn::GetAtt` is looked up after it.
Once the other resource is imported, its value replaces the reference, so a
Route 53 record finds the hosted zone imported in the same run. For
`Fn::GetAtt` this covers an attribute whose value is text and that is the
resource's id, or that the import read and is read-only. Any other
`Fn::GetAtt`, and one of a resource the run did not import, stays as written.
So does one that would give an id you typed with `--resource`, when AWS also
accepts other spellings of that id, such as the alias of a KMS key: type the
key id. A resource that cannot be looked up without the value is not imported;
the summary names it, for most types with the property that is unknown.

[How the lookups can fall short](import-reference.md#how-the-lookups-can-fall-short)
covers a missing permission and a name built from the account or region.

### Name some resources and look up the rest: `--auto`

When one resource cannot be found automatically, name that one and add
`--auto`. cdkd uses the ids you give and looks up every other resource:

```bash
cdkd import MyStack --resource Uploads5E5E9B2F=acme-uploads --auto
```

Without `--auto`, the same command would import the bucket alone.

## Go back

An import writes only cdkd state, so undoing it is a state operation.

| You want to | Run |
| --- | --- |
| Drop the whole imported record | `cdkd state orphan MyStack` |
| Drop one imported resource | `cdkd state orphan MyStack --resource Uploads5E5E9B2F` |
| Hand the stack back to CloudFormation | `cdkd export MyStack` |

`cdkd state orphan` removes state records and leaves the AWS resources alone.
With `--resource` it removes one record and rewrites the references other
records hold to it.

What orphaning leaves you with depends on how you imported:

- **Without `--migrate-from-cloudformation`**, the CloudFormation stack is
  still there and still manages the resources. `cdkd state orphan MyStack`
  returns you to where you started.
- **After a migration**, the CloudFormation stack is gone, so orphaning leaves
  the resources managed by nobody. To return them to CloudFormation, run
  [`cdkd export`](cli-export.md), which imports the resources into a
  CloudFormation stack and deletes cdkd state.
  [Hand a Stack to CloudFormation](export.md) covers the types CloudFormation
  cannot import and Custom Resources.

## After the import

Run `cdkd diff MyStack` before the first deploy. A property that differs
between AWS and the template shows as a change the next `cdkd deploy` applies,
and a resource you did not import shows as `to create`.

Each taggable resource is recorded with the stack's
[stack tags](cli-deploy.md#stack-tags) merged in, as `cdkd deploy` applies them,
so the first deploy does not re-send tags the resource already holds. cdkd
does not check that AWS holds them: a resource made by hand, or deployed by a
cdkd that did not apply stack tags, records tags it lacks, and `cdkd diff` does
not show them (`cdkd drift` does). A migration records the tags the
CloudFormation stack holds instead (see
[above](#code-you-changed-after-the-last-cdk-deploy)).
[After an import](import-after.md) covers the less common cases.

An import that adopts the physical id the record already holds keeps the
record's name generation. One that adopts a different resource for the
logical ID records no generation of its own, and remembers the highest one the
replaced record reached, so the next replacement still generates a name
neither resource holds.

## A replacement refused on its new name

On a stack with a `stackInstanceId`, cdkd gives a resource your template does
not name a generated name that ends in a suffix built from the stack's id, the
logical ID and the resource's name generation. A replacement creates the new
resource at the next generation, so the new name differs from the old one,
the new resource is created first and the old one is deleted after it, as
CloudFormation does. No `--replace` is needed.

If a resource already holds the next-generation name, the deploy refuses with
`NAMED_REPLACEMENT_COLLISION` and deletes nothing. The holder is most likely
the new resource an earlier attempt of the same replacement created before it
was interrupted. The message prints the command that adopts it:

```bash
cdkd import MyStack --resource MyQueue=<physicalId>   # adopt the new copy
```

Then delete the old resource by hand, or delete the holder instead, and run
the deploy again. `--replace` does not help here: cdkd cannot show that the
old resource holds the new name, so it deletes nothing.

For an SQS queue, an SNS topic, a log group, an S3 bucket, an EventBridge
rule, a CloudWatch alarm, an ECS cluster, an ELBv2 load balancer or target
group, and a Step Functions state machine, the deploy usually never gets
there: the [name check](state-store-name-check.md) looks the new name up before
the deploy starts and records it, so a re-run after a crash takes back the
resource the killed run made.

## A value your template never references is recorded as AWS holds it

An import copies each adopted resource's current AWS properties into
`state.json`, so that `cdkd drift` can later report what changed. A secret
that sits in one of those properties is copied too, unless your template names
it through a `{{resolve:...}}` reference, in which case cdkd stores the
reference in its place.

A secret reaches `state.json` this way when:

- the template declares a placeholder literal such as `CHANGEME`, and someone
  later set the real value in the console or through an API call;
- AWS reports a field or list element that has no counterpart in the template;
- the resource was imported through the
  [Cloud Control API fallback](import-resource-types.md#cloud-control-api-fallback),
  which records every property AWS returns.

This is by design. The copy has to hold what AWS holds, changes made outside
cdkd included, or `cdkd drift` could not report them. So treat `state.json` as
sensitive, and limit who can read the state bucket.

[`cdkd scrub`](cli-scrub.md) does not find such a value, because it recognises
a secret only through a reference the template spells. Treat a value that was
ever stored this way as exposed and rotate it.
[A secret set outside your template](import-after.md#a-secret-set-outside-your-template)
has the details and the steps that remove the value from state.

## Which resource types can be imported

Whether cdkd can import a resource, and whether you must name it, depends on
its type. Search this section for your type, for example
`AWS::Lambda::Function`.

| Group | What you pass |
| --- | --- |
| [Found without a flag](#found-without-a-flag) | Nothing, when the template names the resource or a CloudFormation stack of the same name exists |
| [Need `--resource`](#need-resource) | `--resource <logicalId>=<physicalId>`, unless a CloudFormation stack supplies the id |
| Any other type | `--resource`, when the Cloud Control API supports the type |
| [Cannot be imported](#cannot-be-imported) | Nothing works; the plan reports `unsupported` |

[Importing by resource type](import-resource-types.md) lists the `--resource`
value each type expects and describes the Cloud Control API fallback.

With [`--aws-emulator`](aws-emulator.md#rds-cannot-find-a-parameter-group),
cdkd also looks up RDS parameter groups by `DBClusterParameterGroupName` or
`DBParameterGroupName`. For an unnamed group, pass its RDS name with
`--resource`.
It finds an `AWS::SecretsManager::SecretTargetAttachment` by its `SecretId`
there too, when the secret already holds the declared target's identifier
and connection keys, and records the secret's ARN. An attachment to a
DocumentDB elastic cluster writes no keys there, so it is never found.
An `AWS::SecretsManager::ResourcePolicy` is found by its `SecretId` while the
secret holds a resource policy, and an `AWS::SecretsManager::RotationSchedule`
while the secret has rotation turned on; both record the secret's ARN.
An `AWS::Lambda::Alias` is found by its `FunctionName` and `Name` and records
the alias ARN. An `AWS::Lambda::Version` is found only by its version ARN,
passed with `--resource`.
An `AWS::ElasticLoadBalancingV2::ListenerRule` is found by its `ListenerArn`
and `Priority` and records the rule ARN; a listener's default rule is never
found.

### Found without a flag

cdkd finds these types by the
[lookups above](#how-cdkd-finds-each-resource) when you run `cdkd import`
with no `--resource`, or with `--auto`.

| Service | Types |
| --- | --- |
| ACM | `AWS::CertificateManager::Certificate` |
| API Gateway v2 | `AWS::ApiGatewayV2::Api` |
| AppConfig | `AWS::AppConfig::Environment` (explicit `--resource <id>=<ApplicationId>\|<EnvironmentId>` only) |
| AppSync | `AWS::AppSync::GraphQLApi` |
| Auto Scaling | `AWS::AutoScaling::AutoScalingGroup` (by `AutoScalingGroupName`; a group without one needs `--resource <id>=<groupName>`) |
| Bedrock AgentCore | `AWS::BedrockAgentCore::Browser`, `AWS::BedrockAgentCore::CodeInterpreter` |
| Budgets | `AWS::Budgets::Budget` |
| CloudFront | `AWS::CloudFront::Distribution` |
| CloudTrail | `AWS::CloudTrail::Trail` |
| CloudWatch, Logs | `AWS::CloudWatch::Alarm`, `AWS::Logs::Delivery`, `AWS::Logs::DeliveryDestination`, `AWS::Logs::DeliverySource`, `AWS::Logs::LogGroup` |
| CodeBuild, CodeCommit | `AWS::CodeBuild::Project`, `AWS::CodeCommit::Repository` |
| Cognito | `AWS::Cognito::UserPool` |
| Connect | `AWS::Connect::Instance` (by `InstanceAlias`, which is unique per account and region; otherwise `--resource <id>=<instanceArn>`) |
| DLM | `AWS::DLM::LifecyclePolicy` |
| DocumentDB | `AWS::DocDB::DBInstance`, `AWS::DocDB::DBCluster`, `AWS::DocDB::DBSubnetGroup` |
| DynamoDB | `AWS::DynamoDB::Table`, `AWS::DynamoDB::GlobalTable` |
| EC2 | `AWS::EC2::VPC`, `AWS::EC2::Subnet`, `AWS::EC2::SecurityGroup`, `AWS::EC2::NatGateway`, `AWS::EC2::EIP`, `AWS::EC2::InternetGateway`, `AWS::EC2::RouteTable`, `AWS::EC2::NetworkAcl`, `AWS::EC2::Instance`, `AWS::EC2::VPCEndpoint` |
| ECR, ECS | `AWS::ECR::Repository`, `AWS::ECS::Cluster`, `AWS::ECS::Service`, `AWS::ECS::TaskDefinition` |
| EFS, FSx | `AWS::EFS::FileSystem`, `AWS::EFS::AccessPoint`, `AWS::FSx::FileSystem` |
| ElastiCache | `AWS::ElastiCache::CacheCluster`, `AWS::ElastiCache::SubnetGroup` |
| ELB v2 | `AWS::ElasticLoadBalancingV2::LoadBalancer`, `AWS::ElasticLoadBalancingV2::TargetGroup` |
| EMR | `AWS::EMR::Cluster` |
| EventBridge, Pipes | `AWS::Events::EventBus`, `AWS::Events::Rule`, `AWS::Events::Archive` (by `ArchiveName`; an archive without one needs `--resource <id>=<archiveName>`, since archives carry no tags), `AWS::Pipes::Pipe` |
| Fraud Detector | `AWS::FraudDetector::Detector` (by `DetectorId`; otherwise `--resource <id>=<detectorArn>`) |
| GameLift | `AWS::GameLift::GameServerGroup` (by `GameServerGroupName`, which is unique per account and region; otherwise `--resource <id>=<groupArn>`) |
| Glue | `AWS::Glue::Database`, `AWS::Glue::Table`, `AWS::Glue::Job`, `AWS::Glue::Crawler`, `AWS::Glue::Connection`, `AWS::Glue::Trigger`, `AWS::Glue::Workflow`, `AWS::Glue::SecurityConfiguration` |
| IAM | `AWS::IAM::Role`, `AWS::IAM::ManagedPolicy`, `AWS::IAM::InstanceProfile`, `AWS::IAM::User`, `AWS::IAM::Group` |
| Kinesis, Firehose | `AWS::Kinesis::Stream`, `AWS::Kinesis::StreamConsumer` (by `ConsumerName`, when `StreamARN` is a literal ARN; otherwise `--resource <id>=<consumerArn>`), `AWS::KinesisFirehose::DeliveryStream` |
| KMS | `AWS::KMS::Key`, `AWS::KMS::Alias` |
| Lambda | `AWS::Lambda::Function`, `AWS::Lambda::LayerVersion` |
| Lightsail | `AWS::Lightsail::Alarm` (by `AlarmName`) |
| Neptune | `AWS::Neptune::DBInstance`, `AWS::Neptune::DBCluster`, `AWS::Neptune::DBSubnetGroup` |
| RDS | `AWS::RDS::DBInstance`, `AWS::RDS::DBCluster`, `AWS::RDS::DBProxy`, `AWS::RDS::DBProxyEndpoint`, `AWS::RDS::DBSubnetGroup` |
| Route 53 | `AWS::Route53::HostedZone`, `AWS::Route53::RecordSet` and `AWS::Route53::RecordSetGroup` (by zone, `Name`, `Type` and `SetIdentifier`, each record verified live; the zone may be imported in the same run) |
| S3 | `AWS::S3::Bucket`, `AWS::S3Express::DirectoryBucket`, `AWS::S3Tables::TableBucket`, `AWS::S3Vectors::VectorBucket` |
| Secrets Manager, SSM | `AWS::SecretsManager::Secret`, `AWS::SSM::Document` (by `Name`; a document without one needs `--resource <id>=<documentName>`, since CDK puts no `aws:cdk:path` tag on it), `AWS::SSM::Parameter` |
| Service Discovery | `AWS::ServiceDiscovery::Service`, `AWS::ServiceDiscovery::PrivateDnsNamespace`, `AWS::ServiceDiscovery::HttpNamespace`, `AWS::ServiceDiscovery::PublicDnsNamespace` |
| SNS, SQS | `AWS::SNS::Topic`, `AWS::SQS::Queue` |
| Step Functions | `AWS::StepFunctions::StateMachine` |
| WAF v2 | `AWS::WAFv2::WebACL` |

### Need `--resource`

cdkd has nothing to look these types up by. Each one has no name of its own,
belongs to a parent resource, or links two other resources. Pass the physical
id with `--resource`, `--resource-mapping` or `--resource-mapping-inline`.

You pass nothing when CloudFormation can supply the id: under
`--migrate-from-cloudformation`, or with `--auto` and a CloudFormation stack
of the same name.

| Service | Types |
| --- | --- |
| API Gateway | `AWS::ApiGateway::Account`, `AWS::ApiGateway::Authorizer`, `AWS::ApiGateway::Deployment`, `AWS::ApiGateway::Method`, `AWS::ApiGateway::Resource`, `AWS::ApiGateway::RestApi`, `AWS::ApiGateway::Stage` |
| API Gateway v2 | `AWS::ApiGatewayV2::Authorizer`, `AWS::ApiGatewayV2::Integration`, `AWS::ApiGatewayV2::Route`, `AWS::ApiGatewayV2::Stage` |
| AppSync | `AWS::AppSync::ApiKey`, `AWS::AppSync::DataSource`, `AWS::AppSync::GraphQLSchema`, `AWS::AppSync::Resolver` |
| Bedrock AgentCore | `AWS::BedrockAgentCore::Evaluator`, `AWS::BedrockAgentCore::Runtime` |
| CloudFormation | `AWS::CloudFormation::CustomResource`, `AWS::CloudFormation::WaitCondition`, `AWS::CloudFormation::WaitConditionHandle` |
| CloudFront | `AWS::CloudFront::CloudFrontOriginAccessIdentity`, `AWS::CloudFront::OriginAccessControl` |
| CloudWatch | `AWS::CloudWatch::AnomalyDetector` |
| EC2 | `AWS::EC2::NetworkAclEntry`, `AWS::EC2::Route`, `AWS::EC2::SecurityGroupIngress`, `AWS::EC2::SubnetNetworkAclAssociation`, `AWS::EC2::SubnetRouteTableAssociation`, `AWS::EC2::TransitGatewayMeteringPolicy`, `AWS::EC2::VPCGatewayAttachment`, `AWS::EC2::VPNGatewayRoutePropagation` |
| EFS | `AWS::EFS::MountTarget` |
| ELB v2 | `AWS::ElasticLoadBalancingV2::Listener`, `AWS::ElasticLoadBalancingV2::ListenerCertificate` |
| EMR | `AWS::EMR::InstanceFleetConfig`, `AWS::EMR::InstanceGroupConfig` |
| EventBridge Scheduler | `AWS::Scheduler::Schedule` |
| IAM | `AWS::IAM::AccessKey`, `AWS::IAM::Policy`, `AWS::IAM::UserToGroupAddition` |
| Lake Formation | `AWS::LakeFormation::DataLakeSettings` |
| Lambda | `AWS::Lambda::EventInvokeConfig`, `AWS::Lambda::EventSourceMapping`, `AWS::Lambda::MicrovmImage`, `AWS::Lambda::NetworkConnector`, `AWS::Lambda::Permission`, `AWS::Lambda::Url`, `AWS::Lambda::WebFunctionEndpoint`, `AWS::Lambda::WebFunctionRevision` |
| RDS | `AWS::RDS::DBProxyTargetGroup` |
| S3 | `AWS::S3::BucketPolicy` |
| S3 Tables | `AWS::S3Tables::Namespace`, `AWS::S3Tables::Table` |
| SNS, SQS | `AWS::SNS::Subscription`, `AWS::SNS::TopicPolicy`, `AWS::SQS::QueuePolicy` |

### Cannot be imported

The plan reports these types as `unsupported` and skips them.

| Resource type | Why |
| --- | --- |
| `AWS::CloudFormation::Stack` | A plain import cannot adopt a nested stack. Use `--migrate-from-cloudformation`, which walks the tree. |

## Related

- [`cdkd export`](cli-export.md) and [Hand a Stack to CloudFormation](export.md):
  the opposite direction
- [State Store](state-management.md): state records, physical id
  formats, the bucket policy
- [Supported Resources](supported-resources.md): which types cdkd deploys
- [`cdkd bootstrap`](cli-bootstrap.md): cdkd-owned asset storage
