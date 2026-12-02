# Swarm run textkit-plumbing-261202145618

- Spec: `textkit-plumbing`
- Worker: `https://herdr-cf-sandbox.subdomain.workers.dev`
- Snapshot: 13 files, 10240 bytes, sha256 `bea01f29653fc80d`, HEAD `94f5f52` (dirty)
- Wall clock: **27.8s**

## Integrated result: **ERROR**

- Patches merged: none
- Conflicts: none

## Members

| member | agent | provider/model | state | verdict | agent time | diff | activity | tokens in/out | cost |
|---|---|---|---|---|---|---|---|---|---|
| slugify | shell | native | succeeded | **pass** | 3.2s | 1 files +1/-1 | 0 turns, 0 tools | - | - |
| wordcount | shell | native | error | **error** | -s | - | - | - | - |
| titlecase | shell | native | error | **error** | -s | - | - | - | - |

### slugify (shell)

> 

### wordcount (shell)

Error: `POST /sandboxes/textkit-plumbing-261202145618-wordcount/upload -> 500: sandbox request failed: internal error; reference = mm79dsbu24ut7iaqfddug2sl`

### titlecase (shell)

Error: `POST /sandboxes/textkit-plumbing-261202145618-titlecase/upload -> 500: sandbox request failed: internal error; reference = 0hic85tg3grvlgfkm73kri1m`

Artifacts per member: `members/<id>/{prompt.txt,events.jsonl,stderr.log,status.json,diff.patch,check.txt}`. Timeline: `run.jsonl`.
