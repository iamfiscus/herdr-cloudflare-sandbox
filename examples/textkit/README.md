# textkit (swarm demo repo)

Four small, independent string utilities. Each is a stub that throws, and each has
its own test file, so a swarm can split the work one function per agent and the
patches merge without conflicts.

| function | file | tests |
|---|---|---|
| `slugify(text)` | `src/slugify.js` | `test/slugify.test.js` |
| `wordCount(text)` | `src/wordcount.js` | `test/wordcount.test.js` |
| `titleCase(text)` | `src/titlecase.js` | `test/titlecase.test.js` |
| `truncate(text, max)` | `src/truncate.js` | `test/truncate.test.js` |
| `camelCase(text)` (optional 5th slice) | `src/camelcase.js` | `extra/camelcase.check.js` |

`npm test` (or `node --test`) runs the 4 core suites (20 tests). The optional fifth slice,
for 5-member swarms, is checked separately: `node --test extra/camelcase.check.js` (5 tests).
A 5-member spec grades with `node --test test/*.test.js extra/camelcase.check.js` (25 tests).
