- **A multi-location canary and its execution role now deploy in one go**
  (issue [#9837](https://github.com/go-to-k/cdkd/issues/9837)). Lambda refuses a
  role for some seconds after it is made. For a canary with `Replicas`, cdkd
  stopped there, because the reported name can belong to another canary, and
  left a canary in ERROR state that its state did not record. cdkd now reads
  that canary. When it was made after this create started and its state reason
  is the failure this create got, with the same AWS request id, cdkd deletes it
  with its replicas and Lambda functions, waits until the name is free in every
  Region, and creates it again. When cdkd sent the delete but did not see the
  name become free, it does not retry, and the error names the canary's ID and
  what may be left. In every other case, a denied read or another canary of the
  name in a replica Region included, cdkd neither deletes nor retries, and says
  why. The calls run only after a failed create; the permissions they need are in
  [Deploy safety internals](https://github.com/go-to-k/cdkd/blob/main/docs/cli-deploy-safety-internals.md).
  Changed: `src/provisioning/cloud-control/canary-remnant.ts`,
  `src/provisioning/cloud-control/create.ts`,
  `src/provisioning/cloud-control/wait.ts`.
