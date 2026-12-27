---
title: Secrets in state
description: "Which secret values cdkd keeps out of a state record, which it stores in the clear, and what a value stored as *** changes for later deploys, drift, rollback and export."
---

# Secrets in state

cdkd keeps a secret value out of the state record when it can tell that the
value is secret. In place of the value, the record holds either the reference
that names the secret or the mask `***`. AWS always receives the real value;
only what cdkd writes down changes.

```json
{
  "MasterUsername": "admin",
  "MasterUserPassword":
    "{{resolve:secretsmanager:prod/db:SecretString:password}}",
  "LicenseKey": "***"
}
```

This page covers what the record stores. To remove secrets from records that
already hold them, use [`cdkd scrub`](cli-scrub.md). This page is part of
[State Store](state-management.md).

## What cdkd stores for a secret

| Where the value comes from | What the record holds |
| --- | --- |
| A `{{resolve:secretsmanager:...}}` or `{{resolve:ssm-secure:...}}` reference | The reference text |
| A template parameter declared `NoEcho: true` | `***` |
| A custom resource response declared `NoEcho` | `***` |
| A credential AWS returns only when it is created: the `SecretAccessKey` of an `AWS::IAM::AccessKey` | `***` |
| The `Fn::Base64` encoding of a secret reference, such as EC2 `UserData` | `***` |
| A value an intrinsic derives from a secret reference: an `Fn::Split` piece or list, a `Fn::Join` / `Fn::Sub` over a piece | `***` |
| A value in which two secret values overlap, so no single reference renders it | `***` |
| A value read with `Fn::GetAtt` from another resource's attribute that repeats a property built from a secret, such as an `AWS::SSM::Parameter`'s `Value` | What the record holds for that property: the reference text or `***` |
| A piece that `Fn::Split` cuts from a custom resource's `NoEcho` attribute or an access key's secret, and text built around it | `***` |
| A piece that a nested stack cuts with `Fn::Split` from a parameter its parent filled with a whole secret | `***` in the nested stack's properties, attributes and outputs |

A reference can be resolved again on the next deploy, so storing it costs
nothing. A mask cannot be turned back into the value, and the rest of this
page describes what follows from that.

### A secret read through another resource's attribute

When a deploy has to send a value the record holds as `***`, cdkd builds it
again. Beside the mask the record keeps how: the public text around the secret,
the `{{resolve:...}}` reference, the version of the secret that was read, and
which piece was cut from it. It never holds the value or a hash of it. The
reader gets the value of that version, which is the one the resource it reads
holds. After you rotate a secret, a reader that spells the reference itself
receives today's value when it is sent. A deploy that has nothing to send reads
a secret for this only where an output of the stack, or of a nested stack, is
built from the value.

Where the record holds a reference and cdkd cannot confirm that the resource
still holds the value the reference gives now, cdkd does not send the text of
the reference. The same holds where the recorded version of the secret no
longer exists, and where no reference gives the value. A new resource, and one
you changed, is refused by name: `Cannot resolve P.Arn for R: cdkd's recorded
state holds a {{resolve:...}} reference there`. A resource you did not change,
which would be sent only because its secret may have moved, is left as it is
and named in a warning on each deploy until the value is sent. An `Fn::Sub` or
`Fn::Join` around a read of a whole reference, and a read of one through a
nested stack's output, take today's value instead, with a warning.
Deploy a change to the resource that is read in the same run, or use the
`{{resolve:...}}` reference directly.

cdkd does not read a secret of another AWS account. When
`Fn::GetStackOutput` with a `RoleArn` reads an output that is stored as `***`,
the stack that reads it is refused by name, even if you did not change it.
Output the secret's ARN from the other account, and use a `{{resolve:...}}`
reference with that ARN in the stack that needs the value.

An attribute the record does not hold is read from AWS. When it repeats a
property built from a secret, cdkd does not add it to the record, and reads it
again on each deploy that needs it.

cdkd also follows a secret, and a piece cut from one, into an attribute with
another name, and into longer text such as a URL. The exception is a
piece shorter than 4 characters: under another name it is stored in plain text.
A resource's name, and an ID or ARN that holds it, stay in plain text too, so do
not build a resource name from a piece of a secret.

A nested stack's output that holds such a piece is stored as `***` too, and is
built again in the same way, or from the `NoEcho` parameter the parent stack
passes. Neither gives an output that AWS or a custom resource returned only
once, such as an access key's secret, or one built from a `NoEcho` parameter
passed down through two nested stacks. A deploy that creates or changes a
resource that reads such an output is refused by name, unless it also changes
the resource inside the nested stack that supplies the value.

When a template moves a secret to another place without changing the value a
resource gets, such as a cut that moves from a nested stack to its parent,
cdkd sends nothing where the text of the references proves the value equal. A
create-only property (one CloudFormation replaces the resource for) is never
replaced over a change that cdkd cannot prove. The deploy warns instead and
names the options that apply the value (`--recreate-via-cc-api` and
`--recreate-via-sdk-provider`). This happens where a secret was rotated and moved in the same deploy, or where an older
cdkd wrote the record.

If a deploy fails after it changed such a reader, the automatic rollback and
`cdkd rollback` restore the reader, and build the earlier value again as above.
Where no reference gives it, that part is sent as AWS holds it now. If the
deploy had changed it, the rollback warns, names the property, and
`cdkd deploy` of the earlier template sends the earlier value. Where AWS does
not return the property either, `cdkd rollback` leaves the whole reader as it
is, names it and exits `2`.

> [!WARNING]
> Versions of cdkd without this rule stored these values in plain text. The
> next `cdkd deploy` replaces those it can recognise from the template, without
> updating any resource. A piece of a secret that a resource read under another
> attribute name, or inside longer text, stays in the record until the deploy
> updates both that resource and the one it reads. A nested stack whose row in
> the parent did not change is not run. To replace the values in every record
> now, run [`cdkd scrub`](cli-scrub.md). Rotate the secret afterwards: earlier object versions of `state.json` still
> hold it. Repair the record first, because neither command can recognise the
> old value after a rotation.

## Values that are stored in the clear

Treat `state.json` as sensitive, and limit who can read the state bucket and
its earlier object versions. cdkd cannot recognise every secret, and
`cdkd scrub` detects none of the following:

- Values that AWS reported, including ones your template never mentions.
  cdkd records what AWS reports in `observedProperties`, which is the baseline
  `cdkd drift` compares against. For a resource provisioned through Cloud
  Control it also records the reported values in `attributes`.
  [Import Existing Resources](import.md) describes this case.
- A credential attribute AWS can still read back, such as a Cognito user pool
  client's `ClientSecret`, and every resource property resolved from it.
  `cdkd diff`, `cdkd state show` and `cdkd state resources` mask it, but the
  record holds it in the clear.
- A physical id that is itself a credential: an `AWS::AppSync::ApiKey`'s id
  `<apiId>|<apiKeyId>` holds the API key. cdkd's log lines and `cdkd state`
  output mask the key segment, but the record stores it whole.
- A `NoEcho` parameter's value in a record written before schema version 11.
  It stays until the next `cdkd deploy`, and it stays in every earlier object
  version of the record.
- A custom resource's response `Data`, unless the handler sets
  `NoEcho: true`.
- A resource name built from a secret, described next.

### A resource named after a secret keeps that name in state

Suppose a secret's value is used as a resource's name:

```ts
new sqs.Queue(this, 'Queue', {
  queueName: SecretValue.secretsManager('prod/tenant').unsafeUnwrap(),
});
```

The queue's name is now the secret's value, and that value is no longer
secret: AWS shows the name in its console, API responses, ARNs and
CloudTrail, cdkd needs it to find the queue again, and every resource that
refers to the queue receives it. cdkd treats such a name as public, so it may
also appear unmasked in CLI output, logs and deployment events. Keep secrets
out of names. The same applies to a `NoEcho` parameter used as a name. The
value is stored in:

- the queue's `physicalId`;
- another resource's resolved copy of the name, or of an identifier that
  contains it, such as the `Resource` ARN in an IAM policy. A copy of an
  attribute other than the physical ID (the queue's ARN) stores the reference
  in place of the name, except on the deploy that creates or replaces the
  queue, which stores it as read (the next deploy updates it to the
  reference);
- stack outputs, the exports index, `rollback-journal.json`, the queue's
  `orphans` entry if a rollback keeps the queue, and its `supersededResources`
  entry while a deploy or rollback keeps a replaced copy for a later delete;
- the `physicalId` field of a [deployment event](deployment-events.md).

The queue's own `properties` still hold the reference, or `***` for a `NoEcho`
parameter. When the name comes from a `NoEcho` parameter, the deploy warns.

A copy of the physical ID itself that another resource reads, such as a queue
policy's `Queues` URL, can be stored as the ID is, so that cdkd can address the
queue through it. That covers a copy read with `Ref` or `Fn::GetAtt` in the
same stack, a physical ID of another stack in the same account read with
`Fn::ImportValue` or `Fn::GetStackOutput`, and one a parent stack read and
passed to a nested stack's parameter. The resource's own attributes that hold
its physical ID (an SNS topic's `TopicArn`), a stack output or export holding
a physical ID, and a nested stack's output holding one of its resources'
physical IDs are stored as the ID is too. This can hold
even where the name is a secret's whole value or a `NoEcho` parameter's, and
even in a property of that resource that is itself read from the secret: those
characters are already in the queue's `physicalId`. A leaf the template spells
as the reference itself stays the reference. A record an older cdkd wrote is
repaired by the next `cdkd deploy`.

cdkd masks the name in its logs and in `cdkd diff` output where it recognises
that the value was read from a secret. Commands that print a stored record,
such as `cdkd state show` and `cdkd events`, print the name as stored.

CloudFormation behaves the same way and
[advises against](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/dynamic-references.html)
putting sensitive data in an identifier property. The fix is in your CDK code:
do not use a secret as a name.

## `NoEcho` parameters

Where a template parameter declared `NoEcho: true` supplies a value, cdkd
stores `***` in every part of the record that would hold the value:

| Part of the record | What is stored |
| --- | --- |
| `properties`, `observedProperties` | `***` at every position the parameter fills, whatever the type or length |
| `attributes` | `***` for an attribute declared `NoEcho`, and for one that echoes the value back, such as an SSM parameter's `Value`. An attribute cdkd read back from AWS is left out instead |
| `outputs`, the exports index | `***` for an output whose value reads the parameter |
| `rollback-journal.json` | The same masks |

A string that contains the value is stored as `***` whole, so the text around
the value is not in the record either.

A resource's physical ID is never masked. See
[A resource named after a secret](#a-resource-named-after-a-secret-keeps-that-name-in-state).

### How a deploy compares a masked value

The record only says `***`, so a deploy cannot compare the new value with the
stored one directly. cdkd resolves the parameter again on every deploy and then
decides for each property that reads it. The decision depends on whether the
property can be updated in place or is create-only (changing it replaces the
resource), whether AWS reports the property's current value, and, for one it
does not report, whether the record holds a MAC of the value it was last sent.

| The property | What the deploy does |
| --- | --- |
| Updatable, and AWS reports it | Reads the resource; skips an unchanged value, updates a changed one |
| Updatable, and AWS does not report it | Compares MACs (see below): skips an unchanged value, updates a changed one. Otherwise sends the value on every deploy, with one info line per resource |
| Create-only, and AWS was seen to report it exactly | Reads the resource; a changed value replaces the resource |
| Create-only otherwise | Never replaces; warns on every deploy while it cannot confirm the value |
| Create-only, and the read failed | The resource fails with a message to re-run |

An RDS `MasterUserPassword` is an example of the second row: AWS never returns
a password.

**Comparing a value AWS does not report.** When the deploying identity may
call `kms:GenerateMac` on the key `alias/cdkd-noecho-mac` (the first deploy
that needs it creates it), each deploy computes a KMS HMAC (`HMAC_SHA_256`)
of every `NoEcho` parameter value, bound to the stack and the parameter, and
records it for each property that was sent the value. The record holds only
the MAC, never the value. The next deploy computes the MAC again and compares:

- An equal MAC means the property is not sent again when it reads nothing
  except `NoEcho` parameters, literals and the stack's own pseudo parameters
  (`AWS::Region`, `AWS::AccountId`, ...).
- A property that also reads other inputs (a resource attribute such as a
  Lambda function's ARN, another parameter, a condition, a mapping, a
  cross-stack value) could have changed without its MAC changing. Its MAC
  record also holds a hash of those inputs as the deploy that sent it
  resolved them, so an equal MAC skips it only while today's inputs resolve
  to the same hash. An input cdkd cannot resolve and hash (a custom resource's
  attribute, a value derived from a secret, a `{{resolve:...}}` reference
  an intrinsic such as `Fn::Join` or `Fn::Sub` joins to another value) sends
  it as without a MAC.
- A different MAC means the value changed, so the property is sent.
- No MAC, for example on the first deploy after an upgrade, after the key was
  replaced, after a failed update or a rollback, or without the key or the
  permission, means the deploy behaves as without this feature: the property
  is sent, and the MAC is recorded for the next deploy.

A REST API's `Body` (`AWS::ApiGateway::RestApi`) is the one exception to
sending without a MAC. Re-putting the definition deletes every resource the
stack declares on the API outside it, so a `Body` cdkd cannot compare is not
put, and the deploy warns that a change to the value alone is not applied. A
`Body` is compared once the key and the permission are in place, a create or a
put has recorded its MAC, and its other inputs, such as a Lambda function's
ARN, resolve to what they were at that put; one reading an input cdkd cannot
resolve and hash keeps the warning.

A stack with no `NoEcho` parameter makes no KMS call. A stack that has one
makes one `GenerateMac` call per `NoEcho` parameter per deploy, run in
parallel, and only when a resource that reads one is created or updated. A
missing key, a missing permission, a KMS throttle or an AWS Emulator target
never fails a deploy: it logs one line naming the error and keeps the
behaviour without a MAC.

The first deploy that needs the key in an account and region creates it, when
the deploying identity may call `kms:DescribeKey`, `kms:CreateKey`,
`kms:PutKeyPolicy` and `kms:CreateAlias`; every deploy then needs
`kms:GenerateMac` on the key. A reader of the
state file cannot test a guess against a MAC: that needs `kms:GenerateMac` on
the key, which reading the state bucket does not grant. Two things a reader
does learn, from `state.json` and its older S3 versions: when a value changed
(its MAC changed), and when a value came back (an earlier MAC reappears). And
an identity that can both read the state bucket and call `kms:GenerateMac` on
the key can test guesses, so grant that action to the deploying identity
only, not through a broad policy such as `kms:*` on every key.

A stack whose only difference is that its resources read a `NoEcho` parameter
is reported as `No changes`.

**Applying a new value that cdkd will not replace for.** In the fourth row,
cdkd keeps the resource because it cannot tell whether the value changed. To
apply a new value, replace the resource yourself with
`--recreate-via-cc-api <logicalId>` or
`--recreate-via-sdk-provider <logicalId>`.

**Approving a replacement.** A replacement found by reading the resource goes
through the usual guard for stateful resources
(`--force-stateful-recreation`). The approval prompt before the deploy cannot
see this replacement, because the prompt is built without reading AWS. So
under `--require-approval=destructive` or `any-change` the deploy asks again
when it reaches the replacement. `--yes` approves it.

### A `NoEcho` parameter that holds a dynamic reference

When the parameter's value is a `{{resolve:...}}` reference, given as its
`Default` or with `--parameters`, cdkd reads the reference once per deploy and
sends what it stands for, as CloudFormation does. `Ref`, `Fn::Sub` and
`Fn::Join` use the value; `Fn::Split`, `Fn::Select` and the stack's conditions
work on the text first. State, the journal, events and logs show `***`: neither
the value nor a reference given with `--parameters`.

- **The MAC names the reference, not its value**, so a rotated secret is not a
  change, as for a reference written in the template. For a property AWS
  reports, the deploy prints one line saying that the secret was rotated since
  it was sent. To send the new value, change the reference (a version stage or
  ID, for example) or replace the resource.
- **A resource an earlier cdkd sent the text to** is sent the value once, in
  place. A create-only property is not replaced for it: the deploy warns and
  names the flag to replace the resource with. An older cdkd run on the stack
  afterwards sends the text again.
- **Without a usable MAC key**, a property AWS does not report is sent on every
  deploy, as for any `NoEcho` parameter, and one warning per deploy names what
  to grant.
- **A custom resource is refused** when the reference names a secret, before
  anything changes. One an earlier cdkd gave the text to stays as it is while its
  properties do not change, and its `Delete` event carries that text, never the
  value.

### What `cdkd diff` shows

`cdkd diff` cannot read AWS, so it compares the masks. It prints one note per
stack saying how many unchanged resources read a `NoEcho` parameter. That note
does not count as a change for `--fail`.

A property whose recorded MAC differs from today's value is shown as changed,
as the deploy sends it, and a note names it; another note names a property an
earlier cdkd sent the text of a reference. `cdkd diff` computes MACs only
when a record holds one, and for a nested stack only when a `NoEcho` parameter
of it holds a reference. It does not announce that, without a usable MAC key, a
nested stack whose own `NoEcho` default holds a reference runs on every deploy.

### What other commands do with a masked value

- **`cdkd drift`** reports a masked position in its own group and prints
  neither the stored nor the live value. The position does not affect the exit
  code, and `--accept` and `--revert` leave it alone.
- **`cdkd rollback`** reads a masked position back from AWS and sends that
  value, and says so. It refuses when it cannot read the position, and when the
  deploy changed that property, because AWS then holds the new value.
- **`cdkd import` and `cdkd scrub`** store `***` at every position that
  today's template fills from a `NoEcho` parameter.
- **`cdkd export`** exports the record. The exported template reads the
  parameter.

### Edge cases

**A delete needs a property that a `NoEcho` parameter fills.** The record
holds `***` where the delete needs the value, so cdkd cannot address the
resource. `cdkd destroy`, or a deploy that removes the resource, skips the
delete, keeps the record and exits non-zero. Delete the resource by hand, then
run `cdkd state orphan` to drop the record.

**Another stack reads an output that a `NoEcho` parameter serves.** This works
only when both stacks deploy in one run, for example `cdkd deploy --all`. A
separate run of the consuming stack reads `***` and is refused.

**A nested stack's parameter is filled from a `NoEcho` source.** The child
stack treats the parameter as `NoEcho`, whatever the child template declares.

**An `Export.Name` holds a `NoEcho` value.** The export is not published, and
the deploy warns.

**A cross-stack read's name carries a secret.** cdkd records the export name of
every `Fn::ImportValue`, and the stack and output names of every
`Fn::GetStackOutput`, in the consumer's state. A name that reads a `NoEcho`
parameter, or holds an `Fn::Split` piece or `Fn::Base64` encoding of a
`{{resolve:...}}` value, would be stored in plain text there, so cdkd refuses
the read. A name chosen through a lookup over such a value (an `Fn::FindInMap`
key, `Fn::GetAZs`, `Fn::Cidr`) or in an `Fn::If` branch the condition did not
select is not refused.

**A failed deploy moved a literal value onto a `NoEcho` parameter.** An
earlier record that its own deploy found free of `NoEcho` values keeps that
literal, in state and in the rollback journal, where only `NoEcho` parameters
fill the position now and the value neither equals nor shares text with a
`NoEcho` value the deploy holds. `cdkd rollback` restores it, so redeploying
the earlier template replaces nothing. The record only keeps text it already
held in plain text. A value that holds a `NoEcho` value, or a position a
`NoEcho` attribute or a `{{resolve:...}}`-valued parameter fills, is stored as
`***`: redeploying the
earlier template sends it again, and replaces the resource for a create-only
property.

**Values that still reach the record in plain text:**

- a value shorter than 4 characters, or a number, that lands somewhere the
  template does not name directly, such as inside a text that AWS fills under
  another property. A leaf that reads such a value through a `NoEcho`
  attribute, an `Fn::ImportValue` or an `Fn::GetStackOutput`, alone or inside
  an `Fn::Join` or `Fn::Sub`, is stored as `***`. The
  definition of a state machine or a Bedrock flow is not such a place: cdkd
  masks a value of any length there;
- a part of a secret taken with `Fn::Split`, where AWS repeats it under a
  property the template does not set and cdkd saved the record before it masked
  such parts. `cdkd drift` can print it once AWS holds a different value. A
  deploy that changes the resource, or `cdkd state refresh-observed`, masks it;
- the record of a resource the template no longer names, such as a resource
  being deleted or an `orphans` entry;
- outputs saved after the deploy failed while resolving outputs.

The contributor page
[State schema internals](state-schema-internals.md#version-11-stores-noecho-values-as)
has every case.

### Upgrading from a record written before version 11

There is nothing to run. Schema version 11 is the version that introduced the
masks. The first `cdkd deploy` after you upgrade compares each value with the
plaintext the old record still holds. For an unchanged value it updates and
replaces nothing, and it saves `***`.

> [!WARNING]
> Rotate any `NoEcho` value a stack held before the upgrade. Earlier object
> versions of `state.json` still contain it, and cdkd does not purge them
> unless `cdkd state destroy` removes the record.

Only a `cdkd deploy` masks a record. A command that has no template, such as
`cdkd state refresh-observed` or `cdkd drift --accept`, saves the record as
`version: 11` without masking anything. So the version number alone does not
tell you that a record's values are masked.

## Custom resources that read a `NoEcho` parameter

cdkd cannot read a custom resource back from AWS, so it cannot tell whether
the value changed. It therefore calls the handler on every deploy.

| Request | What the handler receives |
| --- | --- |
| `Update` | `ResourceProperties` holds the real value; `OldResourceProperties` holds `***` at that position |
| `Delete` | The real value when cdkd can resolve it again from the template; otherwise cdkd skips the delete |

If your handler's `Update` is not idempotent, or it compares the old and new
properties, pass it the name or ARN of a secret and have it read the value
itself.

### When the delete is sent

`cdkd destroy` run with the CDK app resolves the value again from the template
and sends the delete. So does `cdkd deploy --recreate-via-cc-api <logicalId>`.

The handler receives the value the parameter has today. If the parameter
changed since the last deploy, the handler gets the new value.

### When the delete is skipped

cdkd skips the delete and keeps the record when it cannot resolve the value
again. That happens when:

- the command has no template. This covers `cdkd state destroy`, a deploy that
  removed the resource from the template, and a rollback;
- the property read an attribute that a custom resource or a nested stack
  declared `NoEcho`;
- the template changed in a way that makes the stored position unreliable. The
  template no longer reads a `NoEcho` parameter there, the property's template
  text or resolved inputs changed since the last deploy, the resource changed
  type, the template carries a `Transform`, or the template was synthesized
  for another region;
- on `cdkd destroy`, the expression reads anything other than parameters,
  pseudo parameters and literals, or a parameter cannot be bound;
- the record holds `***` at a position it does not list as `NoEcho`, as a
  record from an earlier cdkd does. Run `cdkd deploy` or `cdkd scrub` once to
  record the positions, then destroy.

After such a skip, a stack destroy keeps what the custom resource depends on
(its handler included), so a `cdkd destroy` from the app retries the delete
once it can re-resolve the value. To give up instead, remove what the handler
manages by hand and drop only that record with
`cdkd state orphan <stack> --stack-region <region> --resource <logicalId>`.

## Custom resource responses marked `NoEcho`

A custom resource handler can mark its response `Data` as sensitive by setting
`NoEcho: true` on the response:

```js
// in the handler
return {
  PhysicalResourceId: id,
  Data: { Token: mintedToken },
  NoEcho: true,
};
```

cdkd then stores every string in that `Data` as `***`. The mask appears in
three places: the custom resource's own `attributes`, the `properties` of
every resource that read the value through `Fn::GetAtt`, and `outputs`. A
longer string built around the value is stored as `***` whole.

Resources that depend on the value are still created with the real one, as in
CloudFormation. Without `NoEcho: true`, the record holds the handler's values
in the clear.

A piece that `Fn::Select` and `Fn::Split` cut from the value is stored as `***`
too. A piece of `Data` that repeats the custom resource's `ServiceToken`, the
region or a property of the custom resource holds no secret and stays readable.

Public `Data` that another resource returns under a different attribute name is
stored as `***` too, whole or inside longer text such as an `Fn::Join`. When the
custom resource does not run, a reader of such an attribute that you did not
change is left as it is, and one you changed is refused, as the reader of a
secret is. If the `Data` equals a property of the custom resource, longer text
or a piece built from it is stored readable, and the next deploy that does not
run the custom resource is refused even where you changed nothing. Read that
property directly instead. An attribute named like the property it repeats is
not affected.

If a deploy with `--no-rollback` updates the custom resource and then fails
before it updates a reader, the record keeps that the reader is behind. The next
deploy sends the reader again. If it cannot read the attribute, it leaves the
reader as it is, names the attribute in a warning, and says so again each time
until the value is sent.

A record an older cdkd wrote can hold such a piece in the clear. cdkd cannot
tell whether it is still the current one, so a deploy refuses the resource, as
the older cdkd did. Change one of the custom resource's properties in the same
deploy, or run [`cdkd scrub`](cli-scrub.md), which masks it. Then rotate the
value.

### A later deploy cannot recover the value

The handler generated the value, so there is no reference cdkd could resolve
again. Once the mask is in the record, the only way to get the value back is
to run the handler.

**A later deploy must write the value, but the custom resource is unchanged.**
An unchanged custom resource's handler does not run, so cdkd has only the mask
and refuses the write. Change one of the custom resource's properties so that
its handler runs again in the same deploy.

**The handler runs and returns the same value.** cdkd cannot tell that the
value is the same, so each resource that reads it takes one redundant update.
A reader that is itself a custom resource has its own handler called again.

**The value sits in a create-only property of a reader.** cdkd reads the
reader from AWS first. It replaces the reader only when AWS cannot confirm
that the reader already holds the new value.

**The reader is in another stack.** It gets the value only when both stacks
deploy in one `cdkd deploy` run. Redeploying the producing stack alone does
not help, because the value is masked again on its way into that stack's
record.

### An access key's secret

AWS returns the `SecretAccessKey` of an `AWS::IAM::AccessKey` only when the
key is created. cdkd treats it as a `NoEcho` response: the resource that reads
it in the same deploy gets the real value, and cdkd stores `***` in its place
everywhere it writes: the key's record, every reader's `properties`, `outputs`,
the exports index and the rollback journal.

A state an older cdkd wrote holds the value in the clear:

- `cdkd deploy` masks it on its next run, even when nothing else changed.
- `cdkd scrub` masks it too, and on a versioned state bucket purges the
  rewritten file's earlier versions. Once a deploy has already masked it, run
  `cdkd scrub --purge-history` to remove the earlier versions.
- Rotate the key either way: a value that was stored in the clear must be
  treated as exposed.

#### When a reader needs the secret later

After the deploy that created the key, cdkd cannot supply the value again.

| Change to a resource that reads the secret | What cdkd does |
| --- | --- |
| Created after the key exists, in this or another stack | Refused before any resource is created or changed |
| Replaced | Refused before any resource is created or changed |
| The property holding the secret changes | Refused before any resource is created or changed |
| An `AWS::SecretsManager::Secret` in the key's stack whose `SecretString` is the secret alone, other properties change | Updated; `SecretString` is not sent |
| Any other reader, or such a secret in another stack, other properties change | Refused before any resource is created or changed |
| Created to read a nested stack's output holding the secret, while the nested stack does not change | Refused before any resource is created or changed |
| A property that names the resource (create-only) reads the secret | Refused, even on the key's first deploy |

`cdkd diff` prints the same message for each refusal. To proceed, create a new
key in the same deploy by changing the key's `Serial` property (inside the
nested stack when the key lives there). Its readers
take the new secret and the old key is deleted, so everything using the old
secret must switch to the new one. A reader in another stack gets the new
value only when both stacks deploy in one run (`cdkd deploy --all`).

If a deploy that rotates the key fails, the rollback cannot give a reader the
old secret back. It keeps the new key and its readers as they are, and says so,
in one of two ways:

- When AWS refuses to revert a reader, the new key stays the stack's current
  key and the old one stays as the deploy left it. `cdkd deploy` finishes the
  rotation.
- Otherwise the rollback restores the old key and keeps the new one as a kept
  copy. A redeploy cannot rotate again: it needs a third key, which IAM refuses.
  Retire the kept key as
  [Roll Back a Failed Deploy](rollback.md#what-a-rollback-cannot-bring-back) describes.

CloudFormation keeps the secret inside the service and can serve these cases;
cdkd keeps no copy. See
[CloudFormation compatibility](cloudformation-compatibility.md#cdkd-can-stop-an-update-that-cloudformation-accepts).

### What other commands do with the mask

| Command | Behaviour |
| --- | --- |
| `cdkd drift` | Masks the live value; `--accept` refuses to write it into the baseline |
| `cdkd rollback` | Refuses to replay a record that holds the mask. The automatic rollback of a failed deploy can still restore a value that run resolved |
| `cdkd export` | Blocks a resource whose properties hold the mask |

### The `Fn::Base64` encoding of a secret reference

cdkd masks the `Fn::Base64` encoding of a secret reference in the same way,
because the encoding decodes straight back to the secret. The same commands
refuse it in the same places.

No custom resource is involved, so forcing one to run changes nothing. A
deploy that changes the resource sends the encoding again. Another resource
can read the encoded copy through an attribute that repeats the property, as
[A secret read through another resource's attribute](#a-secret-read-through-another-resource-s-attribute)
describes. Through any other attribute the read is refused, so build the value
from the secret's own reference there.

### Two secret values that overlap in one value

When the resolved text of one secret runs into another's (`us-east-1${B}`,
where another secret's value is `us-east-1` followed by the start of `B`'s),
no single reference renders the shared characters, and storing one reference
beside the rest would keep part of the other secret in the clear. cdkd stores
the whole value as `***` instead, and the same commands refuse it in the same
places. Another resource can still read it through
[an attribute that repeats the property](#a-secret-read-through-another-resource-s-attribute).
A deploy that changes the resource sends the value again; to end the
refusals, change the property, or rotate one of the secrets, so that the two
values no longer overlap.

A cdkd before this behaviour stored such a value as one reference followed by
the rest of the other secret in plaintext. `cdkd scrub` does not repair that
record, since the secret it would need is no reference the record holds. The
next deploy of the resource does: where the record holds exactly what the old
cdkd stored for today's value, it is rewritten to `***` without sending
anything. Earlier versions of `state.json` in the versioned bucket keep the
partial value until [`cdkd scrub --purge-history`](cli-scrub.md#what-a-real-run-removes-and-what-it-cannot)
deletes them, so treat the exposed secret as compromised and rotate it.

The full rules, including which longer strings are kept, are on the
contributor page
[State schema internals](state-schema-internals.md#noecho-custom-resource-responses).

## Related

- [`cdkd scrub`](cli-scrub.md): remove secrets from existing records and
  audit a stack
- [State backup and bucket security](state-management-backup-and-security.md):
  who can read the bucket, and what earlier object versions keep
- [State Store](state-management.md): where state lives and what a
  record contains
