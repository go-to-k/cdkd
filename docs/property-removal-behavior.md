---
title: Property removal behavior
description: "Look up what happens when you remove a top-level property from a CDK template and cdkd updates the resource through Cloud Control."
---

# Property removal behavior

Removing a setting from your CDK app can leave its old value in AWS. Look up
the **CloudFormation resource type and property** from the synthesized template
before you remove it. The results cover in-place updates through Cloud Control.

## Look up a property

Try `RestApi Description` or `AWS::Events::Archive`. Open a result for its
conditions, known CloudFormation differences and measurement evidence.

<div data-ox-island="cdkd-removals"></div>

[Download the full reference as JSON](https://raw.githubusercontent.com/go-to-k/cdkd/main/docs/_generated/property-removals.json).
Each measured entry includes its date and evidence. A `null` entry means unmeasured.

## How to read the results

| Result | Effect on an existing resource |
| --- | --- |
| Reset | AWS clears the setting or restores a default. |
| Keep | The update can succeed while AWS keeps the old value. |
| Refuse | cdkd blocks the removal under the listed conditions. The reason tells you whether CloudFormation can apply it. |
| Unmeasured | The property is in the audit, but there is no confirmed result. |

**Reset** describes the cdkd result. It does not guarantee that CloudFormation
accepts the same update. For example, Cloud Control can clear the tags on
an `AWS::IVSChat::Room` even when CloudFormation rejects an empty room update.

Check which settings remain in the **new** template. If a condition requires
unchanged membership, compare the old and new lists, ignoring order.

CloudFormation refuses to update an `AWS::Events::Archive` when you remove the last of
`Description`, `EventPattern` and `RetentionDays` and declare no
`KmsKeyIdentifier`. Keeping any one of the four allows the update and preserves
the omitted setting.

> [!IMPORTANT]
> After a **Keep** result, cdkd can save the new template without the key.
> Both `cdkd diff` and `cdkd drift` can then be clean while the old setting
> remains. Check the value in the AWS service if clearing it matters.

## Check the update path

```bash
cdkd state show MyStack    # Check ProvisionedBy on the existing resource
cdkd diff MyStack          # Look for a route change, refusal or replacement
```

Use the results for `cc-api`. A type with an SDK provider can also use
Cloud Control, for example when an SDK provider does not handle a property.
Check [Provisioning Layers](provisioning-layers.md) if the plan changes
the route.

An `sdk` update follows the service provider's own rules. For the archive
example, the SDK provider skips the empty update and keeps the settings.
The Cloud Control route refuses it. A Cloud Control measurement alone
cannot tell you what an SDK update will do.

## Limits of the reference

Each measurement compares a property removal with the same change through
CloudFormation. Start with the property set on a deployed resource.
A fresh create, a replacement, a rollback and an edit inside a nested object
can all behave differently.

A missing entry gives no verdict. For example, cdkd checks some required
properties before planning the update, and handles write-only properties
separately. The reference does not establish that a resource is available
in your region or that every combination of settings works.

See the [CloudFormation compatibility policy](cloudformation-compatibility.md)
for how cdkd handles differences and [Supported Resources](supported-resources.md)
for resource coverage.
