- **An `AWS::RTBFabric::Link` can now be updated in place** (issue [#9816](https://github.com/go-to-k/cdkd/issues/9816)):
  every update of a link that masks no errors failed, a tag included, because Cloud Control refuses the empty `LinkAttributes.ResponderErrorMasking` it
  reads itself. CloudFormation applies them. The tags of an `InboundExternalLink` and an `OutboundExternalLink` had the same fault. cdkd now sends the
  change through RTB Fabric: `UpdateLink` for `LinkLogSettings`, `UpdateLinkModuleFlow` for `ModuleConfigurationList`, one at a time and each
  confirmed (about 70 seconds), then the tags. Every update of a link that declares modules goes that way. As with CloudFormation, `ModuleConfigurationList`
  replaces the link's whole list; cdkd names a module set outside the stack that this takes out. Removing the whole property takes the stack's modules out,
  where CloudFormation's handler fails. A rollback puts the restored modules back, takes out those that
  cdkd recorded the failed deploy added, and keeps and names any other; the next deploy without the list does the same.
  `cdkd drift --revert` puts the declared modules back and leaves that removal to the next deploy. A change of
  `HttpResponderAllowed` or `LinkAttributes`, which RTB Fabric has no call for, still fails, now with what can be changed, and no longer leaves the link
  unsettled in state. The deploy role needs `rtbfabric:GetLink`, `rtbfabric:UpdateLink`, `rtbfabric:UpdateLinkModuleFlow`, `rtbfabric:TagResource`
  and `rtbfabric:UntagResource`. Files: `src/provisioning/cloud-control/service-api-update.ts`, `service-api-update-types.ts`, `late-apply-settle.ts`.
  Tests: `tests/unit/provisioning/rtbfabric-link-update-9816.test.ts`; integ `rtbfabric-link-update`.
