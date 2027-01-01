---
title: Templates cdkd refuses
description: "Why cdkd refuses a template before deploying it, and how to change the CDK app so it deploys."
---

# Templates cdkd refuses

Before it calls AWS, cdkd checks the synthesized template. It refuses a
template it could only deploy as something other than what the template
declares. For every entry on this page the fix is in the CDK app. Only the
unsupported-type refusal has a flag that overrides it.

[`cdkd validate`](cli-validate.md) (experimental) finds most of these before a deploy,
over every stack in one run. The Glue table and Kafka event source mapping
refusals appear only during the deploy.

On this page:

- [An unsupported resource type](#an-unsupported-resource-type)
- ["The following resources declare mutually exclusive properties"](#the-following-resources-declare-mutually-exclusive-properties)
- ["The following resources declare a nested property block without a member it requires"](#the-following-resources-declare-a-nested-property-block-without-a-member-it-requires)
- ["The following resources declare a property block that matches none, or more than one, of its alternatives"](#the-following-resources-declare-a-property-block-that-matches-none-or-more-than-one-of-its-alternatives)
- ["Properties validation failed": a list where an object is expected, or the reverse](#properties-validation-failed-a-list-where-an-object-is-expected-or-the-reverse)
- ["Properties validation failed": a scalar of the wrong type](#properties-validation-failed-a-scalar-of-the-wrong-type)
- ["The following custom resources pass a secure dynamic reference"](#the-following-custom-resources-pass-a-secure-dynamic-reference)
- ["OpenTableFormatInput.IcebergInput.IcebergTableInput cannot be deployed" on a Glue table](#opentableformatinput-iceberginput-icebergtableinput-cannot-be-deployed-on-a-glue-table)
- ["SelfManagedKafkaEventSourceConfig.ConsumptionMode cannot be changed"](#selfmanagedkafkaeventsourceconfig-consumptionmode-cannot-be-changed)

## An unsupported resource type

```
The following resource types are not supported by cdkd:
  - AWS::AppMesh::Mesh
      AWS reports this type as NON_PROVISIONABLE (Cloud Control API cannot
      manage it) and cdkd has no SDK provider for it.
      Request support: https://github.com/go-to-k/cdkd/issues/new?title=...

To attempt deployment anyway (Cloud Control will likely fail for
NON_PROVISIONABLE types), re-run with: --allow-unsupported-types AWS::AppMesh::Mesh
```

A type that slips past pre-flight fails at provisioning time instead:

```
No provider available for resource type: AWS::CustomService::Resource. This
resource type is not supported by Cloud Control API and no SDK provider is
registered.
```

cdkd provisions a resource through one of its own SDK providers, or through
the AWS Cloud Control API when it has no provider for the type. This error
means neither is available, for one of three reasons:

- AWS reports the type as `NON_PROVISIONABLE`, so Cloud Control cannot manage
  it.
- cdkd blocks the type on Cloud Control until it has a dedicated provider.
- The type is not an `AWS::` type at all.

What you can do:

- **Request the type.** The message carries a link that opens a pre-filled
  issue for exactly this type.
- **Deploy now, if the type is only blocked by cdkd.**

  ```bash
  cdkd deploy MyStack --allow-unsupported-types AWS::AppMesh::Mesh
  ```

  The flag routes the named type through Cloud Control. It takes type names,
  so each one is an explicit choice. For a `NON_PROVISIONABLE` type Cloud
  Control cannot manage it either, and the deploy still fails.
- **Check coverage.** [Supported Resources](supported-resources.md) lists
  cdkd's per-type coverage, and AWS lists
  [what Cloud Control supports](https://docs.aws.amazon.com/cloudcontrolapi/latest/userguide/supported-resources.html).

[cdkd deploy: safety & compatibility flags](cli-deploy-safety.md) documents
`--allow-unsupported-types`.

## "The following resources declare mutually exclusive properties"

```
The following resources declare mutually exclusive properties:
  - BadRoute (AWS::EC2::Route) declares DestinationCidrBlock and DestinationIpv6CidrBlock
      CloudFormation and the EC2 CreateRoute API accept exactly one destination per route.
      cdkd would send only DestinationCidrBlock; DestinationIpv6CidrBlock would be dropped.
      Deleting the dropped keys changes nothing cdkd sends — but if the LIVE resource was
      created from one of them, making DestinationCidrBlock the sole value is a create-only
      change that REPLACES it.
      Declare at most one of: DestinationCidrBlock / DestinationIpv6CidrBlock / DestinationPrefixListId
```

The template declares two or more properties of which AWS accepts only one.
CloudFormation rejects the same template, so no `--allow-*` flag overrides the
refusal. cdkd runs the check on every deploy before any AWS call, including a
deploy where the resource is unchanged.

`cdkd diff` reports no change for such a resource, but it warns that some of
the declared properties cannot be sent as declared.

Remove every key except the one the message says cdkd would send:

```typescript
new ec2.CfnRoute(this, 'Route', {
  routeTableId: rt.ref,
  gatewayId: igw.ref,
  destinationCidrBlock: '0.0.0.0/0',
  // delete this line; only one destination is allowed:
  // destinationIpv6CidrBlock: '::/0',
});
```

> [!WARNING]
> Check what the live resource was created from first. If it was created from
> one of the dropped keys, making a different key the sole value is a
> create-only change and replaces the resource.

If the resource needs a different property per environment, put each behind a
condition whose other arm is `AWS::NoValue`. cdkd does not refuse a key behind
an unresolved intrinsic, and exactly one of the two survives resolution:

```json
{
  "DestinationCidrBlock": {
    "Fn::If": ["IsV4", "0.0.0.0/0", { "Ref": "AWS::NoValue" }]
  },
  "DestinationIpv6CidrBlock": {
    "Fn::If": ["IsV4", { "Ref": "AWS::NoValue" }, "::/0"]
  }
}
```

## "The following resources declare a nested property block without a member it requires"

```
The following resources declare a nested property block without a member it requires:
  - Service (AWS::ECS::Service): DeploymentConfiguration.DeploymentCircuitBreaker is missing required member Rollback
```

The template contains a nested block that leaves out a member the resource
type's schema requires in that block. If cdkd sent the block as written, the
service might accept it and replace the live block with it, which resets the
member that was left out. The block in the message above would switch a live
rollback off.

Declare the missing members:

```typescript
new ecs.CfnService(this, 'Service', {
  // ...
  deploymentConfiguration: {
    deploymentCircuitBreaker: { enable: true, rollback: true },
  },
});
```

cdkd runs the check on every deploy before any AWS call. CloudFormation
refuses the same template, so no `--allow-*` flag overrides the refusal.

### What the nested-block check does not refuse

- An absent block is never refused, only a present and incomplete one.
- A block, element or member behind an unresolved intrinsic (`Fn::If`, `Ref`)
  is not refused.
- The check covers the resource types CloudFormation enforces these lists on.
- Array elements are named by index (`Policies[1]`).

## "The following resources declare a property block that matches none, or more than one, of its alternatives"

```
The following resources declare a property block that matches none, or more than one, of its alternatives:
  - Group (AWS::AutoScaling::AutoScalingGroup): LaunchTemplate declares none of the alternatives; declare one of: LaunchTemplateId / LaunchTemplateName
```

Some blocks take one of several alternatives, such as a launch template by
id or by name. The block in the message declares none of them, or declares
more than one where AWS accepts only one. CloudFormation refuses the same
template, so no `--allow-*` flag overrides the refusal. cdkd runs the check on
every deploy before any AWS call.

Declare exactly one alternative:

```typescript
new autoscaling.CfnAutoScalingGroup(this, 'Group', {
  // ...
  launchTemplate: {
    launchTemplateId: launchTemplate.ref,
    version: launchTemplate.attrLatestVersionNumber,
  },
});
```

An alternative behind an unresolved intrinsic (`Fn::If`, `Ref`) counts as
possibly declared, so the check does not refuse it. If it resolves to
`AWS::NoValue` and leaves an Auto Scaling group's `LaunchTemplate` with no id
or name, the provider refuses the update before changing anything.

## "Properties validation failed": a list where an object is expected, or the reverse

```
Properties validation failed: the following resources declare a property whose kind contradicts the resource type's schema:
  - Queue (AWS::SQS::Queue): #/Tags: expected type: JSONArray, found: JSONObject
```

A template property is an object where the schema requires a list, or a list
where it requires an object. The usual source is an `addPropertyOverride` that
wrote the wrong kind. Give the property the kind the schema declares:

```typescript
(queue.node.defaultChild as sqs.CfnQueue).addPropertyOverride('Tags', [
  { Key: 'team', Value: 'platform' }, // a list, not { Key, Value }
]);
```

cdkd runs the check on every deploy before any AWS call. CloudFormation
refuses the same template with the same words, so no `--allow-*` flag
overrides the refusal.

### What the kind check does not refuse

- Only a list against an object is refused. A scalar of the wrong type is
  converted or refused as described in the next section.
- A property is checked only where the schema admits exactly one of the two
  kinds.
- A value that is an unresolved intrinsic (`Ref`, `Fn::If`, `Fn::Split`) is
  not refused.
- Array elements are named by index (`Tags[1]`).

## "Properties validation failed": a scalar of the wrong type

```
Properties validation failed: the following resources declare a scalar cdkd cannot send in its resource type's schema type:
  - Alarm (AWS::CloudWatch::Alarm): #/EvaluationPeriods: expected type: Integer, found: String (CloudFormation refuses it too)
```

CloudFormation converts a template scalar to the type its schema declares, and
cdkd does the same before it calls AWS: a number or a boolean becomes a string
where the schema wants a string, a string of digits becomes an integer, a
decimal string becomes a number, and `true` / `false` in any case become a
boolean. CDK's typed L1 classes always emit the declared type, so this matters
for templates brought in with `CfnInclude`, a hand-written `--app cdk.out`, or
a `Ref` to a `Number` parameter.

A value CloudFormation refuses to convert is refused before any AWS call:
`"abc"`, `"2.5"` or `"2.0"` for an integer, `"yes"` or `"0"` for a boolean,
text with surrounding spaces for any number. Give the property a value of its
schema type. A literal in the template is refused before the deploy starts; a
value an intrinsic resolves to is refused before that resource is created or
updated, with `found` naming the type, never the value.

The same holds for the values of a map, such as a Lambda function's environment
variables or a Glue job's `DefaultArguments`, except that cdkd never refuses
one: a value it cannot convert is sent as written, and AWS decides.

In a property whose value comes from a secret (a
`{{resolve:secretsmanager:...}}` reference or a `NoEcho` parameter), even in
part, cdkd converts a number or a boolean to a string where the schema wants
one, and sends a `NoEcho` `Number` as the text it was given. It converts nothing
to a number there, so a secret never takes a form cdkd's state redaction cannot
find. Spell a number or integer member of such a property in its schema type.

One more refusal is cdkd's own: CloudFormation sends a number for a string
member spelled as the template wrote it (`2.0` as `"2.0"`, `1e21` as
`"1.0E21"`). cdkd reads the number after JSON parsing, so it sends any
whole number as its digits (`2.0` as `"2"`, `1.5e7` as `"15000000"`) and
refuses a fraction below 0.001 or from 10,000,000 up, and an integer beyond
2^53, asking you to write the value as a quoted string. Quote a value whose
exact text matters. On an integer or number member, digits beyond 2^53 are
refused even when quoted: CloudFormation accepts them, but cdkd cannot send
them exactly. A number text that overflows (`"1e400"`) is refused too, since
what CloudFormation does with it is not measured. Each line says which of
these it is; only "(CloudFormation refuses it too)" is a value CloudFormation
also refuses.

A `Ref` to a `Number` parameter on a string member is sent as the parameter's
text, as CloudFormation sends it: `007` stays `"007"`, `2.0` stays `"2.0"`,
also through an `Fn::If`, when passed to a nested stack's parameters or to a
custom resource, and as an `Fn::FindInMap` key (a custom resource and a mapping
key get a `NoEcho` one as its number). If a mapping key is reported as not
found, spell it as the parameter is given (`007`, not `7`). This holds for a
value you supply and for a `Default` written as a string; a numeric
`"Default": 2.0` is already the number `2` once the template is parsed, so it is
sent as `"2"`.

An output, and an export name, that reads a `Number` parameter publishes the
given text too. cdkd up to 0.389.2 published the number (`15.1` for `15.10`), so
the next deploy changes such an output. It also dropped an export whose name was
only a `Ref` to a `Number` parameter; a nested stack publishes that one when it
next runs for another change. Where another stack imports a changed output, that
deploy is refused with `EXPORT_IN_USE`: give the parameter as the published
number to keep the value, or deploy the importing stacks together with this one
to take the text. As with any changed import, a resource of an importing stack
is then replaced if it holds the value in a property AWS cannot update.

## "The following custom resources pass a secure dynamic reference"

```
The following custom resources pass a secure dynamic reference ({{resolve:secretsmanager:...}} / {{resolve:ssm-secure:...}}) in their properties:
  - DbInit: Password
```

A custom resource (`Custom::*` or `AWS::CloudFormation::CustomResource`) has a
property holding a `{{resolve:secretsmanager:...}}` or
`{{resolve:ssm-secure:...}}` reference, directly or inside an intrinsic.
CloudFormation does not support secure dynamic references in custom resources.
cdkd refuses before resolving anything, so the secret never reaches the
handler's event.

- Pass the secret's name or ARN instead, and have the handler read the value
  (grant its role `secretsmanager:GetSecretValue` or `ssm:GetParameter`).
- For a value that is not secret, use a plain `{{resolve:ssm:...}}` parameter.

The check runs on every deploy, including one where the resource is
unchanged, and no `--allow-*` flag overrides it. `cdkd destroy` does not run
the check, so a stack that already carries such a resource can still be torn
down.

A plain `{{resolve:ssm:...}}` reference that names a SecureString parameter
passes this check. cdkd refuses it later, when the handler would be invoked:
see
["Custom resource X: Y resolved to the value of a secret"](troubleshooting-deploy.md#custom-resource-x-y-resolved-to-the-value-of-a-secret).

## "OpenTableFormatInput.IcebergInput.IcebergTableInput cannot be deployed" on a Glue table

```text
AWS::Glue::Table IcebergTable: OpenTableFormatInput.IcebergInput.IcebergTableInput
cannot be deployed by AWS in any shape, so cdkd refuses it before calling Glue.
```

AWS accepts no shape of this property: `glue:CreateTable` rejects it, and
CloudFormation rolls the same template back. cdkd refuses a create that
declares it, before calling Glue.

Move the table metadata into `TableInput` and leave `IcebergInput` carrying
only the create-time directive:

```yaml
TableInput:
  Name: events_iceberg
  TableType: EXTERNAL_TABLE          # required for Iceberg
  StorageDescriptor:
    Location: s3://your-bucket/iceberg/events/
    Columns:
      - Name: event_id
        Type: string
OpenTableFormatInput:
  IcebergInput:
    MetadataOperation: CREATE        # Version: '2' is also accepted
```

Glue writes the Iceberg metadata itself. The created table comes back with
`Parameters.table_type = ICEBERG` and a populated `Parameters.metadata_location`.

### When cdkd warns about `IcebergTableInput` and does not refuse

- **An update.** Adding `IcebergTableInput` to a table that is already
  deployed produces a warning and a successful deploy. cdkd sends nothing for
  the property, so it is ignored.
- **A `cdkd rollback`.** A rollback re-applies what cdkd recorded in state and
  does not read your template, so you could not fix a refusal there.

See "Glue table Iceberg support" in
[Supported Resources](supported-resources.md) for the background.

## "SelfManagedKafkaEventSourceConfig.ConsumptionMode cannot be changed"

Lambda fixes a self-managed Kafka mapping's `ConsumptionMode` at creation, and an
omitted value means `Stream`. A change of the mode alone is refused, with one of
two messages:

- `... cannot be changed this way on an existing resource`: the state record
  names the old mode, so the deploy stops at its plan, before any change.
- `... cannot be changed on an existing event source mapping`: the record names
  no mode, so the deploy reads the live mapping when it reaches it.

`cdkd deploy --replace` deletes the mapping and creates it again. With
`UpdateReplacePolicy: Retain` the old mapping stays and Lambda can refuse the new
one, so also remove that policy.

Removing `ConsumptionMode` from a `SelfManagedKafkaEventSourceConfig` block that
stays in the template is not a change: the mapping keeps its current mode, as
CloudFormation keeps it, and cdkd prints a warning naming the kept mode. When
the state record names no mode, a declared one is compared with the mode the
live mapping reads back, so declaring the kept mode again deploys and declaring
the other one is refused.

A real move between the modes also changes `StartingPosition`, because `Queue`
does not take one. That makes the deploy replace the mapping, creating the new
one first, and Lambda refuses a second mapping for the same function, topic and
brokers: the deploy fails with `the create-first attempt collided` and deletes
nothing. `--replace` refuses that case too. To move, remove the mapping from the
template, deploy, then add it back with the new mode.

## Related

- [Troubleshooting](troubleshooting.md): the common problems and the list of
  every troubleshooting page
