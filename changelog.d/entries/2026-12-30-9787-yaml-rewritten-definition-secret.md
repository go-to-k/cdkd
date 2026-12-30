- **A secret that YAML rewrites in a state machine definition no longer stays readable in state**
  (issue [#9787](https://github.com/go-to-k/cdkd/issues/9787)). For a state
  machine managed through Cloud Control, with a YAML `DefinitionS3Location` file
  and a secret in `DefinitionSubstitutions`, AWS can change the value where the
  placeholder is not quoted (`correct-horse #battery` becomes `correct-horse`).
  cdkd searched the definition it read back for the original value, did not find
  it, and stored the changed one. A definition read back as text is
  now masked whole when a secret that YAML could change fills one of its
  placeholders. A definition an earlier version stored is masked the next time
  cdkd saves the record. If you have such a
  state machine, rotate the secret: earlier versions of the state object stay in
  the bucket. Changed: `src/deployment/secret-redaction/rendered-definition.ts`.
