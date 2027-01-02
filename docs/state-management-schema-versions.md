---
title: Schema versions and upgrades
description: "How cdkd handles state records written by older and newer versions, what each schema version added, and what the stackInstanceId, provisionedBy, exportNames and skippedOutputs fields do."
---

# Schema versions and upgrades

Every state record carries a schema `version`, and the current one is `20`.
Versions 17 to 20 are written only for a record that holds what they added
([below](#what-each-version-added)); any other record is written as `16`.
A newer cdkd reads every older version, so upgrading cdkd needs no migration
step. An older cdkd cannot read a record that a newer one has written, unless
the newer version only added fields and the older cdkd knows how to read such a
record read-only ([below](#reading-a-newer-record-read-only)).

```bash
# includes the schema version read from the bucket
cdkd state info

# the "version" one record was last saved with
cdkd state show MyStack --json
```

This page is part of [State Store](state-management.md).

## Upgrading cdkd

A newer cdkd upgrades an older record in memory when it loads the record. The
next time cdkd writes the record, it saves the record in the current version.
There is no migration command and nothing to run.

## Mixing cdkd versions on one stack

An older cdkd refuses a record written in a version it does not know, and
exits:

```text
Unsupported state schema version 21 for stack MyStack. This cdkd binary supports versions 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20. Upgrade cdkd to a version that supports schema 21.
```

cdkd writes the lowest version from 16 to 20 that holds everything the record
carries: a record with none of what versions 17 to 20 added is written as 16.
So once a newer cdkd has written a stack's record, an older cdkd fails on that
stack (for versions 17 to 20, only while a record holds what they added).
That includes an older cdkd reading the stack as a consumer: a
`Fn::GetStackOutput` from another stack or account, or a nested stack's
parent. Upgrade every machine and CI job that deploys a stack, or reads its
outputs, at the same time.

### Reading a newer record read-only

A record can also name the oldest schema version that can read it, in a
`minReaderVersion` field. A future schema version that only adds fields an
older reader can safely ignore keeps `minReaderVersion` at the older version.
The cdkd release that includes this change, or a later one, then reads such a
record even though its `version` is newer, but only for commands that do not
write it:

- `cdkd diff`, which also reports that `cdkd deploy` would refuse the record
- `cdkd state show`, `cdkd state resources` and `cdkd state list`
- another stack reading this stack's outputs through `Fn::GetStackOutput` or
  `Fn::ImportValue`, and a nested stack's parent reading the child's outputs
- `cdkd local`, which reads recorded values without writing them

A command that would write the record, such as `cdkd deploy`, `cdkd destroy`,
`cdkd rollback` or `cdkd import`, refuses it when it loads the record, before it
changes anything in that stack. Writing would drop the fields this cdkd does not
know. The refusal is per stack: a multi-stack deploy has already deployed the
stacks before it, and a nested stack is loaded by its own deploy, after its
parent's earlier resources. The error names the newer version:

```text
State for stack MyStack was written by a newer cdkd (state schema version 18). This cdkd binary can read it but must not write it: a write would drop the fields it does not know. Upgrade cdkd to a version that supports schema 18.
```

Releases before this change do not read `minReaderVersion`, and refuse every
record whose `version` they do not know. Adding the field is not a schema bump:
records written by the release that includes this change are the same as
before, so an older cdkd that reads them today still can.

## What each version added

| Version | What it added |
| --- | --- |
| 1 | The original layout, with no region in the key; still readable |
| 2 | The region in the key |
| 3 | `observedProperties`, the drift baseline |
| 4 | `imports` |
| 5 | `deletionPolicy`, `updateReplacePolicy` |
| 6 | The nested-stack parent fields |
| 7 | `provisionedBy` |
| 8 | `outputReads` |
| 9 | `exportNames` |
| 10 | `observedBaselineRefused` |
| 11 | `NoEcho` values stored as `***` |
| 12 | `referenceProvenance`, `outputReferenceProvenance`: where each stored secret reference was resolved, and at which secret version |
| 13 | `stackInstanceId`: the id of the stack's current lifetime, recorded when the stack is first written; `nameGeneration`, `nameGenerationHigh` and `retiredNameGenerations`: which generated name each resource holds |
| 14 | `unsettledProperties`: the properties a failed update had started changing, which the next deploy sends again |
| 15 | `unsettledItems`: the indexes, tags and metrics a failed update had added, which the next deploy removes when the template no longer names them |
| 16 | `stackIdFromInstance`: set on a stack first deployed with this version, whose `AWS::StackId` then ends in a per-stack UUID instead of `cdkd`. A stack deployed before keeps `cdkd`, so nothing named from it changes |
| 17 | `noEchoValueMacs`: a KMS MAC of each `NoEcho` parameter value a property was last sent, so an unchanged value is not re-sent ([Comparing a value AWS does not report](state-management-secrets.md#how-a-deploy-compares-a-masked-value)). Written only for a record that holds one |
| 18 | `versionsSent` in `referenceProvenance`: the recorded secret version of a reference was sent to AWS, so an update can leave an unchanged write-only value unsent. Written only for a record that holds one |
| 19 | `heldForCredentialReaders` on a `supersededResources` entry: the old copy of a replaced credential, such as an access key, kept while a reader may still hold it. Written only for a record that holds one |
| 20 | An [FSx file system](supported-resources-type-notes.md#fsx-file-systems) keeps its managed routes in `retainedFsxRouteTableIds` during omission. Pending association IDs or configuration member names in `unsettledItems` also require this version |

[What a state record contains](state-management.md#what-a-state-record-contains)
says what each field means. The contributor page
[State schema internals](state-schema-internals.md#schema-version-history) has
the full history of each version.

## The first deploy after an upgrade

The first deploy of a stack after an upgrade can do a little extra work,
depending on how old the record is.

**From before version 3.** The deploy records `observedProperties` for the
existing resources in the background. `cdkd drift` needs that field as its
baseline. Pass `--no-capture-observed-state` to skip the capture. To record
the field without a deploy, run `cdkd state refresh-observed MyStack`.

**From before version 5.** The deploy reports an `UPDATE` for every resource
whose template carries a `DeletionPolicy` or an `UpdateReplacePolicy`. The
deploy only writes the attribute into the record. It makes no AWS call for
these updates.

**From before version 11.** The deploy replaces `NoEcho` values in the record
with `***`.
[Secrets in state](state-management-secrets.md#upgrading-from-a-record-written-before-version-11)
describes what to rotate afterwards.

**From before version 12.** For each resource the deploy leaves unchanged
whose record holds a `{{resolve:...}}` reference, the deploy looks the
reference up once more, in the background, to record which region resolved
it and the secret's version ID. It sends nothing to the resource and changes
no other field. If it cannot tell where a reference was resolved, it records
nothing for that reference and prints one warning naming the resource; the
next update of that resource records it. A lookup that is throttled is tried
again on the next deploy. Later deploys make no extra call.

**From before version 13.** Nothing extra. A stack whose record an older
cdkd wrote keeps no `stackInstanceId`, and it never gets one: only a stack's
first state write records the id. See
[`stackInstanceId`](#stackinstanceid-the-lifetime-of-a-stack).

## `stackInstanceId`: the lifetime of a stack

A stack's first state write records `stackInstanceId`, a random id that
names this lifetime of the stack. The first write is the stack's first
deploy (or the partial record a failed first deploy saves), or
`cdkd import` creating the record. The id is kept until the record is
deleted (`cdkd destroy`, `cdkd state destroy`, `cdkd state orphan`,
`cdkd export`, or `cdkd rollback` of a first deploy), so a stack created
again gets a new one. A record without the field, which is every record an
older cdkd wrote, belongs to a stack created before the field existed; it
keeps no id. cdkd never prints the id: `cdkd state show --json` shows
`<withheld>` in its place.

Once a first deploy is going ahead (past `--require-approval`), it writes
the id to `stack-instance.json` beside `state.json` before it creates any
resource, and deletes that object once `state.json` holds the id. A first deploy interrupted before its record was written
leaves the object, and the next deploy of the stack takes the id from it.

The id is what makes a stack's generated names its own: a resource your
template does not name is called `<StackName>-<LogicalId>-` plus 12 hex
characters derived from the id. A stack without one keeps the older
`<StackName>-<LogicalId>` names.

## Name generations: a new name for each replacement

On a stack with a `stackInstanceId`, the 12-character suffix also hashes the
resource's name generation, recorded per resource:

| Field | On | Meaning |
| --- | --- | --- |
| `nameGeneration` | A resource | The generation its generated name was derived at. Absent means `0`, the name a first create uses |
| `nameGenerationHigh` | A resource | The highest generation a replacement ever created for it, when that is above `nameGeneration`. Set when a rollback restores the old resource |
| `retiredNameGenerations` | The stack | For each logical ID whose resource left the stack (a delete, a `Retain` that kept it, `cdkd orphan` or `cdkd state orphan --resource`, or a rollback that left a `Retain` resource), the generation it left at |

A replacement creates the new resource one generation past the highest the
record knows, so the new name differs from the old one and cdkd creates the
new resource before it deletes the old one, as CloudFormation does. A logical
ID added again after its resource left starts one past its retired
generation, so it never asks for the name the kept resource holds. Every value
is computed from the state record, so a re-run after a crash derives the same
names.

A stack without a `stackInstanceId` never writes these fields, and its
generated names do not change on a replacement. A value that is not a
non-negative whole number makes cdkd refuse the stack until the record is
repaired.

## `provisionedBy`: which route owns a resource

cdkd creates a resource through one of two routes: its own SDK provider for
the type, or the Cloud Control API as a fallback.
[Provisioning Layers](provisioning-layers.md) explains the two. Each resource
entry records the route that created it in `provisionedBy`, as `sdk` or
`cc-api`. A custom resource is recorded as `sdk`.

`cdkd state show` prints the field for each resource as `ProvisionedBy: sdk`
or `ProvisionedBy: cc-api`.

Two commands read it. `cdkd destroy` uses it to choose how to delete the
resource, and `cdkd drift` uses it to choose how to read the resource.

A recorded `cc-api` keeps the resource on Cloud Control for later deploys.
This holds even after cdkd gains an SDK provider for the type, because
switching routes could change the physical ID.

### Edge cases

**A record with no `provisionedBy`.** A record written before version 7 has no
such field, and `cdkd state show` prints
`ProvisionedBy: (sdk, legacy default)` for it. The
resource is not tied to a route, so cdkd chooses the route again on the next
deploy.

**A resource that returns to the SDK provider.** A few types move from Cloud
Control back to the SDK provider without being asked. cdkd allows this only
for a type whose SDK provider addresses the resource by the same physical ID,
so the move replaces nothing. `cdkd diff` marks such a resource
`[returning to SDK provider]`. Pass `--pin-cc-api <logicalId>` to decline the
move for that deploy.

**A type Cloud Control cannot manage correctly.** Such a type moves to the SDK
provider whether or not you pass `--pin-cc-api`.

The contributor page
[State schema internals](state-schema-internals.md#version-7-adds-provisionedby-v7-writers)
lists the types and the conditions.

## `exportNames`: which outputs are exports

`outputs` holds plain output names and export names side by side.
`exportNames` lists the keys that are exports, and only those keys can satisfy
an `Fn::ImportValue` in another stack.

| `exportNames` | Meaning |
| --- | --- |
| A list of names | Only these keys can be imported |
| `[]` | The stack exports nothing |
| Absent | A record from before version 9 |

In a record from before version 9, every output key can be imported until the
stack is next deployed. That deploy writes the field, even when the template
did not change.

### Two stacks export the same name

The stack deployed most recently wins, and cdkd warns. CloudFormation refuses
the second stack in this situation, so rename one of the exports.

## An output the deploy could not resolve

When a deploy cannot resolve an output, it skips that output. It stores no
value for the output and adds the output's name to the record's
`skippedOutputs` list. One cause is a secret reference that names a JSON key
the secret does not contain.

The list exists for `cdkd diff`. Diff does not resolve secrets, so it cannot
tell that the output would fail again. Without the list, every diff of the
unchanged stack would preview an `ADD` for the output, and `cdkd diff --fail`
would keep failing.

With the list, diff shows no row for the output until one of two things
happens: the template inputs that the output reads change, or a resource the
output refers to is itself changing in that diff.

How the output comes back depends on where you fix it:

- **In the template.** The row returns in `cdkd diff`, and the next deploy
  publishes the output.
- **Outside the template**, for example by adding the missing key to the
  secret. Diff cannot see this fix. The next deploy resolves the output and
  removes its name from the list.

## Related

- [State Store](state-management.md): where state lives and what a
  record contains
- [Provisioning Layers](provisioning-layers.md): the SDK and Cloud Control
  routes
- [Use Another Stack's Outputs](cross-stack-references.md): how exports and
  imports work between stacks
