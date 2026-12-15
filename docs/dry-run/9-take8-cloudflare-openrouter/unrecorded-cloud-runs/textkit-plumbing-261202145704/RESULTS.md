# Swarm run textkit-plumbing-261202145704

- Spec: `textkit-plumbing`
- Worker: `https://herdr-cf-sandbox.subdomain.workers.dev`
- Snapshot: 13 files, 10240 bytes, sha256 `68283322ddd391c1`, HEAD `94f5f52` (dirty)
- Wall clock: **29.9s**

## Integrated result: **FAIL**

- Patches merged: slugify, wordcount
- Conflicts: none
- Tests: 10 pass, 10 fail
- Combined diff: 2 files, +4/-2

## Members

| member | agent | provider/model | state | verdict | agent time | diff | activity | tokens in/out | cost |
|---|---|---|---|---|---|---|---|---|---|
| slugify | shell | native | succeeded | **pass** | 3.1s | 1 files +1/-1 | 0 turns, 0 tools | - | - |
| wordcount | shell | native | succeeded | **pass** | 11.9s | 1 files +3/-1 | 0 turns, 0 tools | - | - |
| titlecase | shell | native | succeeded | **fail** | 4.3s | 0 files +0/-0 | 0 turns, 0 tools | - | - |

### slugify (shell)

> 

### wordcount (shell)

> 

### titlecase (shell)

> 

Artifacts per member: `members/<id>/{prompt.txt,events.jsonl,stderr.log,status.json,diff.patch,check.txt}`. Timeline: `run.jsonl`.
