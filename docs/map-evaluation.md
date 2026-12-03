# Evaluating "where the changes meet"

Fuse's repository map links two branches' changes through the code and data they share. This
page says how well those links work, measured on the team's 53 labeled cases in the
[eval repository](https://github.com/elizedrac/realworld-express-prisma) (`eval/cases.jsonl`).

**Bottom line.** The links find every real conflict, name the right function first three
times out of four, and the code Fuse quotes for the first link shows what the conflict is
about in 22 of 24 conflicts. They also link most compatible changes, so use them to explain
and to point the AI check at the right code, not as a detector or a filter in front of it.

## What is measured

Each case has two branches that each pass on their own, a label (`conflict` or `no_conflict`)
and the symbols involved. The map runs on base, A and B with no AI and no repository code
executed. It never sees a case's label, type, explanation or symbols until scoring.

The textual, build and test cases (11) are caught for free by merge-check, so scores below are
for the 42 cases that reach the AI step: 24 conflicts (18 runtime, 6 intent) and 18 compatible
pairs written to look related.

1. **Detection:** flag a case when a link of at least a given strength exists. Recall and
   precision, as in the semantic-conflict literature.
2. **Localization:** for conflicts, where in the ranked list of names the explanation would show
   (each side's changed code, then where they meet) the first involved symbol appears. Hit@1,
   Hit@3 and mean reciprocal rank (MRR), the usual fault-localization metrics.
3. **Evidence:** for conflicts, whether the lines Fuse quotes for the first link name an
   involved symbol. This is what a reader sees first.
4. **Endpoints:** 25 case intents name an endpoint ("Add GET /api/tags/:tag"); each must appear
   in that side's list of endpoints it adds, edits or changes.
5. **Gating:** if the AI step ran only when a link exists, how many calls it would save and
   which conflicts it would lose. Any lost conflict rules a threshold out.

## Results (2026-12-02)

Link kinds, strongest first: **direct** (one side's change uses the other's), **data** (both
touch the same database model or environment variable, including a schema change reaching
related models), **caller** (a function runs both changes), **endpoint** (one request runs both
changes, such as a validator and a handler on the same route), **helper** (both use the same
helper, ignoring helpers used by more than 10 functions), **router/index** (a route or index
file registers both).

| Flag when strongest link is at least | Recall | Precision | Missed | False alarms (of 18) |
| ------------------------------------ | -----: | --------: | -----: | -------------------: |
| direct                               |    33% |       50% |     16 |                    8 |
| data                                 |    63% |       56% |      9 |                   12 |
| caller                               |    67% |       55% |      8 |                   13 |
| endpoint                             |    75% |       56% |      6 |                   14 |
| helper                               |    79% |       58% |      5 |                   14 |
| any link                             |   100% |       60% |      0 |                   16 |
| file imports (first version)         |   100% |       60% |      0 |                   16 |

| For the 24 conflicts                            |    Value |
| ----------------------------------------------- | -------: |
| Linked at all                                   | 24 of 24 |
| Right symbol ranked first (Hit@1)               |      75% |
| Right symbol in top 3 (Hit@3)                   |      88% |
| MRR                                             |     0.81 |
| Quoted code for the first link names the symbol | 22 of 24 |
| Endpoints named in intents found (all 53 cases) | 25 of 25 |

Gating saves at most 2 of 42 AI calls without losing a conflict. Median time per case,
mapping three commits and quoting the code: about 1.3 s, with no API cost.

Five conflicts (rw-033, 037, 044, 047, 048) only meet through a route file both sides edit. In
rw-044, A trims passwords before hashing and B adds an endpoint that compares passwords
without going through the shared helper: no code path joins them, so only the weak link
exists. These are what the AI check is for.

## How it got here

| Version                                                 | Linked conflicts | False alarms |    Hit@1 |
| ------------------------------------------------------- | ---------------: | -----------: | -------: |
| Function calls only (Nov 12)                            |          9 of 24 |      9 of 18 | 78% of 9 |
| + references, shared helpers and data                   |         24 of 24 |     16 of 18 |      33% |
| + tests excluded, schema relations, ranking by strength |         24 of 24 |     16 of 18 |      71% |
| + endpoints, route-file links ranked last (Dec 2)       |         24 of 24 |     16 of 18 |      75% |

The first version only looked for a function that calls both changes. Most conflicts in this
app meet instead through a database table (rw-040: one side lowercases stored tags, the other
looks tags up by exact name), a shared helper, or a handler registered by reference
(`router.get('/', getTags)`). Adding those found every conflict. Tests that share helpers were
creating false links, and router files link almost everything, so both are now excluded or
ranked last.

The first strength table on Dec 1 counted "B edited the route file that registers A's handler"
as a direct use, which made the stronger thresholds look better than they were (96% recall
at helper). Those links now rank with router and index files, and the endpoint link replaces
the real cases among them: a request that runs both changes.

## Why precision stays near 60%

The 18 compatible cases are written to touch the same code as a conflict would. Structure
alone cannot tell "both edit how tags are stored, compatibly" from "both edit it,
incompatibly". Published static analyses for semantic conflicts report similar numbers, for
example 0.43 precision at 0.60 recall on 99 merge scenarios
([de Jesus, Borba et al.](https://arxiv.org/abs/2310.04269)), and later work focuses on
filtering false positives rather than finding more links
([RefFilter](https://arxiv.org/abs/2510.01960)). Telling these apart needs the behavior, which
the AI step reads.

## Limits

- One small Express and Prisma app, with cases written by the team to test specific
  weaknesses. Numbers compare versions; they do not predict production accuracy.
- Hit@k matches names, so it counts a hit when the explanation names an involved function,
  model or variable. It does not check that the explanation is right.
- Not modeled: callbacks passed through other functions, class methods, field-level data,
  and values that flow through tokens or stored strings. Endpoints are read from Express-style
  routers only.
- The evidence check matches names in the quoted lines. It shows the right code is on screen,
  not that a reader understands the conflict from it. A small study (people answer "what
  breaks if both merge?" with and without the quoted code, timed) would measure that.

## Rerun

```sh
git clone https://github.com/elizedrac/realworld-express-prisma ../realworld-express-prisma
npm run eval:meet -- --repo ../realworld-express-prisma --cases ../realworld-express-prisma/eval/cases.jsonl
```

Writes `eval/results/meet.json` (summary plus one row per case) and prints the summary. No
database, API key or network access is needed after the clone. `--case rw-040` runs one case.
