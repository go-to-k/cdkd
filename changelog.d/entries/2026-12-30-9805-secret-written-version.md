- **A reader resolved right after cdkd changes a secret's value gets the new value**
  (issue [#9805](https://github.com/go-to-k/cdkd/issues/9805)). Right after
  `UpdateSecret`, Secrets Manager can still serve the previous version as
  `AWSCURRENT`. A rollback that regenerated a secret (`GenerateSecretString`
  changed) then restored a reader of an unpinned `{{resolve:secretsmanager:...}}`
  that names the secret by ARN, such as a Lambda environment variable from
  `secretValueFromJson`, with the failed deploy's password, which the secret no
  longer served; a forward deploy could do the same to a reader updated after the
  secret. cdkd now keeps, for a minute, the version id each SDK-provider write
  returns, and resolves such a reference by that id, retrying for about 15 seconds
  while it is not yet readable and failing the reader rather than sending an older
  value. A reference by name, a write through Cloud Control, a rotation, and a
  secret named in a running custom resource's properties keep the previous
  behavior. New
  `src/provisioning/secret-written-versions.ts`; fixture
  `rollback-regenerated-secret`.
