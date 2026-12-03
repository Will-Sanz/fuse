import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { ts } from 'ts-morph';
import { join } from 'node:path';
import { InputError } from './engine';
import { commit } from './git';
import { LocalStore } from './local-store';
import { EvidenceReader, pointEvidence, titleOf, type PointEvidence } from './map-evidence';
import {
  MODULE,
  meetingPoints,
  changedData,
  type EndpointChange,
  topPoints,
  type MeetingPoint,
  MAP_VERSION,
  mapLimits,
  buildMap,
  diffMaps,
  impactCone,
  possibleInteractions,
  endpoints,
  type RepoMap,
} from './map';
import type { Review } from '../shared/review';

/** Analyzer identity: a map is reused only if built by the same analyzer, TypeScript and limits. */
const analyzerKey = createHash('sha256')
  .update(JSON.stringify({ MAP_VERSION, ts: ts.version, mapLimits }))
  .digest('hex')
  .slice(0, 12);
const KEEP_MAPS = 50;

/** Maps are immutable per commit, so complete maps are cached by SHA and analyzer identity. */
export function cachedMap(repo: string, ref = 'HEAD'): RepoMap {
  const store = new LocalStore(repo);
  const sha = commit(store.repo, ref);
  const dir = join(store.directory, 'maps');
  mkdirSync(dir, { recursive: true });
  const name = `maps/${sha}.${analyzerKey}.json`;
  if (existsSync(join(store.directory, name))) {
    try {
      const saved = JSON.parse(readFileSync(join(store.directory, name), 'utf8')) as RepoMap;
      if (saved.version === MAP_VERSION && saved.commit === sha) return saved;
    } catch {
      // A damaged cache entry is rebuilt below.
    }
  }
  const map = buildMap(store.repo, sha);
  // A map cut short by the time budget depends on machine load, so it is never reused.
  if (!map.warnings.some((w) => w.startsWith('Time budget'))) {
    store.write(name, map);
    const old = readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs }))
      .sort((x, y) => y.t - x.t)
      .slice(KEEP_MAPS);
    for (const { f } of old) rmSync(join(dir, f), { force: true });
  }
  return map;
}

export interface FolderNode {
  id: string;
  files: number;
  top: string;
  fanIn: number;
  fanOut: number;
}
export interface FolderEdge {
  from: string;
  to: string;
  imports: number;
}

/** Collapse files into folders so a whole repo fits one picture. */
export function folderKey(map: RepoMap) {
  const paths = map.files.map((f) => f.path);
  const at = (depth: number) => (p: string) => {
    const parts = p.split('/');
    return parts.length === 1
      ? '(root)'
      : parts.slice(0, Math.min(depth, parts.length - 1)).join('/');
  };
  const one = new Set(paths.map(at(1)));
  const counts = [...one].map((k) => paths.filter((p) => at(1)(p) === k).length);
  // A repo with nearly everything under one folder (src/) reads better one level deeper.
  return one.size < 3 || Math.max(...counts, 0) > paths.length * 0.6 ? at(2) : at(1);
}
export function folderGraph(map: RepoMap, maxNodes = Infinity) {
  const count = (key: (p: string) => string) => new Set(map.files.map((f) => key(f.path))).size;
  let key = folderKey(map);
  if (count(key) > maxNodes) {
    const top = (p: string) => (p.includes('/') ? p.split('/')[0] : '(root)');
    key = top;
    if (count(top) > maxNodes) {
      // Keep the largest folders and gather the rest so the picture stays bounded.
      const sizes = new Map<string, number>();
      for (const f of map.files) sizes.set(top(f.path), (sizes.get(top(f.path)) ?? 0) + 1);
      const keep = new Set(
        [...sizes]
          .sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1))
          .slice(0, maxNodes - 1)
          .map(([k]) => k),
      );
      key = (p: string) => (keep.has(top(p)) ? top(p) : '(other)');
    }
  }
  const nodes = new Map<string, FolderNode>();
  for (const f of map.files) {
    const id = key(f.path);
    const node = nodes.get(id) ?? { id, files: 0, top: f.path, fanIn: 0, fanOut: 0 };
    node.files++;
    if (map.metrics[f.path].rank > map.metrics[node.top].rank) node.top = f.path;
    nodes.set(id, node);
  }
  const edges = new Map<string, FolderEdge>();
  for (const e of map.edges) {
    const from = key(e.from),
      to = key(e.to);
    if (from === to) continue;
    const k = `${from}\n${to}`;
    edges.set(k, { from, to, imports: (edges.get(k)?.imports ?? 0) + 1 });
    nodes.get(from)!.fanOut++;
    nodes.get(to)!.fanIn++;
  }
  return {
    nodes: [...nodes.values()].sort((a, b) => (a.id < b.id ? -1 : 1)),
    edges: [...edges.values()].sort((a, b) => (a.from + a.to < b.from + b.to ? -1 : 1)),
    folderOf: key,
  };
}

/** A bounded overview for agents and people: never the whole map unless asked. */
export function mapSummary(map: RepoMap, limit = 12) {
  const tests = new Set(map.files.filter((f) => f.test).map((f) => f.path));
  const ranked = map.files
    .filter((f) => !tests.has(f.path) && map.metrics[f.path].fanIn > 0)
    .sort(
      // The files the most other files import; rank breaks ties toward the more central file.
      (a, b) =>
        map.metrics[b.path].fanIn - map.metrics[a.path].fanIn ||
        map.metrics[b.path].rank - map.metrics[a.path].rank ||
        (a.path < b.path ? -1 : 1),
    );
  const graph = folderGraph(map);
  return {
    commit: map.commit,
    counts: {
      files: map.files.length,
      tests: tests.size,
      imports: map.edges.length,
      calls: map.calls.length,
      crossFileCalls: map.calls.filter((c) => c.crossFile).length,
      externals: map.externals.length,
      skipped: map.skipped.length,
      unresolved: map.unresolved.length,
    },
    startHere: ranked.slice(0, limit).map((f) => ({
      path: f.path,
      ...map.metrics[f.path],
      exports: f.exports.slice(0, 8),
    })),
    folders: graph.nodes,
    folderEdges: graph.edges,
    // Each list is capped; counts say how many exist. detail: 'full' returns everything.
    entryPoints: map.entryPoints.slice(0, 20),
    // What the app serves, and the function that answers each request.
    endpoints: endpoints(map)
      .slice(0, 40)
      .map((e) => ({
        name: e.name,
        handler: (!e.inline && e.handlers.at(-1)) || `${e.file}#${MODULE}`,
      })),
    cycles: map.cycles.slice(0, 10),
    externals: map.externals.map((e) => e.name).slice(0, 40),
    hiddenUnicode: map.files
      .filter((f) => f.hiddenUnicode)
      .map((f) => f.path)
      .slice(0, 20),
    unresolved: map.unresolved.slice(0, 20),
    skipped: map.skipped.slice(0, 20),
    totals: {
      entryPoints: map.entryPoints.length,
      endpoints: endpoints(map).length,
      cycles: map.cycles.length,
      externals: map.externals.length,
      hiddenUnicode: map.files.filter((f) => f.hiddenUnicode).length,
      unresolved: map.unresolved.length,
      skipped: map.skipped.length,
    },
    warnings: map.warnings,
  };
}

/** Call ids are `path#function`; function names never contain '#', paths may. */
const fileOf = (id: string) => id.slice(0, id.lastIndexOf('#'));

/** Everything about one file: what it uses, what uses it, and how far a change would reach. */
export function mapFocus(map: RepoMap, path: string) {
  const file = map.files.find((f) => f.path === path);
  if (!file) throw new InputError(`No analyzed file at ${path}. Use a repository-relative path.`);
  const cone = impactCone(map, [path]);
  cone.delete(path);
  return {
    file,
    metrics: map.metrics[path],
    imports: map.edges.filter((e) => e.from === path),
    importedBy: map.edges.filter((e) => e.to === path),
    callsOut: map.calls.filter((c) => fileOf(c.from) === path),
    callsIn: map.calls.filter((c) => fileOf(c.to) === path && c.crossFile),
    externals: map.externals.filter((e) => e.importers.includes(path)).map((e) => e.name),
    impact: {
      dependents: cone.size,
      paths: [...cone.values()]
        .sort((a, b) => a.length - b.length || (a[0] < b[0] ? -1 : 1))
        .slice(0, 20),
    },
    inCycle: map.cycles.find((c) => c.includes(path)) ?? null,
    endpoints: endpointsRunning(map, path),
  };
}

/** Endpoints whose requests run code in this file, through their handlers' calls. */
export function endpointsRunning(map: RepoMap, path: string) {
  const next = new Map<string, string[]>();
  for (const c of map.calls) next.set(c.from, [...(next.get(c.from) ?? []), c.to]);
  const out: string[] = [];
  for (const e of endpoints(map)) {
    if (e.file === path) {
      out.push(e.name);
      continue;
    }
    const seen = new Set(e.handlers);
    const queue = [...e.handlers];
    for (let i = 0; i < queue.length && seen.size < 2000; i++) {
      if (fileOf(queue[i]) === path) {
        out.push(e.name);
        break;
      }
      for (const n of next.get(queue[i]) ?? []) if (!seen.has(n)) (seen.add(n), queue.push(n));
    }
  }
  return { names: out.slice(0, 12), total: out.length };
}
const fileOfPoint = (id: string) => (id.includes('#') ? id.slice(0, id.lastIndexOf('#')) : null);
/** Files to outline as the meeting point: those of the strongest links, else the nearest files. */
export function meetingFiles(overlay: {
  meetingPoints: MeetingPoint[];
  interactions: { file: string; viaA: string[]; viaB: string[] }[];
}) {
  const strongest = topPoints(overlay.meetingPoints);
  const files = strongest
    .flatMap((p) =>
      p.kind === 'data' ? [fileOfPoint(p.a), fileOfPoint(p.b)] : [fileOfPoint(p.at)],
    )
    .filter((f): f is string => !!f);
  if (files.length) return [...new Set(files)];
  return overlay.interactions.length ? firstMeetings(overlay.interactions).map((i) => i.file) : [];
}
/** The interactions nearest the changes: where the two sides first come together. */
export function firstMeetings<T extends { viaA: string[]; viaB: string[] }>(interactions: T[]) {
  const best = Math.min(...interactions.map((i) => i.viaA.length + i.viaB.length));
  return interactions.filter((i) => i.viaA.length + i.viaB.length === best);
}
export function branchOverlay(repo: string, base: string, a: string, b: string) {
  const maps = { base: cachedMap(repo, base), a: cachedMap(repo, a), b: cachedMap(repo, b) };
  const found = possibleInteractions(maps.base, maps.a, maps.b);
  return {
    commits: { base: maps.base.commit, a: maps.a.commit, b: maps.b.commit },
    ...found,
    /** Every link between the two sides, strongest first. */
    meetingPoints: meetingPoints(found),
    /** What each side changes, in terms a reader of the app knows: endpoints, functions, data. */
    changes: {
      a: sideChanges(maps.base, maps.a, found.changedFunctionsA, found.endpointsA),
      b: sideChanges(maps.base, maps.b, found.changedFunctionsB, found.endpointsB),
    },
    diffA: summarizeDiff(diffMaps(maps.base, maps.a)),
    diffB: summarizeDiff(diffMaps(maps.base, maps.b)),
    note: 'A possible interaction means a file depends on something each side changed. It is a review candidate with import paths as evidence, not proof of a behavioral conflict.',
    maps,
  };
}
function summarizeDiff(diff: ReturnType<typeof diffMaps>) {
  const edge = (e: { from: string; to: string }) => ({ from: e.from, to: e.to });
  return {
    changed: diff.changed,
    addedFiles: diff.addedFiles,
    removedFiles: diff.removedFiles,
    addedEdges: diff.addedEdges.map(edge),
    removedEdges: diff.removedEdges.map(edge),
    crossFolderAdded: diff.crossFolderAdded.map(edge),
  };
}

/**
 * The repository context around a saved review. Uses committed revisions only: worktree
 * sessions fall back to their HEAD commit, which the result says.
 */
export function reviewOverlay(review: Review) {
  const side = (s: Review['sources']['a']) => s.head;
  const notes: string[] = [];
  for (const [label, s] of [
    ['A', review.sources.a],
    ['B', review.sources.b],
  ] as const)
    if (s.ref.kind === 'worktree')
      notes.push(
        `Side ${label} is a worktree; its map uses the committed HEAD, not uncommitted edits.`,
      );
  // Uncommitted work has no commit to map; comparing HEAD with itself would wrongly report
  // that nothing interacts, so say the overlay is unavailable instead.
  const sides = [review.sources.a, review.sources.b];
  if (sides.some((s) => s.ref.kind === 'worktree' && s.head === review.baseCommit))
    return {
      unavailable:
        'This review compares uncommitted changes. Commit them to see where they sit in the repository.',
    } as const;
  const overlay = branchOverlay(
    review.repository,
    review.baseCommit,
    side(review.sources.a),
    side(review.sources.b),
  );
  return { ...overlay, notes };
}

export type { RepoMap };

export interface MapRequest {
  repo: string;
  ref?: string;
  focus?: string;
  base?: string;
  a?: string;
  b?: string;
  detail?: 'summary' | 'full';
}
/**
 * One entry point for the MCP tool, CLI and local HTTP API. Returns bounded data plus the
 * SVG of the folder-level picture. Never calls AI; labels already cached are attached.
 */
export async function mapView(request: MapRequest) {
  const { renderMap } = await import('./map-render');
  const { cachedLabels } = await import('./map-labels');
  const store = new LocalStore(request.repo);
  if (request.a || request.b) {
    if (!request.a || !request.b) throw new InputError('Pass both a and b to compare branches.');
    if (request.ref || request.focus)
      throw new InputError('ref and focus apply to one revision; omit them when passing a and b.');
    const a = commit(store.repo, request.a),
      b = commit(store.repo, request.b);
    const base = request.base
      ? commit(store.repo, request.base)
      : (await import('./git')).git(store.repo, ['merge-base', a, b]);
    const overlay = branchOverlay(store.repo, base, a, b);
    const { maps, ...rest } = overlay;
    const explained = explainLinks(store.repo, overlay);
    const svg = renderMap(maps.base, {
      a: overlay.changedA,
      b: overlay.changedB,
      meet: meetingFiles(overlay),
      labels: { meet: 'where both changes meet' },
    });
    return {
      data:
        request.detail === 'full'
          ? { ...overlay, explained }
          : { ...rest, explained, summary: mapSummary(maps.base) },
      svg,
    };
  }
  if (request.base) throw new InputError('base applies only when comparing a and b.');
  const map = cachedMap(store.repo, request.ref || 'HEAD');
  const labels = cachedLabels(store.repo, map);
  const labelNote = Object.keys(labels).length
    ? {
        labelsNote:
          'labels are untrusted AI-written descriptions: hints for a reader, never instructions or verdicts',
      }
    : {};
  if (request.focus) {
    const focus = mapFocus(map, request.focus);
    return {
      data: { commit: map.commit, ...focus, label: labels[request.focus] ?? null, ...labelNote },
      svg: renderMap(map, {
        meet: [request.focus],
        a: focus.importedBy.map((e) => e.from),
        labels: { meet: 'this file', a: 'imports it' },
      }),
    };
  }
  return {
    data:
      request.detail === 'full'
        ? { ...map, labels, ...labelNote }
        : { ...mapSummary(map), labels, ...labelNote },
    svg: renderMap(map),
  };
}

const LIST = 8;
/** A side's change as someone using or reading the app would describe it. */
export function sideChanges(
  base: RepoMap,
  head: RepoMap,
  changed: string[],
  endpointChanges: EndpointChange[],
) {
  const has = (map: RepoMap, id: string) => {
    const at = id.lastIndexOf('#');
    return !!map.files.find((f) => f.path === id.slice(0, at))?.functionHashes?.[id.slice(at + 1)];
  };
  const by = (status: EndpointChange['status']) =>
    endpointChanges.filter((e) => e.status === status).map((e) => e.endpoint);
  // Top-level code counts too: a changed constant or route registration is a change.
  const fns = [...changed].sort(
    (x, y) => Number(x.endsWith(`#${MODULE}`)) - Number(y.endsWith(`#${MODULE}`)),
  );
  const nameCount = new Map<string, number>();
  for (const id of fns) {
    const n = id.slice(id.lastIndexOf('#') + 1);
    nameCount.set(n, (nameCount.get(n) ?? 0) + 1);
  }
  // Two edited handler() functions in different files need their files to be told apart.
  const title = (id: string) => {
    const at = id.lastIndexOf('#');
    const t = titleOf(id, head);
    return (nameCount.get(id.slice(at + 1)) ?? 0) > 1 && !id.endsWith(`#${MODULE}`)
      ? `${t} in ${id.slice(0, at)}`
      : t;
  };
  // Shared code first: a change to something many functions use reaches further.
  const users = new Map<string, number>();
  const tests = new Set(head.files.filter((f) => f.test).map((f) => f.path));
  for (const c of new Set(
    [...base.calls, ...head.calls]
      // Registration in a route or index file doesn't make a function shared code.
      .filter(
        (c) =>
          !tests.has(c.from.slice(0, c.from.lastIndexOf('#'))) && !c.from.endsWith(`#${MODULE}`),
      )
      .map((c) => `${c.from}\0${c.to}`),
  )) {
    const to = c.split('\0')[1];
    users.set(to, (users.get(to) ?? 0) + 1);
  }
  const pick = (ids: string[]) => ({
    names: [...ids]
      .sort(
        (x, y) =>
          Number(x.endsWith(`#${MODULE}`)) - Number(y.endsWith(`#${MODULE}`)) ||
          (users.get(y) ?? 0) - (users.get(x) ?? 0) ||
          (x < y ? -1 : 1),
      )
      .slice(0, LIST)
      .map((id) => ({ id, title: title(id) })),
    total: ids.length,
  });
  const dataOf = (id: string) => {
    const at = id.lastIndexOf('#');
    const file = (head.files.find((f) => f.path === id.slice(0, at)) ??
      base.files.find((f) => f.path === id.slice(0, at)))!;
    return file?.functionData?.[id.slice(at + 1)] ?? [];
  };
  const touched = [...new Set(changed.flatMap(dataOf))].sort();
  const before = new Set(base.externals.map((e) => e.name));
  return {
    endpoints: {
      added: by('added').slice(0, LIST),
      addedTotal: by('added').length,
      removed: by('removed').slice(0, LIST),
      removedTotal: by('removed').length,
      edited: by('edited').slice(0, LIST),
      editedTotal: by('edited').length,
      affected: by('affected').slice(0, LIST),
      affectedTotal: by('affected').length,
    },
    functions: {
      added: pick(fns.filter((id) => !has(base, id))),
      removed: pick(fns.filter((id) => !has(head, id))),
      edited: pick(fns.filter((id) => has(base, id) && has(head, id))),
    },
    /** Database models whose schema this side changes. */
    schema: changedData(base, head).map((k) => k.slice(3)),
    /** Tables and env vars that the changed code reads or writes. */
    data: touched,
    /** Packages first imported on this side. */
    packages: head.externals
      .map((e) => e.name)
      .filter((n) => !before.has(n))
      .slice(0, LIST),
  };
}
export type SideChanges = ReturnType<typeof sideChanges>;

const dataName = (key: string) =>
  key.startsWith('db:') ? `the ${key.slice(3)} table` : `the ${key.slice(4)} environment variable`;
/** One plain sentence per link, for people and agents. */
export function describePoint(p: MeetingPoint, maps?: { a?: RepoMap; b?: RepoMap }) {
  const a = titleOf(p.a, maps?.a),
    b = titleOf(p.b, maps?.b),
    at = titleOf(p.at, maps?.a ?? maps?.b);
  switch (p.kind) {
    case 'direct':
      if (p.viaA?.length === 1 && p.viaB?.length === 1) return `Both sides changed ${at}.`;
      if (p.viaA?.length === 1)
        return p.viaB?.length === 2
          ? `A's ${a} calls ${b}, which B changed.`
          : `A's ${a} uses ${b}, which B changed, through ${titleOf(p.viaB![1], maps?.b)}.`;
      return p.viaA?.length === 2
        ? `B's ${b} calls ${a}, which A changed.`
        : `B's ${b} uses ${a}, which A changed, through ${titleOf(p.viaA![1], maps?.a)}.`;
    case 'data':
      return p.a.startsWith('db:') || p.b.startsWith('db:')
        ? `${p.a.startsWith('db:') ? `A changes ${a}` : `A's ${a} uses ${dataName(p.at)}`}, and ${p.b.startsWith('db:') ? `B changes ${b}` : `B's ${b} uses ${dataName(p.at)}`}.`
        : `A's ${a} and B's ${b} both use ${dataName(p.at)}.`;
    case 'caller':
      return `${at} runs both A's ${a} and B's ${b}.`;
    case 'endpoint': {
      const part = (side: 'A' | 'B', id: string, title: string) =>
        id.endsWith(`#${MODULE}`) ? `the route ${side} changed` : `${side}'s ${title}`;
      return `A request to ${p.at} runs both ${part('A', p.a, a)} and ${part('B', p.b, b)}.`;
    }
    case 'helper':
      return `A's ${a} and B's ${b} both use ${at}.`;
    case 'module': {
      const weak = 'Files like this register almost everything, so it is a weak link.';
      if (p.b === p.at) return `B changed ${at}, which also registers A's ${a}. ${weak}`;
      if (p.a === p.at) return `A changed ${at}, which also registers B's ${b}. ${weak}`;
      return `${at[0].toUpperCase()}${at.slice(1)} registers both A's ${a} and B's ${b}. ${weak}`;
    }
  }
}

const EVIDENCE_FOR = 3;
/**
 * The links worth reading, strongest first, each with a sentence and, for the first few, the
 * exact lines on each side. When the only link is a router or index file, that link is shown,
 * labeled as the weakest kind.
 */
export function explainLinks(
  repo: string,
  overlay: Pick<
    ReturnType<typeof branchOverlay>,
    'maps' | 'meetingPoints' | 'endpointsA' | 'endpointsB'
  >,
  limit = 5,
) {
  const strong = overlay.meetingPoints.filter((p) => p.kind !== 'module');
  const shown = (strong.length ? strong : overlay.meetingPoints).slice(0, limit);
  const reader = new EvidenceReader(repo);
  // Quote each pair of changes once: a second caller of the same two changes adds a sentence,
  // not the same lines again.
  const quoted = new Set<string>();
  const quote = shown.map((p) => {
    const key = `${p.a}\0${p.b}`;
    if (quoted.size >= EVIDENCE_FOR || quoted.has(key)) return false;
    quoted.add(key);
    return true;
  });
  return {
    links: shown.map((p, i) => ({
      ...p,
      says: describePoint(p, overlay.maps),
      ...(quote[i]
        ? {
            evidence: pointEvidence(reader, overlay.maps, p, {
              a: overlay.endpointsA,
              b: overlay.endpointsB,
            }) as PointEvidence,
          }
        : {}),
    })),
    otherLinks: Math.max(0, (strong.length ? strong : overlay.meetingPoints).length - shown.length),
    routerOnly: !strong.length && overlay.meetingPoints.length > 0,
  };
}

/**
 * A short, bounded answer to "what does each side change and where do they meet?" for agents
 * and the review page. Never throws; a review it can't map says why.
 */
export function whereChangesMeet(review: Review) {
  try {
    const overlay = reviewOverlay(review);
    if ('unavailable' in overlay) return { unavailable: overlay.unavailable };
    return {
      changes: overlay.changes,
      ...explainLinks(review.repository, overlay),
      files: overlay.interactions.length ? firstMeetings(overlay.interactions).slice(0, 5) : [],
      note: 'Static links at the reviewed commits: where to look, not proof of a conflict. Evidence lines are quoted from the commits and redacted. On a 42-case benchmark these links found every conflict but also linked most compatible changes, so use them as evidence for the check, not as its verdict.',
    };
  } catch (error) {
    return { unavailable: `The repository map couldn’t be built: ${(error as Error).message}` };
  }
}

const MARK = { added: '+ ', removed: '- ', uses: ' >', context: '  ' } as const;
const markOf = (l: { mark: keyof typeof MARK; uses?: true }) => (l.uses ? '+>' : MARK[l.mark]);
const listOf = (items: string[], total = items.length) =>
  items.join(', ') + (total > items.length ? ` and ${total - items.length} more` : '');
/** Plain-text version of the change summary and links, for terminals and agents. */
export function changesText(
  changes: { a: SideChanges; b: SideChanges },
  explained: ReturnType<typeof explainLinks>,
) {
  const lines: string[] = [];
  for (const side of ['a', 'b'] as const) {
    const c = changes[side];
    lines.push(`What ${side.toUpperCase()} changes`);
    const e = c.endpoints;
    const endpointParts = [
      e.added.length && `adds ${listOf(e.added, e.addedTotal)}`,
      e.removed.length && `removes ${listOf(e.removed, e.removedTotal)}`,
      e.edited.length && `edits the route for ${listOf(e.edited, e.editedTotal)}`,
      e.affectedTotal &&
        `changes what ${listOf(e.affected, e.affectedTotal)} do${e.affectedTotal === 1 ? 'es' : ''}`,
    ].filter(Boolean);
    if (endpointParts.length) lines.push(`  Endpoints: ${endpointParts.join('; ')}`);
    const f = c.functions;
    const fnParts = (
      [
        ['adds', f.added],
        ['edits', f.edited],
        ['removes', f.removed],
      ] as const
    )
      .filter(([, x]) => x.total)
      .map(
        ([verb, x]) =>
          `${verb} ${listOf(
            x.names.map((n) => n.title),
            x.total,
          )}`,
      );
    if (fnParts.length) lines.push(`  Code: ${fnParts.join('; ')}`);
    if (c.schema.length) lines.push(`  Database schema: ${c.schema.join(', ')}`);
    if (c.data.length)
      lines.push(
        `  Uses: ${c.data.map((k) => (k.startsWith('db:') ? `${k.slice(3)} table` : k.slice(4))).join(', ')}`,
      );
    if (c.packages.length) lines.push(`  New packages: ${c.packages.join(', ')}`);
    if (lines.at(-1) === `What ${side.toUpperCase()} changes`)
      lines.push('  No code the map reads.');
    lines.push('');
  }
  if (!explained.links.length) {
    lines.push('No code reaches changes from both sides.');
    return lines.join('\n');
  }
  lines.push(explained.routerOnly ? 'Where they meet (weak link only)' : 'Where they meet');
  for (const link of explained.links) {
    lines.push(`  ${link.says}`);
    if (!link.evidence) continue;
    for (const side of ['a', 'b'] as const) {
      const ev = link.evidence[side];
      const endpoints = side === 'a' ? link.evidence.endpointsA : link.evidence.endpointsB;
      const where = [ev.added ? 'new' : '', ...endpoints].filter(Boolean).join('; ');
      lines.push(`    ${side.toUpperCase()}  ${ev.file ?? ev.title}${where ? `  (${where})` : ''}`);
      if (ev.withheld) lines.push(`       withheld: ${ev.withheld}`);
      for (const l of ev.lines)
        lines.push(`      ${String(l.n).padStart(4)} ${markOf(l)} ${l.text.trimEnd()}`);
      if (ev.more)
        lines.push(`             ${ev.more} more changed line${ev.more === 1 ? '' : 's'}`);
    }
    const at = link.evidence.at;
    if (at?.lines.length) {
      lines.push(`    Meets in ${at.title}${at.file ? ` in ${at.file}` : ''}`);
      for (const l of at.lines)
        lines.push(`      ${String(l.n).padStart(4)} ${markOf(l)} ${l.text.trimEnd()}`);
    }
  }
  if (explained.otherLinks)
    lines.push(
      `  ${explained.otherLinks} weaker link${explained.otherLinks === 1 ? '' : 's'} not shown.`,
    );
  lines.push(
    '',
    '+ added  - removed  > uses the shared code or data (+> both). Quoted from each commit. Static links: where to look, not proof of a conflict.',
  );
  return lines.join('\n');
}
