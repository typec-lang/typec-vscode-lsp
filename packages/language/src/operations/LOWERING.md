# The lowering step

The lowering step is the first of the two parts of the analysis of permissions and sharing
(`documentation/spec/analysis-rules.md` of the compiler, sections 1 to 4). It reads a linked and
typed document and writes, for every body of the program, one flat list of operations: `NEW`,
`COPY`, `READ`, `WRITE`, `STORE`, `CALL`, `MAKEFN`, `RUN`, `SPAWN`, `AWAIT`, … with their
control structure (`branch`, `loop`, `do`). It knows no rule about permissions or sharing. The
analysis, the second part, reads only these lists.

The analysis over operations, the second part, is in `analysis/` (*The analysis* below).

The compiler has the same step (`project/src/compiler/tc_ops*.c`, described in
`documentation/docs/guide/lowering.md` of the compiler). Both write the same operations, the same
body table, the same contracts and type table, and the same text, so one set of tests checks
both.

## Files

| File | Port of | Holds |
|---|---|---|
| `form.ts` | `tc_ops.h` | operation kinds, parts, targets, marks, slots, bodies, contracts, globals, type entries |
| `lower.ts` | `tc_ops.c` | the `Lowerer`: values, names, lists, slots and captures, joins, blocks, the body table and its registration, the driver |
| `expressions.ts` | `tc_ops_expr.c` | table 3.1: names, members, indexes, chains, operators, steps, assignments, literals, `if`, `do`, lambdas, `with`, `when`, `yield` |
| `calls.ts` | `tc_ops_call.c` | calls, `new`, `spawn`, the built-in methods (table 3.5), defaults, runs and resumes |
| `statements.ts` | `tc_ops_stmt.c` | tables 3.2 and 3.4: statements, `match`, `select`, `let`, loops, `foreach`, patterns, nested functions |
| `types.ts` | `tc_ops_types.c` | the type table, function fit, interface fit, globals that hold a function |
| `print.ts` | `tc_ops_print.c` | the text form |
| `verify.ts` | `tc_ops_verify.c` | the lowering's own check |
| `sem.ts` | (the checker's types) | what the lowering asks of a type: holds an object, without `?` and `const`, read-only, its shape, its text |
| `facts.ts` | (the checker's stamps) | what the checker stamps on a node: the declaration a name names, the method a call or an operator calls, an exhaustive `match`, a constant condition |
| `instances.ts` | (`tc_chk_instance.c`) | the checked copies of generic code the program uses |
| `order.ts` | (`tc_chk_globals.c`) | the order of initialization of globals and static attributes |
| `index.ts` | | `canLower`, `lowerAndAnalyse`, `lowerDocument`, `operationsText` |

## How it maps to the compiler

The compiler's lowering reads checker stamps on its syntax tree (`rvar`, `rfn`, `rmethod`,
`rstore`, `exhaustive`, `const_truth`, …). The language server has no stamps; `facts.ts` and
`sem.ts` answer the same questions from the linked references, the type provider and the type
utilities. Where the trees differ, the lowering reads the server's tree in the compiler's order:

- an `else if` chain is lowered as nested branches, and a `match` default as a last arm;
- `a[i] = v` and `a[-i] = v` (`IndexSet`, `ReverseIndexSet`) are assignments to an index;
- the arms of a `select` expression are taken in source order; the endpoint of a send arm is
  any expression before `>>` (`f(a) >> v`), lowered as the compiler does, before the value;
- the arguments of a rest declaration are grouped into one array per component;
- a bare constructor value `V.C` is `NEW variant`;
- positions are 1-based and are the compiler's (`posOf`): an expression is placed at the token
  the compiler's parser places it at, the `.` or `?.` of a member, the callee of a call and the
  indexed value of an index, the left side of a binary operator and of an assignment, the
  operator of `x++` and of `x!`, the type after `is` and `as`, any other node at its first token
  inside the parentheses around it; a `when` body is placed at its binder, a `with` builder at
  its `{` or `=>`;
- a class, `impl` or prototype method declared without a body has an empty body (the grammar
  accepts it; one whose result is not void does not return on every path);
- `this` in a method of a generic class has the class with its type parameters as its type
  (`Bag<T>`, and `Bag<const Point>` in a checked copy), and an empty array literal is `never[]`,
  as the compiler's checker types them.

**Checked copies.** The compiler's checker keeps one checked copy of a generic body for each set
of concrete type arguments. The server types a generic body once. A copy here is the generic
body lowered with its type parameters bound (`Body.bindings`): every type read in it has the
type arguments put in, and a method or operator of an operand typed by a type parameter is found
on its type argument. `instances.ts` makes the copies in the checker's order: each body of the
program in turn, then each copy; a copy comes from a call of a generic function by name, a
`new` of a generic class (every method without type parameters of its own), a call by name
(`recv.m(…)`) of a method with type parameters of its own, written or inferred, and a method of
a prototype of a generic struct. An operator call of a method with type parameters of its own
(`a + b`, `a[i]`, `a[-i] = v`, `a(x)`) calls the generic body, as the compiler lowers it.

**Copies whose own check fails.** The compiler's checker checks each copy on its own and drops a
copy whose check fails (`INSTANCE_FAILED`): the copy is not lowered, and a call of it calls the
generic body. Its errors are not reported, except the rules the compiler reports at the call that
makes the copy (an overload, a cast, `foreach`, a `void` value, …), which the server's validators
report there. Beside those rules, a copy can fail only on the rules of `const`, since its type
arguments may be const types: a write through a const value, a const value kept where writes are
allowed, a const value for a `mut` parameter. The analysis finds these in the copy's own walk
(`copyFails` in `analysis/report.ts`; the forms with no callee between, which the checker sees
from the types) and keeps the copies in `Analysis.failed`. `lowerAndAnalyse` then lowers and
judges the program again without them (`Lowerer.isFailedCopy`): `instances.ts` does not register
such a copy, and still walks its body for the copies it makes, as the compiler scans a failed copy.
A program with no failed copy is lowered and judged once.

**Operators on a type parameter.** A unary operator, a step (`++`, `--`) and a reverse index
(`[-]`) on a value typed by a type parameter call the method of the parameter's bound, as a
binary operator and `[]` do (`ops_bound`).

**Operator calls.** A call of a value through its `()` method, with or without arguments, is a
call of that method (`SH()` with `SH` a class value), as the checker stamps it.

**Read-only names.** The checker types a `let const` local, a global and a `let const`
attribute as read-only, and a local without an annotation or a `foreach` name read out of one;
the server does not. `facts.constByName` gives those reads the const mark, except for a function
value, a pointer handle, and a process, channel, sender, receiver, inbox or coroutine handle
(`constAble`: the compiler has no const form for them).

**Arrays of const elements.** An argument whose type is an array of read-only elements, given to
a parameter without `mut`, is passed as a `COPY` of it marked `const`, after the arguments and
before the call (`constElements`, the compiler's `const_elements`).

**What the server cannot type.** Where the server's type provider throws on a node, the node is
read as untyped and counted in `typeFaults`; a call of a named function then takes the result type
its declaration writes. A body whose lowering throws is left empty and counted as unhandled, so
the editor keeps working.

**What may be lowered.** `canLower` is the compiler's `tc_ops_can_lower`: a validated document
with no lexer or parser error and no error outside the four rules the analysis decides itself,
matched by rule name (`JUDGED`: `mutability.const-write` `TCE481`;
`mutability.const-argument` `TCE480`; `mutability.const-escape` `TCE195`, and `TCE152` for a
spread; `sharing.shared-write` `TCE541`). A diagnostic the analysis gave itself never counts (`isAnalysisDiagnostic`).
`lowerDocument` lowers any document: one `canLower` accepts through `lowerAndAnalyse`, without
the copies whose own check fails; on a document `canLower` refuses, unhandled forms are expected.

A program that reaches another document (the standard library, an imported module) has the
declarations of that document registered and lowered when the program first names them. The
text shows only the bodies of the document itself.

## Tests

```bash
npm run test --workspace packages/language -- operations-lowering   # the shared tests
npm run lowering-corpus --workspace packages/language                # the corpus run
```

`test/operations-lowering.test.ts` lowers every program of the compiler's `tests/lower` folder
(one program per row of section 3, with its expected text in a `.ops` file) and compares the
text. The folder is read beside this workspace (`../typec/project/tests/lower`) or from
`TYPEC_LOWER`; without it the test is skipped. A program whose first line is `// ops: types` is
compared with its type data too. `knownDifferences` lists the programs whose text differs, each
with its reason; `invalidSource` lists programs whose source is no valid Type-C.

`test/operations-corpus.run.ts` lowers every `.tc` file of the compiler's checker, analysis and
end-to-end tests, its standard library and benchmarks (or the folders of `LOWERING_CORPUS`), and
prints per folder the files the lowering accepts, the bodies, the operations, the unhandled
forms and verifier faults, the type faults and the time of lowering a file; each file the
lowering accepts with no unhandled form is also judged by the analysis (*The analysis*), with
its diagnostics and its time. `LOWERING_OUT` writes each form and fault to a file. The
compiler's `typec-dev ops-corpus` and `typec-dev an-corpus` print their own totals for the same
folders.

## The analysis

`analysis/` holds the analysis over operations: it reads only the operations of the lowering and
applies section 2 of the rules (stage A, permissions inside one process; stage B, sharing with
other processes, an error only when it is certain). It is a port of the compiler's analysis
(`project/src/compiler/tc_an*.c`, described in `documentation/docs/guide/operations-analysis.md`
of the compiler) with the same design: integer ids in flat arrays, the facts of each body applied
by substitution at each call, keys for the tables of applications and queries, the same limits.
It gives the same diagnostics: rule, line, column and text.

| File | Port of | Holds |
|---|---|---|
| `analysis/data.ts` | `tc_an.h`, `tc_an_in.h` | the limits, the marks of a reference, kinds and flags of an object, parts, the records the files share, the rules and their codes |
| `analysis/state.ts` | `tc_an_state.c` | the `Walk` of one body: sets, objects, the holds relation, reads, reaches, the far objects of a rest node, the start of a walk |
| `analysis/walk.ts` | `tc_an_walk.c` | the walk over the operations of one body: control and one case per operation |
| `analysis/checks.ts` | `tc_an_checks.c` | WRITE, STORE, the needs of a `pure` method, the indirect needs, PUBLISH |
| `analysis/calls.ts` | `tc_an_calls.c` | CALL, RUN, RESUME, MAKECORO: targets and the application of facts; the mapping of fact nodes |
| `analysis/effects.ts` | `tc_an_effects.c` | the effects of running a value, asked by code that does not apply it |
| `analysis/facts.ts` | `tc_an_facts.c` | the facts of a body taken from the end of its walk; the join of earlier facts |
| `analysis/share.ts` | `tc_an_share.c` | sharing records, the shared checks of a write, sharing needs, the owner's payload, the records of initializers |
| `analysis/proc.ts` | `tc_an_proc.c` | SPAWN, OWNER, AWAIT, AWAITALL, ASK, POST, the read of `s.p` |
| `analysis/run.ts` | `tc_an.c` | the `Analysis` of a program and the order of the work: groups of bodies, rounds, the table of function types |
| `analysis/report.ts` | `tc_an_report.c` | diagnostics, field names, the printers (`printDiags`, `printFacts`) |
| `analysis/index.ts` | | `analyse`, `analyseDocument` |

The walk over branches, loops and `do` blocks keeps them on an explicit stack (`range`,
`Control`), so nesting as deep as the parser takes cannot run out of the call stack.

Where the C code keeps a struct by value, the port keeps the same fields: the objects and edges of
a walk in one typed array per field, a set as `{ at, n }` over one pool of references (never
changed in place), a mask of `mut` parameters as a `bigint`. The keys of the tables of
applications and queries are 53-bit keys (`Key`) where the C code uses 64-bit hashes; both are
keys only. Two things the compiler reads from its checker types come from the type table: the
field names of a struct type (`OpsType.fields`) and the element of an array type
(`OpsType.elem`).

**Entry points.** `analyse(lowered)` judges a lowered program: `diags` are sorted, one per place and
rule, `stats` counts the work and the limits, `printFacts` prints the facts of every body as
`typec-dev an <path> facts` does. `lowerAndAnalyse(services, document)` lowers and judges a
document without the copies whose own check fails. `analyseDocument(services, document, diagnostics)` is the
compiler's `judge` for one validated document: a document with an error outside the four rules the
analysis decides (`canLower`, answer 16.59), or with a form the lowering has no row for, is not
judged.

**The editor.** `EditorAnalysis` gives the diagnostics to the editor: the document validator
(`validations/tc-document-validator.ts`) calls it once per document, after the other checks of the
fast pass, with the diagnostics they gave and a way to read the own diagnostics of the other
documents. The compiler judges a whole checked module, so a document is judged only when one program
that holds it (a document no other one imports, with every document it reaches) has no error
outside the four rules in any of its documents. It judges the document as `analyseDocument` does, keeps
the diagnostics of the document's own file, and leaves out one whose code the document already
reports on that line (the compiler's `reported`). A diagnostic is placed at the token that starts
at its position and carries `data.analysis`. The result is kept per document version; any change
of the workspace starts a new generation, since another document may change what this one reaches.
A fault of the analysis is logged and gives no diagnostic.

**The warning.** `mutability.indirect-write` (`TCW30802`) is the one warning of the analysis
(`RULES[...].warning`): the editor shows it as a warning. It is given only where the overlap is
proven, as the compiler gives it (`indirectNeeds`, `indirectCheck`, `indirectHere`; the compiler's
guide, *Indirect writes*). An object made at a place inside a loop is no proof of one object
(`madeInLoop`), and the captures of a protected function value count only when the callee runs it
(`runsNode`, `reachSureData`). The shared test counts a warning of a rule of the analysis as an
annotation, and lets an unclaimed warning stand, as the compiler's harness does.

The editor's permission and sharing diagnostics come from here, except those the compiler's
checker gives from types (`typing/const-sources.ts`, `shared.body-may-wait`, the direct form of
`shared.payload-escape`): a write through a parameter without `mut`, a `pure` method's writes, a
const value a callee keeps, and every sharing error.

**Rules and codes.** The server numbers its codes itself; the mapping is by rule name (`RULES` in
`analysis/data.ts`):

| Rule | Compiler | Server | Given for |
|---|---|---|---|
| `type.mismatch` | `TCE30001` | `TCE007` | an implementation of a `pure` interface method that writes its receiver |
| `mutability.const-write` | `TCE30002` | `TCE481` | a write through a parameter without `mut`, through a const reference, of a `pure` receiver; a read-only pointer handle for a `mut` parameter; the needs of a `pure` method; the operator contract |
| `mutability.const-escape` | `TCE30004` | `TCE195` | a const value kept in a place that allows writes |
| `sharing.shared-write` | `TCE34009` | `TCE541` | a write of data a process certainly shares; a global that would hold a coroutine instance, or a function value that writes or gives back what it captures |
| `shared.payload-escape` | `TCE34015` | `TCE509` | a `when` body that gives the owner's payload to another process |

**Tests.**

```bash
npm run test --workspace packages/language -- operations-analysis   # the shared tests
```

`test/operations-analysis.test.ts` judges every program of the compiler's `tests/an` folder (with
`races/`) and every permission and sharing test of `tests/checker` (named `permissions-*`,
`sharing-*`, `*-permissions.tc`, or with an `@Error` of one of the five codes), read beside this
workspace (`../typec`) or from `TYPEC_ROOT`; without them the test is skipped. Annotations are
read as `typec-dev an-test` reads them: an `@Error(code)` matches that code on its line (its own
line, or the next code line), and every diagnostic must sit on a line an `@Error` claims. In a
`tests/an` program every annotation counts; in a checker test only those of the five codes, and
one the compiler's analysis does not give either is left to the type rules. When the compiler's
`typec-dev` is built (`project/build/bin/typec-dev`, or `TYPEC_DEV`), each file is also compared
with `typec-dev an <file>`: rule, line, column and text. A program the server does not judge is
counted apart: the compiler does not judge it either (an error outside these rules), or the
server's checker refuses it and the compiler does not, with the server's first error as the
reason; a program that imports another file of the corpus is set apart, as in the parity run.
`knownDifferences` lists each program whose result differs, with its reason. `AN_ONLY=<text>` keeps
the files whose path holds the text, `AN_OUT=<file>` writes every difference, `AN_TRACE=<file>`
writes the name of each file as it is built and judged.
