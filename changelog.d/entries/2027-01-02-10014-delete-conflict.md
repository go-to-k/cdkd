- **A delete refused because AWS is still changing the resource no longer fails**
  (issue [#10014](https://github.com/go-to-k/cdkd/issues/10014)) — EKS refuses
  to delete a cluster while an update of it is in progress, and other services
  handled through Cloud Control do the same. cdkd took that as final, or gave up
  after about half a minute, so `cdkd destroy` failed and left the cluster with
  its network. cdkd now sends the delete again for up to about two minutes, with
  the waits CloudFormation uses, on a destroy, a rollback and a deploy that
  removes or replaces the resource.
