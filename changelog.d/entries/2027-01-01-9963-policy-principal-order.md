- **A policy with several principals no longer waits and warns** (issue
  [#9963](https://github.com/go-to-k/cdkd/issues/9963)). AWS
  returns the principals of a statement in its own order. cdkd compared the list
  in order when it read a policy back after writing it, so each write of a role
  trusted by several services, or of a bucket, queue, topic, key or repository
  policy with several principals, read again for about 5 seconds and then warned
  that the drift baseline may be wrong. The lists in `Principal` and
  `NotPrincipal` are now compared without their order. Actions, resources and
  condition values, which AWS returns as sent, are still compared in order.
  Changed: `src/provisioning/policy-document-content.ts`.
  Tests: `tests/unit/provisioning/policy-principal-order-9963.test.ts`;
  integ `drift-revert-exclusive-modes`.
