# Swarm run textkit-plumbing-261125103942

- Spec: `textkit-plumbing`
- Worker: `http://127.0.0.1:8787`
- Snapshot: 9 files, 10240 bytes, sha256 `de0a835e8c65ae35`, HEAD `` (dirty)
- Wall clock: **8.7s**

## Integrated result: **FAIL**

- Patches merged: slugify, wordcount
- Conflicts: none
- Tests: 10 pass, 5 fail
- Combined diff: 2 files, +4/-2

## Members

| member | agent | state | verdict | agent time | diff | activity | tokens in/out | cost |
|---|---|---|---|---|---|---|---|---|
| slugify | shell | succeeded | **pass** | 3.1s | 1 files +1/-1 | 0 turns, 0 tools | - | - |
| wordcount | shell | succeeded | **pass** | 3.1s | 1 files +3/-1 | 0 turns, 0 tools | - | - |
| titlecase | shell | succeeded | **fail** | 3.1s | 0 files +0/-0 | 0 turns, 0 tools | - | - |

### slugify (shell)

> 

### wordcount (shell)

> 

### titlecase (shell)

> 

Artifacts per member: `members/<id>/{prompt.txt,events.jsonl,stderr.log,status.json,diff.patch,check.txt}`. Timeline: `run.jsonl`.
