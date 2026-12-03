/**
 * Scores "where the changes meet" on labeled branch pairs, such as the 53 cases in the
 * realworld-express-prisma eval repository.
 *
 *   npx tsx eval/meet.ts --repo ../realworld-express-prisma --cases ../realworld-express-prisma/eval/cases.jsonl
 *
 * For each case it maps base, A and B (no AI, no execution) and records whether any function
 * or file reaches code changed on both sides, and which functions it points at. It never
 * reads a case's label, type or involved symbols until scoring.
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { mapBranches, meetingPoints, type MeetingPoint } from '../server/map';
import { explainLinks } from '../server/map-service';

interface Case {
  id: string;
  type: string;
  label: 'conflict' | 'no_conflict';
  category: string;
  base: string;
  branch_a: string;
  branch_b: string;
  involved_symbols: string[];
  intent_a?: string;
  intent_b?: string;
}
export interface CaseResult {
  id: string;
  type: string;
  label: Case['label'];
  /** A function reaches code changed on both sides. */
  functionLink: boolean;
  /** A file imports code changed on both sides (coarser). */
  fileLink: boolean;
  /** Both sides' changes use the same helper, database model or env var. */
  sharedLink: boolean;
  /** Any function-level link: a common caller, or a shared helper or data. */
  anyLink: boolean;
  /** The strongest kind of link found, or null. */
  strongest: MeetingPoint['kind'] | null;
  /** Ranked names the explanation would point at: meeting function, then each side's change. */
  pointedAt: string[];
  /** Rank (1-based) of the first pointed-at name that is an involved symbol, or null. */
  hitRank: number | null;
  /** An involved symbol is among the functions either side changed (the ceiling for hits). */
  changeSeen: boolean;
  /** Endpoints the case's intents name (`GET /api/tags/:tag`), checked against each side's list. */
  endpointsNamed: number;
  endpointsFound: number;
  /** What each side's endpoint list says, for reading the results. */
  endpointsA: string[];
  endpointsB: string[];
  /** The code quoted for the first link names an involved symbol (null when nothing is quoted). */
  evidenceHit: boolean | null;
  ms: number;
  error?: string;
}

const GENERIC = new Set(['process', 'env', 'test', 'src', 'prisma', 'data', 'id']);
/** Identifiers named by a case's involved symbols: "Article.body" gives Article and body. */
export function symbolNames(symbols: string[]) {
  return new Set(
    symbols
      .flatMap((s) => s.split(/[^A-Za-z0-9_$]+/))
      .filter((t) => t.length > 2 && !GENERIC.has(t.toLowerCase()))
      .map((t) => t.toLowerCase()),
  );
}
/** A function's name from `path#name`, or a data key's name from `db:article` / `env:JWT_SECRET`. */
/** Endpoints written in an intent, e.g. "Add GET /api/tags/:tag with its count." */
export function namedEndpoints(text = '') {
  return [...text.matchAll(/\b(GET|POST|PUT|PATCH|DELETE)\s+(\/[^\s,;)]+)/g)].map(
    ([, method, path]) => `${method} ${path.replace(/\.$/, '')}`,
  );
}
const nameOf = (id: string) => id.slice(id.lastIndexOf('#') + 1).replace(/^(db|env):/, '');

export function scoreCase(
  c: Case,
  run: () => ReturnType<typeof mapBranches>,
  repo?: string,
): CaseResult {
  const started = Date.now();
  try {
    const r = run();
    const points = meetingPoints(r);
    // What an explanation would name, strongest link first: each side's change, then where they meet.
    const pointed: string[] = [];
    for (const p of points)
      for (const id of [p.a, p.b, p.at]) {
        const n = nameOf(id);
        if (n !== '(module)' && !pointed.includes(n)) pointed.push(n);
      }
    const truth = symbolNames(c.involved_symbols);
    const at = pointed.findIndex((n) => truth.has(n.toLowerCase()));
    const changed = [...r.changedFunctionsA, ...r.changedFunctionsB].map((id) =>
      nameOf(id).toLowerCase(),
    );
    const named = [
      ...namedEndpoints(c.intent_a).map((e) => [e, r.endpointsA] as const),
      ...namedEndpoints(c.intent_b).map((e) => [e, r.endpointsB] as const),
    ];
    // The lines a reader sees first: does the quoted code show what the conflict is about?
    let evidenceHit: boolean | null = null;
    if (repo) {
      const first = explainLinks(repo, { ...r, meetingPoints: points }).links.find(
        (l) => l.evidence,
      )?.evidence;
      const quoted = first
        ? [first.a, first.b, first.at].flatMap((e) => e?.lines.map((l) => l.text) ?? [])
        : [];
      if (quoted.length)
        evidenceHit = quoted.some((t) =>
          (t.toLowerCase().match(/[a-z0-9_$]+/g) ?? []).some((w) => truth.has(w)),
        );
    }
    const list = (es: typeof r.endpointsA) => es.map((e) => `${e.status} ${e.endpoint}`);
    return {
      id: c.id,
      type: c.type,
      label: c.label,
      endpointsNamed: named.length,
      endpointsFound: named.filter(([e, es]) => es.some((x) => x.endpoint === e)).length,
      endpointsA: list(r.endpointsA).slice(0, 5),
      endpointsB: list(r.endpointsB).slice(0, 5),
      evidenceHit,
      functionLink: r.functionInteractions.length > 0,
      fileLink: r.interactions.length > 0,
      sharedLink: r.sharedLinks.length > 0,
      anyLink: points.length > 0,
      strongest: points[0]?.kind ?? null,
      pointedAt: pointed.slice(0, 10),
      hitRank: at < 0 ? null : at + 1,
      changeSeen: changed.some((n) => truth.has(n)),
      ms: Date.now() - started,
    };
  } catch (error) {
    return {
      id: c.id,
      type: c.type,
      label: c.label,
      functionLink: false,
      fileLink: false,
      sharedLink: false,
      anyLink: false,
      strongest: null,
      pointedAt: [],
      hitRank: null,
      changeSeen: false,
      endpointsNamed: 0,
      endpointsFound: 0,
      endpointsA: [],
      endpointsB: [],
      evidenceHit: null,
      ms: Date.now() - started,
      error: (error as Error).message,
    };
  }
}

const pct = (n: number, d: number) => (d ? `${Math.round((100 * n) / d)}%` : 'n/a');
export function summarize(results: CaseResult[]) {
  // merge-check (git, tsc, tests) already catches textual, build and test cases for free;
  // the map matters for the rest, which would otherwise all go to the paid AI step.
  const afterMerge = results.filter((r) => !['textual', 'build', 'test'].includes(r.type));
  const ORDER = ['direct', 'data', 'caller', 'endpoint', 'helper', 'module'];
  const atLeast = (max: string) => (r: CaseResult) =>
    r.strongest !== null && ORDER.indexOf(r.strongest) <= ORDER.indexOf(max);
  const flag = (key: string) => (r: CaseResult) =>
    key === 'fileLink' ? r.fileLink : atLeast(key)(r);
  const detect = (rs: CaseResult[], key: string) => {
    const f = flag(key);
    const tp = rs.filter((r) => r.label === 'conflict' && f(r)).length;
    const fn = rs.filter((r) => r.label === 'conflict' && !f(r)).length;
    const fp = rs.filter((r) => r.label === 'no_conflict' && f(r)).length;
    const tn = rs.filter((r) => r.label === 'no_conflict' && !f(r)).length;
    return { tp, fn, fp, tn, recall: pct(tp, tp + fn), precision: pct(tp, tp + fp) };
  };
  const conflicts = afterMerge.filter((r) => r.label === 'conflict');
  const linked = conflicts.filter((r) => r.anyLink);
  const hitAt = (k: number) => linked.filter((r) => r.hitRank !== null && r.hitRank <= k).length;
  const mrr =
    linked.reduce((s, r) => s + (r.hitRank ? 1 / r.hitRank : 0), 0) / (linked.length || 1);
  const skippable = (key: string) => afterMerge.filter((r) => !flag(key)(r));
  return {
    cases: results.length,
    errors: results.filter((r) => r.error).map((r) => `${r.id}: ${r.error}`),
    afterMergeCheck: afterMerge.length,
    // Flag a case when its strongest link is at least this strong.
    detection: {
      direct: detect(afterMerge, 'direct'),
      'direct+data': detect(afterMerge, 'data'),
      'direct+data+caller': detect(afterMerge, 'caller'),
      '+ same endpoint': detect(afterMerge, 'endpoint'),
      'all but router/index': detect(afterMerge, 'helper'),
      'any link': detect(afterMerge, 'module'),
      'file level (v1)': detect(afterMerge, 'fileLink'),
    },
    localization: {
      conflictsWithFunctionLink: linked.length,
      hitAt1: pct(hitAt(1), linked.length),
      hitAt3: pct(hitAt(3), linked.length),
      mrr: Math.round(mrr * 100) / 100,
      changeSeen: pct(conflicts.filter((r) => r.changeSeen).length, conflicts.length),
      // Of conflicts with quoted code, how often the first link's lines name an involved symbol.
      evidenceShowsSymbol: pct(
        conflicts.filter((r) => r.evidenceHit).length,
        conflicts.filter((r) => r.evidenceHit !== null).length,
      ),
    },
    gating: Object.fromEntries(
      ['data', 'caller', 'endpoint', 'helper', 'module', 'fileLink'].map((k) => [
        k,
        {
          skipped: skippable(k).length,
          conflictsLost: skippable(k)
            .filter((r) => r.label === 'conflict')
            .map((r) => r.id),
        },
      ]),
    ),
    endpoints: {
      namedInIntents: results.reduce((s, r) => s + r.endpointsNamed, 0),
      found: results.reduce((s, r) => s + r.endpointsFound, 0),
    },
    medianMs:
      [...results.map((r) => r.ms)].sort((a, b) => a - b)[Math.floor(results.length / 2)] ?? 0,
  };
}

if (process.argv[1]?.endsWith('meet.ts')) {
  const { values } = parseArgs({
    options: {
      repo: { type: 'string' },
      cases: { type: 'string' },
      case: { type: 'string', multiple: true },
      out: { type: 'string', default: 'eval/results/meet.json' },
      remote: { type: 'string', default: 'origin/' },
    },
  });
  if (!values.repo || !values.cases) throw new Error('Pass --repo and --cases.');
  const repo = resolve(values.repo);
  const all = readFileSync(resolve(values.cases), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Case)
    .filter((c) => !values.case?.length || values.case.includes(c.id));
  const results = all.map((c) => {
    const r = scoreCase(
      c,
      () =>
        mapBranches(repo, c.base, `${values.remote}${c.branch_a}`, `${values.remote}${c.branch_b}`),
      repo,
    );
    process.stderr.write(
      `${c.id} ${c.label.padEnd(11)} link=${(r.strongest ?? '-').padEnd(6)} file=${r.fileLink ? 'Y' : '-'} hit=${r.hitRank ?? '-'}${r.error ? ` ERROR ${r.error}` : ''}\n`,
    );
    return r;
  });
  const out = { summary: summarize(results), results };
  mkdirSync(dirname(resolve(values.out!)), { recursive: true });
  writeFileSync(resolve(values.out!), JSON.stringify(out, null, 2) + '\n');
  console.log(JSON.stringify(out.summary, null, 2));
}
