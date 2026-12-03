import { Node, Project, type SourceFile } from 'ts-morph';
import { git } from './git';
import {
  MODULE,
  STRIP_SOURCE,
  endpoints,
  looksSecret,
  readBlobs,
  redactSecrets,
  type MeetingPoint,
  type RepoMap,
} from './map';

/**
 * The exact code behind a meeting point, read from the pinned commits: on each side, the lines
 * that side changed and the lines that use the shared thing (a table, an env var, a helper or
 * the next call toward the other change). Deterministic, bounded, and redacted like everything
 * else that can leave the machine. Files that look like they hold secrets are withheld.
 */

export interface EvidenceLine {
  /** Line number in the side's version of the file (the base version for removed lines). */
  n: number;
  text: string;
  /** added/removed by this side, uses the shared thing, or unchanged context. */
  mark: 'added' | 'removed' | 'uses' | 'context';
  /** An added line that also uses the shared thing. */
  uses?: true;
}
export interface Evidence {
  /** `path#name`, or `db:<model>` for a schema change. */
  id: string;
  file: string | null;
  /** What to call it in a sentence: `getTag()`, `the route setup in src/routes/api/tags.ts`. */
  title: string;
  /** The function is new on this side. */
  added: boolean;
  lines: EvidenceLine[];
  /** Lines left out to stay short. */
  more: number;
  withheld?: string;
}

const MAX_LINES = 8;
const MAX_DIFF = 400;
const STRIP = new RegExp(STRIP_SOURCE, 'gu');
// Control characters (terminal escapes, carriage returns) would let quoted code redraw a
// terminal or hide text; they become a visible placeholder. Tabs stay.
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;
const clean = (text: string) =>
  redactSecrets(text.replace(STRIP, '').replace(CONTROL, '\uFFFD')).slice(0, 200);
const SECRET_REASON = 'This code looks like it contains a secret or key.';
const fileOf = (id: string) => id.slice(0, id.lastIndexOf('#'));
const nameOf = (id: string) => id.slice(id.lastIndexOf('#') + 1);

/** How a function id reads in a sentence. Top-level code is named for what it usually is. */
export function titleOf(id: string, map?: RepoMap) {
  if (id.startsWith('db:')) return `the ${id.slice(3)} model in the database schema`;
  if (id.startsWith('env:')) return `the ${id.slice(4)} environment variable`;
  const name = nameOf(id);
  if (name !== MODULE) return `${name}()`;
  const file = fileOf(id);
  const routes = map?.routes?.some((r) => r.file === file);
  if (routes) return `the route setup in ${file}`;
  if (/(^|\/)index\.[cm]?[jt]sx?$/.test(file)) return `the exports in ${file}`;
  return `the top-level code in ${file}`;
}

interface Region {
  lines: { n: number; text: string }[];
}
/** A top-level function's lines, or the lines of code outside functions for MODULE. */
function region(sf: SourceFile, name: string): Region | null {
  const all = sf.getFullText().split('\n');
  const take = (nodes: Node[]) => ({
    lines: nodes.flatMap((node) => {
      const start = node.getStartLineNumber(),
        end = node.getEndLineNumber();
      return all.slice(start - 1, end).map((text, i) => ({ n: start + i, text }));
    }),
  });
  const isFunction = (s: Node) =>
    (Node.isFunctionDeclaration(s) && !!s.getName()) ||
    (Node.isVariableStatement(s) &&
      s.getDeclarations().some((d) => {
        const init = d.getInitializer();
        return !!init && (Node.isArrowFunction(init) || Node.isFunctionExpression(init));
      }));
  const statements = sf.getStatements();
  if (name === MODULE)
    return take(statements.filter((s) => !isFunction(s) && !Node.isImportDeclaration(s)));
  for (const s of statements) {
    if (Node.isFunctionDeclaration(s) && s.getName() === name) return take([s]);
    if (Node.isVariableStatement(s) && s.getDeclarations().some((d) => d.getName() === name))
      return take([s]);
  }
  return null;
}

/** Longest-common-subsequence line diff. Returns which lines of each side are unmatched. */
export function lineDiff(before: string[], after: string[]) {
  const removed = new Set<number>(),
    added = new Set<number>();
  const key = (s: string) => s.trim();
  // Unchanged lines at the start and end never need the table; most edits are small.
  let head = 0;
  while (head < before.length && head < after.length && key(before[head]) === key(after[head]))
    head++;
  let tail = 0;
  while (
    tail < before.length - head &&
    tail < after.length - head &&
    key(before[before.length - 1 - tail]) === key(after[after.length - 1 - tail])
  )
    tail++;
  const x = before.slice(head, before.length - tail),
    y = after.slice(head, after.length - tail);
  if (x.length > MAX_DIFF || y.length > MAX_DIFF) {
    // Too large to align line by line: every line in the changed middle counts as changed.
    x.forEach((_, i) => removed.add(head + i));
    y.forEach((_, i) => added.add(head + i));
    return { removed, added };
  }
  const m = x.length,
    n = y.length;
  const table = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i--)
    for (let j = n - 1; j >= 0; j--)
      table[i][j] =
        key(x[i]) === key(y[j])
          ? table[i + 1][j + 1] + 1
          : Math.max(table[i + 1][j], table[i][j + 1]);
  let i = 0,
    j = 0;
  while (i < m && j < n) {
    if (key(x[i]) === key(y[j])) (i++, j++);
    else if (table[i + 1][j] >= table[i][j + 1]) removed.add(head + i++);
    else added.add(head + j++);
  }
  while (i < m) removed.add(head + i++);
  while (j < n) added.add(head + j++);
  return { removed, added };
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A line pattern for the thing a side's code uses to reach the other side. */
export function usePattern(target: string) {
  if (target.startsWith('db:'))
    return new RegExp(`\\b(prisma|db|client)\\s*\\.\\s*${escape(target.slice(3))}\\b`, 'i');
  if (target.startsWith('env:')) {
    const name = escape(target.slice(4));
    return new RegExp(`process\\.env(\\s*\\.\\s*${name}\\b|\\[\\s*['"\`]${name}['"\`]\\s*\\])`);
  }
  const name = nameOf(target);
  return name === MODULE ? null : new RegExp(`\\b${escape(name)}\\b`);
}

export class EvidenceReader {
  private parsed = new Map<string, SourceFile | null>();
  private project = new Project({ useInMemoryFileSystem: true, skipLoadingLibFiles: true });
  constructor(private repo: string) {}

  private source(map: RepoMap, path: string) {
    const file = map.files.find((f) => f.path === path);
    if (!file) return null;
    if (!this.parsed.has(file.oid)) {
      const text = readBlobs(this.repo, [file.oid]).get(file.oid);
      this.parsed.set(
        file.oid,
        text === undefined
          ? null
          : this.project.createSourceFile(`/${file.oid}.ts`, text, { overwrite: true }),
      );
    }
    return this.parsed.get(file.oid) ?? null;
  }

  /** The lines a side changed in one function, plus the lines using `target`, bounded. */
  side(base: RepoMap, head: RepoMap, id: string, targets: string[]): Evidence {
    if (id.startsWith('db:')) return this.schema(base, head, id);
    const file = fileOf(id),
      name = nameOf(id);
    const out: Evidence = {
      id,
      file,
      title: titleOf(id, head),
      added: false,
      lines: [],
      more: 0,
    };
    // Either version can hold the secret: a side that deletes one would otherwise quote it.
    const excluded = [head, base]
      .map((m) => m.files.find((f) => f.path === file)?.aiExcluded)
      .find(Boolean);
    if (excluded) return { ...out, withheld: excluded };
    const now = this.source(head, file),
      then = this.source(base, file);
    const after = now ? region(now, name) : null,
      before = then ? region(then, name) : null;
    if (!after && !before) return out;
    // Line-by-line redaction misses secrets that span lines, such as a key's body.
    const whole = [...(after?.lines ?? []), ...(before?.lines ?? [])].map((l) => l.text).join('\n');
    if (looksSecret(whole)) return { ...out, withheld: SECRET_REASON };
    out.added = !before;
    const a = after?.lines ?? [],
      b = before?.lines ?? [];
    const diff = lineDiff(
      b.map((l) => l.text),
      a.map((l) => l.text),
    );
    const patterns = targets.map(usePattern).filter((p): p is RegExp => !!p);
    const picked: EvidenceLine[] = [];
    a.forEach((l, i) => {
      if (!l.text.trim()) return;
      const changed = diff.added.has(i);
      const uses = patterns.some((p) => p.test(l.text));
      if (changed || uses)
        picked.push({
          n: l.n,
          text: l.text,
          mark: changed ? 'added' : 'uses',
          ...(changed && uses ? { uses: true as const } : {}),
        });
    });
    b.forEach((l, i) => {
      if (diff.removed.has(i) && l.text.trim())
        picked.push({ n: l.n, text: l.text, mark: 'removed' });
    });
    // A new function is all added lines; show its first lines and the ones that matter.
    const ranked = out.added
      ? [
          ...picked.filter((l) => patterns.some((p) => p.test(l.text))),
          ...picked.filter((l) => !patterns.some((p) => p.test(l.text))),
        ]
      : [
          ...picked.filter((l) => l.mark === 'uses' || patterns.some((p) => p.test(l.text))),
          ...picked.filter((l) => l.mark !== 'uses' && !patterns.some((p) => p.test(l.text))),
        ];
    const shown = ranked.slice(0, MAX_LINES);
    out.more = ranked.length - shown.length;
    out.lines = shown
      .sort((x, y) => x.n - y.n || (x.mark === 'removed' ? -1 : 1))
      .map((l) => ({ ...l, text: clean(l.text) }));
    if (!out.lines.length && a.length)
      out.lines = [{ n: a[0].n, text: clean(a[0].text), mark: 'context' }];
    return out;
  }

  /** A Prisma model's lines that a side changed. */
  private schema(base: RepoMap, head: RepoMap, id: string): Evidence {
    const model = id.slice(3);
    const out: Evidence = {
      id,
      file: null,
      title: titleOf(id),
      added: !(id in (base.dataModels ?? {})),
      lines: [],
      more: 0,
    };
    const block = (commit: string) => {
      const listing = git(this.repo, ['ls-tree', '-r', '-z', commit]);
      for (const entry of listing.split('\0')) {
        const [meta, path] = entry.split('\t');
        if (!path?.endsWith('.prisma')) continue;
        const oid = meta.split(' ')[2];
        const text = readBlobs(this.repo, [oid]).get(oid) ?? '';
        const lines = text.split('\n');
        const start = lines.findIndex((l) =>
          new RegExp(`^\\s*model\\s+${model}\\s*\\{`, 'i').test(l),
        );
        if (start < 0) continue;
        const end = lines.findIndex((l, i) => i > start && /^\s*\}/.test(l));
        return {
          path,
          lines: lines.slice(start, end + 1).map((text, i) => ({ n: start + i + 1, text })),
        };
      }
      return null;
    };
    try {
      const now = block(head.commit),
        then = block(base.commit);
      out.file = now?.path ?? then?.path ?? null;
      const a = now?.lines ?? [],
        b = then?.lines ?? [];
      if (looksSecret([...a, ...b].map((l) => l.text).join('\n')))
        return { ...out, withheld: SECRET_REASON };
      const diff = lineDiff(
        b.map((l) => l.text),
        a.map((l) => l.text),
      );
      const picked: EvidenceLine[] = [
        ...b.filter((_, i) => diff.removed.has(i)).map((l) => ({ ...l, mark: 'removed' as const })),
        ...a.filter((_, i) => diff.added.has(i)).map((l) => ({ ...l, mark: 'added' as const })),
      ].filter((l) => l.text.trim());
      out.lines = picked
        .slice(0, MAX_LINES)
        .sort((x, y) => x.n - y.n)
        .map((l) => ({ ...l, text: clean(l.text) }));
      out.more = Math.max(0, picked.length - MAX_LINES);
    } catch {
      // The schema couldn't be read; the sentence still names the model.
    }
    return out;
  }
}

export interface PointEvidence {
  a: Evidence;
  b: Evidence;
  /** The function where they meet, for callers and direct uses that pass through another function. */
  at?: Evidence;
  /** Endpoints that run each side's change. */
  endpointsA: string[];
  endpointsB: string[];
}

/** What each side's code uses to reach the meeting point. */
function targetsFor(p: MeetingPoint, side: 'a' | 'b') {
  const via = side === 'a' ? p.viaA : p.viaB;
  const other = side === 'a' ? p.viaB : p.viaA;
  switch (p.kind) {
    case 'data':
    case 'helper':
      return [p.at];
    case 'direct':
      // The side whose change is the meeting point calls toward the other change.
      return via?.length === 1 && other?.[1] ? [other[1]] : [];
    default:
      return [];
  }
}

export function pointEvidence(
  reader: EvidenceReader,
  maps: { base: RepoMap; a: RepoMap; b: RepoMap },
  p: MeetingPoint,
  endpointChanges: {
    a: { endpoint: string; runs?: string[] }[];
    b: { endpoint: string; runs?: string[] }[];
  },
): PointEvidence {
  const out: PointEvidence = {
    a: reader.side(maps.base, maps.a, p.a, targetsFor(p, 'a')),
    b: reader.side(maps.base, maps.b, p.b, targetsFor(p, 'b')),
    endpointsA: endpointChanges.a
      .filter((e) => e.runs?.includes(p.a))
      .map((e) => e.endpoint)
      .slice(0, 3),
    endpointsB: endpointChanges.b
      .filter((e) => e.runs?.includes(p.b))
      .map((e) => e.endpoint)
      .slice(0, 3),
  };
  if (p.kind === 'caller' && p.viaA?.[1] && p.viaB?.[1]) {
    // Quote the caller as it was before either change, so its line numbers mean one thing;
    // fall back to the side that added it.
    const has = (m: RepoMap) =>
      !!m.files.find((f) => f.path === fileOf(p.at))?.functionHashes?.[nameOf(p.at)];
    const host = has(maps.base) ? maps.base : has(maps.a) ? maps.a : maps.b;
    out.at = reader.side(host, host, p.at, [p.viaA[1], p.viaB[1]]);
  }
  return out;
}

/** Endpoints with full paths, for a summary of one revision. */
export const endpointNames = (map: RepoMap) => endpoints(map).map((e) => e.name);
