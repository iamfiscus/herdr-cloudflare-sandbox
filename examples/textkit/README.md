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

`npm test` (or `node --test`) runs all 4 suites (20 tests).
