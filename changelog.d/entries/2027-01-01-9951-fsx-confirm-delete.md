- **FSx deletion now confirms absence by file system ID** (#9951).
  `DeleteFileSystem` could report a file system missing while FSx was still
  creating it. A destroy could then discard the failed-create record and leave
  a billable file system behind. The FSx provider now checks the ID with
  `DescribeFileSystems`, waits for any deletion in progress, and fails if
  the file system is still live or its status is unclear. Normal deletes
  use the existing poll. Tests cover failed-create cleanup, ordinary deletes,
  and a Lustre file system removed outside cdkd.
