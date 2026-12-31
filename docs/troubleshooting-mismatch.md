---
title: A deploy succeeds but AWS does not match the template
description: "Find why a property you set never reached AWS, or why removing one changed nothing, after a cdkd deploy that reported success."
---

# A deploy succeeds but AWS does not match the template

The deploy reported success, but the live resource is not what the template declares. Each entry here explains one way that happens and how to get the property applied.

On this page:

- [A property you set in the template never reaches AWS](#a-property-you-set-in-the-template-never-reaches-aws)
- [`cdkd diff` shows `[returning to SDK provider]`](#cdkd-diff-shows-returning-to-sdk-provider)
- [the deploy warns that a removed property still shows its previous value](#the-deploy-warns-that-a-removed-property-still-shows-its-previous-value)
- [the deploy warns that an update goes out without a declared property](#the-deploy-warns-that-an-update-goes-out-without-a-declared-property)
- [a Redshift cluster copies snapshots without the declared grant](#a-redshift-cluster-copies-snapshots-without-the-declared-grant)
- [deleting a Cognito `Policies` sub-key changes nothing on the pool](#deleting-a-cognito-policies-sub-key-changes-nothing-on-the-pool)
- [deleting a Cognito `AccountRecoverySetting`, `SmsConfiguration`, `UserPoolTier`, `DeletionProtection` or `IssuerConfiguration` changes nothing on the pool](#deleting-a-cognito-accountrecoverysetting-smsconfiguration-userpooltier-deletionprotection-or-issuerconfiguration-changes-nothing-on-the-pool)

## A property you set in the template never reaches AWS

The deploy succeeds and `cdkd diff` reports the change, but the field is
absent from the live resource.

cdkd provisions most resources through its own SDK providers, and a provider
sends only the properties it knows. To avoid dropping the others, cdkd looks
at the template first. If a resource carries a top-level property its
provider does not send, cdkd provisions that resource through the Cloud
Control API, which forwards every property. The deploy says so:

```
MyLogGroup (AWS::Logs::LogGroup): routing via Cloud Control API (cdkd's SDK Provider does not yet wire ResourcePolicyDocument — CC API will forward the full property map. Override via --prefer-sdk-route AWS::Logs::LogGroup:ResourcePolicyDocument.)
```

A missing field therefore means the resource stayed on the SDK provider.
Check which of the two handled it:

```bash
cdkd state show MyStack    # ProvisionedBy: sdk | cc-api
```

`cc-api` means Cloud Control forwarded every property, so cdkd did not drop
the field. `sdk` means one of three things.

### You passed `--prefer-sdk-route`

`--prefer-sdk-route <Type>:<Prop>` keeps the resource on the SDK provider and
accepts that the property is dropped. Stop passing the flag. The next deploy
sends the resource through Cloud Control and applies the property.

### cdkd's bundled schema does not know the property

This applies when the resource already carries the property with the same
value. cdkd warns about it on the deploy. Change the value so that the next
deploy sends the resource through Cloud Control, or pass
`--recreate-via-cc-api <LogicalId>`.

### The property is nested

cdkd checks top-level properties only. A missing nested key is a different
problem, and this entry does not explain it.

### Edge cases

- A read-only property never sends a resource to Cloud Control, and neither
  does a property on a type Cloud Control cannot manage.
- You do not need `--recreate-via-cc-api` because a deployed resource gained
  a property its provider does not send. The next deploy sends the resource
  through Cloud Control and normally applies the property in place.

### `CREATE_ONLY_DROP_NEEDS_REPLACEMENT`

When you stop passing `--prefer-sdk-route`, cdkd refuses the deploy with this
code if the property is create-only. It also refuses after an upgrade to a
release whose SDK provider writes the property, flag or not; removing the
property from the template then keeps the resource as it is. A create-only property can be set only
when the resource is created, so applying it to a live resource needs a
replacement. The refusal names the remedies:

| Remedy | Effect |
| --- | --- |
| `--recreate-via-cc-api <LogicalId>` or `--replace` | Replaces the resource with the property applied; inside a nested stack only `--replace` reaches it |
| `--force-stateful-recreation` | Also required when the type is stateful |
| `--prefer-sdk-route` with the list the refusal prints | Keeps the property left unwritten; the list can name more than your original flag did |

[cdkd deploy: safety & compatibility flags](cli-deploy-safety.md) says what each
remedy costs, and [Provisioning Layers](provisioning-layers.md) how to choose a
flag.

## `cdkd diff` shows `[returning to SDK provider]`

```
  [~] MyTopic (AWS::SNS::Topic) [returning to SDK provider]
```

The resource was deployed through the Cloud Control API, and cdkd's SDK
provider now covers every property it uses. The next deploy that changes the
resource moves it back to the SDK provider, which is faster. The move is an
update in place. The resource keeps its physical id, so references to it
still work. The deploy names the move:

```
MyTopic (AWS::SNS::Topic): returning to the SDK provider — cdkd now covers every property this resource uses. The physical id is preserved; pass --pin-cc-api MyTopic to decline this for a deploy.
```

Usually there is nothing to do. To keep the resource on Cloud Control for one
deploy, for example while investigating something else:

```bash
cdkd deploy MyStack --pin-cc-api MyTopic
```

The flag applies to that deploy only.

One exception: a resource of a type Cloud Control cannot manage correctly
moves back whatever you pass. cdkd logs a different line for it and ignores
`--pin-cc-api`. See [Provisioning Layers](provisioning-layers.md).

## the deploy warns that a removed property still shows its previous value

You remove a property from a resource cdkd updates through Cloud Control. The
deploy succeeds and warns, naming the property or the tag keys:

```text
MyUser (AWS::Connect::User): the template no longer declares PhoneConfig, and
the update reported success, but the read right after it still shows the
previous value.
```

Either the previous value is also the default of that property, and nothing is
left to do, or AWS reported success without applying the removal. Check the
resource. To change what AWS holds, declare the property with the value you
want and deploy.

The warning covers top-level properties and tags. It is not printed with
`--no-wait`, when drift capture is off, by a rollback or `cdkd drift --revert`,
for a removed member inside a property you still declare, or for a type whose
read omits the property, such as the tags of an
`AWS::GlobalAccelerator::CrossAccountAttachment`.

## a rollback leaves a tag the failed deploy asked for

`cdkd rollback --revert-failed` finishes and warns:

```text
MyAttachment: the failed update asked for a tag with the key owner, but cdkd has
no record that it added one, so the tag can be another owner's.
```

The key held a tag before that deploy, AWS refused the deploy's tag call, or the
deploy was force-quit before it saved what it added. A key that holds a secret is
masked in the record, so cdkd cannot match it either. cdkd cannot tell these
apart, so it does not remove the tag. If AWS still shows the tag and nothing
else needs it, remove it yourself.

This applies when cdkd changes the tags through the service's own API. When
Cloud Control applies the rollback, it sets the tags to those of the restored
record, and a tag of another owner can go without a warning.

The stage that an `AWS::ApiGateway::Deployment` with `StageName` makes follows
the same rule for its variables, method settings and tags. The warning reads
`a failed update asked for Variables <key> on the stage <name>, but cdkd has no
record that it added it`. This also applies to the next deploy after a failed
one, not only to a rollback.

The modules of an `AWS::RTBFabric::Link` follow it too. A rollback puts the
restored modules back and keeps every module that cdkd has no record of adding,
and the removal of the whole `ModuleConfigurationList` keeps those as well. The
warning reads `the link keeps <module> in its ModuleConfigurationList: cdkd has
no record that it added it`. A deploy that changes the declared list replaces the
whole list, as CloudFormation does, and names what that takes out.

## the deploy warns that an update goes out without a declared property

```
MyResource: this update goes out without the declared SomeProperty, which Cloud Control does not report for this resource, so AWS may drop or ignore it. Afterwards, check SomeProperty on the resource in AWS (go-to-k/cdkd#9007).
```

Cloud Control applies an update to what it reads from AWS. When that read
leaves out a property the template declares, the update carries the property
only if you change it. Most services keep the value, but some act as if it
was never declared. cdkd sends such a property again only where that was
measured to be safe, because some services treat a repeated value as a change.

Check the property on the live resource. If AWS lost it, change its value in
the template, or replace the resource with `--replace-resource`.

## a Redshift cluster copies snapshots without the declared grant

```
MyCluster: SnapshotCopyGrantName is declared but not in effect: ...
```

An encrypted `AWS::Redshift::Cluster` copies its snapshots to
`DestinationRegion` under the key of `SnapshotCopyGrantName`. An older cdkd
version turned the copy on without the grant, or the copy was started outside
cdkd with another one. Redshift cannot change the grant
while the copy is on, so turn the copy off and on again:

1. Remove `DestinationRegion` from the template, keep the other
   `SnapshotCopy*` properties, and deploy. The copy stops.
2. Add `DestinationRegion` back and deploy. The copy starts with the grant and
   the retention period.

The copies Redshift made before this keep the key they were made with.

## deleting a Cognito `Policies` sub-key changes nothing on the pool

You remove `Policies.SignInPolicy` from an `AWS::Cognito::UserPool`, typically
to revoke a passwordless first-auth factor such as `EMAIL_OTP`. The deploy
succeeds, but the pool still allows it, and `cdkd drift` and `cdkd diff` report
nothing. The same happens for `Policies.PasswordPolicy` and for deleting the
whole `Policies` block.

The only signal is a warning on the deploy that carries the removal. It
begins:

```text
UserPool us-east-1_xxxxxxxxx: the desired configuration no longer declares
Policies.SignInPolicy, and no UpdateUserPool input can express that removal
```

The Cognito `UpdateUserPool` API reads a missing `Policies` sub-key as "keep
the live value", and no input to it expresses a removal. CloudFormation
behaves the same on the same edit.

`cdkd drift` is silent because of what it compares against. After a deploy,
cdkd records the pool's live configuration, and drift compares later reads
with that record. The live pool still holds the sub-key, so the two agree.

Declare the sub-key with the configuration you want instead of deleting it:

```yaml
Policies:
  SignInPolicy:
    AllowedFirstAuthFactors:
      - PASSWORD          # revokes EMAIL_OTP by stating the intended set
```

The AWS defaults are `AllowedFirstAuthFactors: [PASSWORD]` for `SignInPolicy`.
For `PasswordPolicy` they are `MinimumLength: 8`, every character-class
requirement enabled, and `TemporaryPasswordValidityDays: 7`.

### A related refusal when the same edit turns MFA on

Suppose the same edit sets `MfaConfiguration: ON` while the list the pool
kept still allows `EMAIL_OTP` or `SMS_OTP`. cdkd then refuses the deploy
before it sends any change, with a message that names the pool's live
`AllowedFirstAuthFactors`. `WEB_AUTHN` is refused the same way unless
`WebAuthnFactorConfiguration` is `MULTI_FACTOR_WITH_USER_VERIFICATION`. The
fix is the same explicit declaration.

## deleting a Cognito `AccountRecoverySetting`, `SmsConfiguration`, `UserPoolTier`, `DeletionProtection` or `IssuerConfiguration` changes nothing on the pool

You remove one of these from an `AWS::Cognito::UserPool`. The deploy
succeeds, but the pool keeps its value. The deploy warns, naming the
property:

```text
Cognito User Pool MyUserPool (us-east-1_xxxxxxxxx): the template no longer declares
AccountRecoverySetting, and UpdateUserPool keeps a member it omits
```

`UpdateUserPool` keeps a member that the call leaves out, and CloudFormation
keeps all five on the same edit, so cdkd sends no reset. To change the live
value, declare the property with the value you want. For `DeletionProtection`
that is `INACTIVE`, for `UserPoolTier` it is `ESSENTIALS`, the default, and for
`IssuerConfiguration` it is `Type: ORIGINAL`.

Removing `MfaConfiguration` together with every MFA factor property is
different. CloudFormation turns MFA off, and cdkd does the same and warns. A
removed `UserPoolTags` key is untagged, and a removed `KeyConfiguration` puts
the pool back on the AWS owned key, on CloudFormation too.

## Related

- [Troubleshooting](troubleshooting.md): the common problems and the list of
  every troubleshooting page
