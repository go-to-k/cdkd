- **A reader resolved right after cdkd changes a secret's value gets the new value**
  (issue [#9805](https://github.com/go-to-k/cdkd/issues/9805)). Right after
  `UpdateSecret`, Secrets Manager can still serve the previous version as
  `AWSCURRENT`. A rollback that regenerated a secret (`GenerateSecretString`
  changed) then restored a reader of an unpinned `{{resolve:secretsmanager:...}}`,
  such as a Lambda environment variable, with the failed deploy's password, which
  the secret no longer served; a forward deploy could do the same to a reader
  updated after the secret. cdkd now keeps the version id each of its writes
  returns (the secret provider and the target attachment) and resolves a later
  reference that reads the current version by that id, retrying for about 15
  seconds while it is not yet readable, and failing the reader rather than
  sending an older value. A write whose version cdkd cannot learn (the Cloud
  Control route, a rotation, a custom resource) keeps the previous behavior. New
  `src/provisioning/secret-written-versions.ts`; fixture
  `rollback-regenerated-secret`.
