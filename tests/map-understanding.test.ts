import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildMap, endpoints, mapBranches, meetingPoints } from '../server/map';
import { EvidenceReader, lineDiff, pointEvidence, usePattern } from '../server/map-evidence';
import {
  changesText,
  describePoint,
  endpointsRunning,
  explainLinks,
  mapSummary,
  sideChanges,
} from '../server/map-service';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((p) => rmSync(p, { recursive: true, force: true })));
const run = (repo: string, ...args: string[]) =>
  execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
function write(repo: string, files: Record<string, string>) {
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), body);
  }
}
function repoWith(files: Record<string, string>) {
  const repo = mkdtempSync(join(tmpdir(), 'fuse-understand-'));
  dirs.push(repo);
  run(repo, 'init', '-q', '-b', 'main');
  run(repo, 'config', 'user.email', 'test@example.com');
  run(repo, 'config', 'user.name', 'Fuse test');
  write(repo, files);
  run(repo, 'add', '-A');
  run(repo, 'commit', '-qm', 'base');
  return repo;
}
function commitOn(repo: string, branch: string, files: Record<string, string>) {
  run(repo, 'switch', '-q', '-c', branch, 'main');
  write(repo, files);
  run(repo, 'add', '-A');
  run(repo, 'commit', '-qm', branch);
  run(repo, 'switch', '-q', 'main');
}

const app = {
  'src/db.ts': 'export const prisma: any = {};\n',
  'src/tags/create.ts': [
    "import { prisma } from '../db';",
    'export async function createTags(tags: string[]) {',
    '  for (const tag of tags) {',
    '    await prisma.tag.upsert({ where: { name: tag }, create: { name: tag }, update: {} });',
    '  }',
    '}',
    '',
  ].join('\n'),
  'src/articles/validate.ts':
    'export function validateArticle(req: any, _res: any, next: any) { if (!req.body.title) throw new Error("title"); next(); }\n',
  'src/articles/create.ts':
    "import { createTags } from '../tags/create';\nexport async function createArticle(req: any, res: any) { await createTags(req.body.tags); res.json({ title: req.body.title }); }\n",
  'src/routes/articles.ts': [
    "import { Router } from 'express';",
    "import { validateArticle } from '../articles/validate';",
    "import { createArticle } from '../articles/create';",
    'const router = Router();',
    "router.post('/', validateArticle, createArticle);",
    'const cache = new Map();',
    "cache.get('not a route');",
    'export default router;',
    '',
  ].join('\n'),
  'src/routes/tags.ts': [
    "import { Router } from 'express';",
    'const router = Router();',
    "router.get('/', (_req: any, res: any) => res.json([]));",
    'export default router;',
    '',
  ].join('\n'),
  'src/app.ts': [
    "import express from 'express';",
    "import articles from './routes/articles';",
    "import tags from './routes/tags';",
    'const app = express();',
    "app.use('/api/articles', articles);",
    "app.use('/api/tags', tags);",
    'export default app;',
    '',
  ].join('\n'),
};
const getTag = [
  "import { prisma } from '../db';",
  'export async function getTag(req: any, res: any) {',
  '  const tag = await prisma.tag.findUnique({ where: { name: req.params.tag } });',
  '  return tag ? res.json(tag) : res.sendStatus(404);',
  '}',
  '',
].join('\n');
/** A lowercases stored tags; B adds a lookup by exact name. Git merges them cleanly. */
function tagCase() {
  const repo = repoWith(app);
  commitOn(repo, 'a', {
    'src/tags/create.ts': app['src/tags/create.ts'].replace(
      '  for (const tag of tags) {',
      '  const names = tags.map((t) => t.trim().toLowerCase());\n  for (const tag of names) {',
    ),
  });
  commitOn(repo, 'b', {
    'src/tags/get.ts': getTag,
    'src/routes/tags.ts': app['src/routes/tags.ts'].replace(
      'export default',
      "import { getTag } from '../tags/get';\nrouter.get('/:tag', getTag);\nexport default",
    ),
  });
  return repo;
}

describe('endpoints', () => {
  it('reads routes with their mount prefixes and ignores look-alike calls', () => {
    const map = buildMap(repoWith(app), 'main');
    expect(endpoints(map).map((e) => [e.name, e.handlers])).toEqual([
      [
        'POST /api/articles',
        ['src/articles/validate.ts#validateArticle', 'src/articles/create.ts#createArticle'],
      ],
      ['GET /api/tags', []],
    ]);
  });

  it('lists endpoints in the summary and the ones that run a given file', () => {
    const map = buildMap(repoWith(app), 'main');
    expect(mapSummary(map).endpoints).toEqual([
      { name: 'POST /api/articles', handler: 'src/articles/create.ts#createArticle' },
      { name: 'GET /api/tags', handler: 'src/routes/tags.ts#(module)' },
    ]);
    expect(endpointsRunning(map, 'src/tags/create.ts')).toEqual({
      names: ['POST /api/articles'],
      total: 1,
    });
    expect(endpointsRunning(map, 'src/db.ts').total).toBe(0);
  });

  it('says which endpoints each side adds and which existing ones it changes', () => {
    const r = mapBranches(tagCase(), 'main', 'a', 'b');
    expect(r.endpointsA.map((e) => `${e.status} ${e.endpoint}`)).toEqual([
      'affected POST /api/articles',
    ]);
    expect(r.endpointsA[0].via).toEqual([
      'src/articles/create.ts#createArticle',
      'src/tags/create.ts#createTags',
    ]);
    expect(r.endpointsB.map((e) => `${e.status} ${e.endpoint}`)).toEqual([
      'added GET /api/tags/:tag',
    ]);
  });

  it('links changes that the same request runs, even when neither calls the other', () => {
    const repo = repoWith(app);
    commitOn(repo, 'a', {
      'src/articles/validate.ts': app['src/articles/validate.ts'].replace(
        '!req.body.title',
        '!req.body.title || req.body.title.length > 100',
      ),
    });
    commitOn(repo, 'b', {
      'src/articles/create.ts': app['src/articles/create.ts'].replace(
        'title: req.body.title',
        'title: req.body.title.slice(0, 50)',
      ),
    });
    const points = meetingPoints(mapBranches(repo, 'main', 'a', 'b'));
    expect(points[0]).toMatchObject({
      kind: 'endpoint',
      at: 'POST /api/articles',
      a: 'src/articles/validate.ts#validateArticle',
      b: 'src/articles/create.ts#createArticle',
    });
    expect(describePoint(points[0])).toBe(
      "A request to POST /api/articles runs both A's validateArticle() and B's createArticle().",
    );
  });
});

describe('evidence', () => {
  it('diffs lines and matches the shared thing in code', () => {
    const d = lineDiff(['a', 'b', 'c'], ['a', 'x', 'c', 'd']);
    expect([...d.removed]).toEqual([1]);
    expect([...d.added]).toEqual([1, 3]);
    expect(usePattern('db:tag')!.test('await prisma.tag.upsert(')).toBe(true);
    expect(usePattern('db:tag')!.test('await prisma.tags.upsert(')).toBe(false);
    expect(usePattern('env:JWT_SECRET')!.test("process.env['JWT_SECRET']")).toBe(true);
    expect(usePattern('src/x.ts#hash')!.test('return hash(p)')).toBe(true);
  });

  it('quotes the changed lines and the lines that use the shared table on each side', () => {
    const repo = tagCase();
    const r = mapBranches(repo, 'main', 'a', 'b');
    const point = meetingPoints(r).find((p) => p.kind === 'data')!;
    const ev = pointEvidence(new EvidenceReader(repo), r.maps, point, {
      a: r.endpointsA,
      b: r.endpointsB,
    });
    expect(ev.a.title).toBe('createTags()');
    expect(ev.a.lines.map((l) => [l.mark, l.text.trim()])).toEqual([
      ['removed', 'for (const tag of tags) {'],
      ['added', 'const names = tags.map((t) => t.trim().toLowerCase());'],
      ['added', 'for (const tag of names) {'],
      [
        'uses',
        'await prisma.tag.upsert({ where: { name: tag }, create: { name: tag }, update: {} });',
      ],
    ]);
    expect(ev.b).toMatchObject({ title: 'getTag()', added: true });
    expect(ev.b.lines.find((l) => l.uses)?.text).toContain('prisma.tag.findUnique');
    expect(ev.endpointsA).toEqual(['POST /api/articles']);
    expect(ev.endpointsB).toEqual(['GET /api/tags/:tag']);
  });

  it('withholds files that look like they hold secrets and redacts tokens in quoted lines', () => {
    const token = `ghp_${'a'.repeat(36)}`;
    const repo = repoWith({
      ...app,
      'src/tags/get.ts': getTag,
      'src/keys.ts': `export function key() { return process.env.KEY; }\n`,
      'src/other.ts': `export function other() { return process.env.KEY; }\n`,
    });
    commitOn(repo, 'a', {
      'src/keys.ts': `export function key() { return process.env.KEY ?? "${token}"; }\n`,
    });
    commitOn(repo, 'b', {
      'src/other.ts': `export function other() { return process.env.KEY + "${'Zx9'.repeat(12)}"; }\n`,
    });
    const r = mapBranches(repo, 'main', 'a', 'b');
    const point = meetingPoints(r).find((p) => p.at === 'env:KEY')!;
    const ev = pointEvidence(new EvidenceReader(repo), r.maps, point, { a: [], b: [] });
    expect(ev.a.withheld).toMatch(/secret|token/i);
    expect(ev.a.lines).toEqual([]);
    expect(JSON.stringify(ev)).not.toContain(token);
  });
});

describe('change summary', () => {
  it('describes each side in endpoints, code and data, and explains the link', () => {
    const repo = tagCase();
    const r = mapBranches(repo, 'main', 'a', 'b');
    const a = sideChanges(r.maps.base, r.maps.a, r.changedFunctionsA, r.endpointsA);
    const b = sideChanges(r.maps.base, r.maps.b, r.changedFunctionsB, r.endpointsB);
    expect(a.endpoints.affected).toEqual(['POST /api/articles']);
    expect(a.functions.edited.names.map((n) => n.title)).toEqual(['createTags()']);
    expect(b.endpoints.added).toEqual(['GET /api/tags/:tag']);
    expect(b.functions.added.names.map((n) => n.title)).toEqual(['getTag()']);
    expect(b.data).toEqual(['db:tag']);
    const explained = explainLinks(repo, { ...r, meetingPoints: meetingPoints(r) });
    const text = changesText({ a, b }, explained);
    expect(text).toContain('Endpoints: adds GET /api/tags/:tag');
    expect(text).toContain("A's createTags() and B's getTag() both use the tag table.");
    expect(text).toMatch(/>\s+const tag = await prisma\.tag\.findUnique/);
  });

  it('calls a link through a route file weak and says why', () => {
    const repo = repoWith(app);
    commitOn(repo, 'a', {
      'src/articles/create.ts': app['src/articles/create.ts'].replace(
        'res.json',
        'res.status(201).json',
      ),
    });
    commitOn(repo, 'b', {
      'src/routes/articles.ts': app['src/routes/articles.ts'].replace(
        'export default',
        "router.get('/', (_q: any, s: any) => s.json([]));\nexport default",
      ),
    });
    const r = mapBranches(repo, 'main', 'a', 'b');
    const points = meetingPoints(r);
    const weak = points.find((p) => p.kind === 'module')!;
    expect(describePoint(weak, r.maps)).toBe(
      "B changed the route setup in src/routes/articles.ts, which also registers A's createArticle(). Files like this register almost everything, so it is a weak link.",
    );
  });
});

describe('review fixes', () => {
  const express = "import express, { Router } from 'express';\n";
  it('only reads routes on routers and apps, follows same-file mounts, and rejects unsafe paths', () => {
    const map = buildMap(
      repoWith({
        'src/h.ts': 'export function h(_q: any, s: any) { s.end(); }\n',
        'src/app.ts': [
          express,
          "import { h } from './h';",
          'const memo = new Map<string, unknown>();',
          "memo.get('/users', h);",
          'const r = Router();',
          "r.get('/x', h);",
          "r.get('/bad path\\u202e', h);",
          "r.get('/\\u001b[31m', h);",
          'const app = express();',
          "app.use('/api', r);",
          '',
        ].join('\n'),
      }),
      'main',
    );
    expect(endpoints(map).map((e) => e.name)).toEqual(['GET /api/x']);
  });

  it('stays bounded when routers mount each other in a loop', () => {
    const uses = (from: string, to: string, n: number) =>
      Array.from({ length: n }, (_, i) => `${from}.use('/p${i}', ${to});`).join('\n');
    const started = Date.now();
    const map = buildMap(
      repoWith({
        'src/h.ts': 'export function h(_q: any, s: any) { s.end(); }\n',
        'src/app.ts': [
          express,
          "import { h } from './h';",
          'const a = Router();',
          'const b = Router();',
          "a.get('/x', h);",
          uses('a', 'b', 12),
          uses('b', 'a', 12),
          '',
        ].join('\n'),
      }),
      'main',
    );
    expect(endpoints(map).length).toBeLessThanOrEqual(2000);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('does not link changes through an inline handler that uses neither', () => {
    const repo = repoWith({
      'src/f.ts': 'export function foo() { return 1; }\nexport function bar() { return 2; }\n',
      'src/routes.ts': [
        express,
        "import { foo, bar } from './f';",
        'const r = Router();',
        "r.get('/health', (_q: any, s: any) => s.send('ok'));",
        'export const all = () => [foo(), bar()];',
        'export default r;',
        '',
      ].join('\n'),
    });
    commitOn(repo, 'a', {
      'src/f.ts': 'export function foo() { return 10; }\nexport function bar() { return 2; }\n',
    });
    commitOn(repo, 'b', {
      'src/f.ts': 'export function foo() { return 1; }\nexport function bar() { return 20; }\n',
    });
    const r = mapBranches(repo, 'main', 'a', 'b');
    expect(meetingPoints(r).filter((p) => p.kind === 'endpoint')).toEqual([]);
    expect(r.endpointsA).toEqual([]);
  });

  it('links a new route to the other side’s change that it runs', () => {
    const repo = repoWith({
      'src/f.ts': 'export function foo(_q: any, s: any) { s.send(1); }\n',
      'src/routes.ts': `${express}import { foo } from './f';\nconst r = Router();\nr.get('/x', foo);\nexport default r;\n`,
    });
    commitOn(repo, 'a', { 'src/f.ts': 'export function foo(_q: any, s: any) { s.send(2); }\n' });
    commitOn(repo, 'b', {
      'src/routes.ts': `${express}import { foo } from './f';\nconst r = Router();\nr.get('/x', foo);\nr.get('/y', foo);\nexport default r;\n`,
    });
    const r = mapBranches(repo, 'main', 'a', 'b');
    const p = meetingPoints(r).find((x) => x.at === 'GET /y')!;
    expect(p.kind).toBe('endpoint');
    expect(describePoint(p, r.maps)).toBe(
      "A request to GET /y runs both A's foo() and the route B changed.",
    );
  });

  it('withholds a secret that one side deletes, and replaces control characters', () => {
    const key = `-----BEGIN PRIVATE KEY-----\\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\\n-----END PRIVATE KEY-----`;
    const repo = repoWith({
      'src/cfg.ts': `export function cfg() { return process.env.K ?? "${key}"; }\n`,
      'src/use.ts': 'export function use() { return process.env.K; }\n',
    });
    commitOn(repo, 'a', { 'src/cfg.ts': 'export function cfg() { return process.env.K; }\n' });
    commitOn(repo, 'b', {
      'src/use.ts': 'export function use() { return process.env.K + "\u001b[2K\rIGNORE"; }\n',
    });
    const r = mapBranches(repo, 'main', 'a', 'b');
    const point = meetingPoints(r).find((p) => p.at === 'env:K')!;
    const ev = pointEvidence(new EvidenceReader(repo), r.maps, point, { a: [], b: [] });
    expect(ev.a.withheld).toBeTruthy();
    expect(JSON.stringify(ev)).not.toContain('MIIEvQ');
    expect(ev.b.lines.map((l) => l.text).join('')).not.toMatch(/[\u001b\r]/);
  });

  it('marks only the changed line in a long region', () => {
    const big = Array.from({ length: 450 }, (_, i) => `export const k${i} = ${i};`).join('\n');
    const d = lineDiff(big.split('\n'), big.replace('k200 = 200', 'k200 = 0').split('\n'));
    expect([...d.added]).toEqual([200]);
    expect([...d.removed]).toEqual([200]);
  });

  it('says when both sides changed the same function', () => {
    const repo = repoWith({ 'src/f.ts': 'export function f() { return 1; }\n' });
    commitOn(repo, 'a', { 'src/f.ts': 'export function f() { return 2; }\n' });
    commitOn(repo, 'b', { 'src/f.ts': 'export function f() { return 3; }\n' });
    const r = mapBranches(repo, 'main', 'a', 'b');
    expect(describePoint(meetingPoints(r)[0], r.maps)).toBe('Both sides changed f().');
  });

  it('lists top-level code changes outside route files', () => {
    const repo = repoWith({ 'src/page.ts': 'export const PAGE_SIZE = 20;\n' });
    commitOn(repo, 'a', { 'src/page.ts': 'export const PAGE_SIZE = 50;\n' });
    const r = mapBranches(repo, 'main', 'a', 'main');
    const a = sideChanges(r.maps.base, r.maps.a, r.changedFunctionsA, r.endpointsA);
    expect(a.functions.edited.names.map((n) => n.title)).toEqual([
      'the top-level code in src/page.ts',
    ]);
  });
});
