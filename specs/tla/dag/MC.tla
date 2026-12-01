---- MODULE MC ----
EXTENDS CdkdDag
CONSTANTS a, b, c
\* chain a -> b (b depends on a), c independent
Deps_chain == [n \in {a, b, c} |-> IF n = b THEN {a} ELSE {}]
\* 4 nodes (needs Nodes override): d depends on a and c
CONSTANTS d
Deps_diamond == [n \in {a, b, c, d} |-> CASE n = b -> {a} [] n = d -> {a, c} [] OTHER -> {}]
====
