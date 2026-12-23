# pcs-cluster-serial-create

AWS PCS makes one cluster at a time per account and Region. A second create is
refused, and the handler reports that as an internal failure, so an app with two
clusters failed on cdkd (issue #9005). cdkd now waits before it sends the second.

- `CdkdPcsClusterSerialCreateExample`: a VPC with one isolated subnet. With
  `CDKD_TEST_CLUSTERS=true`, also the clusters `First` and `Second`.
- `verify.sh` deploys the network, starts a third cluster with the AWS CLI, and
  deploys the two clusters while that one is still being created. Both must wait
  for it, `Second` must wait for `First`, and each create must be sent once.
- It destroys the stack and checks that no cluster is left.

Allow about 40 minutes: each cluster takes 5 to 8 minutes, and they are made one
after another. Do not run it beside anything else that creates an AWS PCS cluster
in the same account and Region.
