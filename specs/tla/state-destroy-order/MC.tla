---- MODULE MC ----
EXTENDS CdkdStateDestroyOrder
CONSTANTS a, b, c
\* c imports from b, b imports from a
Imports_chain == [s \in {a, b, c} |-> CASE s = b -> {a} [] s = c -> {b} [] OTHER -> {}]
\* c, not named, imports from a
Imports_unnamed == [s \in {a, b, c} |-> IF s = c THEN {a} ELSE {}]
====
