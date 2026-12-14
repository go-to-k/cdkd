---
title: CloudFormation compatibility policy
description: "Which AWS resource settings cdkd aims to match, where it can differ from CloudFormation, and how to check a change before deploying."
---

# CloudFormation compatibility policy

If you deploy the same CDK app with cdkd in one environment and CloudFormation
in another, compare the **resulting AWS settings**. cdkd aims to leave a
resource in the same state as CloudFormation for the same starting state and
template change. The two tools can still accept different updates.

## What should match

cdkd takes the fastest supported path that preserves the intended settings.
It avoids extra AWS calls on ordinary deploys. Neither speed nor compatibility
justifies silent data loss or exposing secrets. The last column shows what
you can check today.

| Decision | Design goal | What to check |
| --- | --- | --- |
| Resource state | Match the effect of the synthesized template on AWS. | [Supported Features](supported-features.md) lists differences such as opt-in policy handling. |
| Defaults | Honor explicit values and use service defaults where appropriate. | A default at creation may differ from what AWS keeps on update. |
| Property removal | Match whether CloudFormation clears or keeps a setting. | Check [Property removal behavior](property-removal-behavior.md) for the property and its conditions. |
| Visibility | Make retained settings visible when a change might surprise you. | Some retained values produce no warning and disappear from later comparisons. |
| Error timing | Detect known invalid changes before starting work. | [`cdkd diff`](cli-diff.md) can block a change that AWS would reject during an update. |
| Error messages | Identify the cause and a way forward. | Follow the suggested action for the affected resource. |
| Data protection | Protect data even when CloudFormation would proceed. | Review the [safety checks](cli-deploy-safety.md) before accepting a replacement. |
| Performance | Avoid unnecessary AWS requests on ordinary deploys. | A preview compares the template with saved state. It does not verify every live setting. |
| Intentional differences | Document the reason, the affected path and what you can do. | Check the resource's [provisioning layer](provisioning-layers.md) before relying on an exception. |

## When the same edit has different results

### A successful update can keep an old setting

Suppose you set `Description` on an `AWS::ApiGateway::RestApi` and later
remove it. CloudFormation and the Cloud Control route both keep the old
description. On that same resource, removing `BinaryMediaTypes` clears the
setting. Two environments created from the same final template can differ
if one went through an earlier update.

If a specific value matters, declare it explicitly where the service allows
it. Check the live resource after the change. A clean diff can coexist with
a retained value.

### cdkd can stop an update that CloudFormation accepts

CloudFormation can clear the tags on an `AWS::CodeBuild::Fleet`. The Cloud
Control handler leaves them in place when given an empty list or no list.
cdkd refuses that change to avoid reporting success while AWS keeps the tags.
Keep at least one tag or review the impact of replacing the fleet.

### A cdkd success can still fail through CloudFormation

Removing the last mutable setting from an EventBridge archive can leave the
SDK provider with no update to send. It skips the request and AWS keeps the
setting. CloudFormation rejects that change, as does cdkd on the Cloud
Control route. The [property reference](property-removal-behavior.md)
lists the exact combination.

If CloudFormation rejects a removal, a provider may still restore a documented
AWS default when the service can apply it in place without stopping the
resource or losing data. That exception applies only to omitted settings.

## Using both tools

Use the same CDK app in separate environments. Each tool tracks its own
stacks. To change which tool manages an existing stack, use
[`cdkd import`](import.md) or [`cdkd export`](export.md).

Before relying on a change in a CloudFormation environment, check the
synthesized properties and the current resource settings there. For a
conditional update, try the same transition through CloudFormation in a
disposable stack. A successful cdkd deploy alone cannot validate a different
update path.
