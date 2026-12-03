import { describe, expect, it } from 'vitest';
import { namedEndpoints, summarize, symbolNames, type CaseResult } from '../eval/meet';

const row = (over: Partial<CaseResult>): CaseResult => ({
  id: 'x',
  type: 'runtime',
  label: 'conflict',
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
  ms: 1,
  ...over,
});

describe('meeting-point evaluation', () => {
  it('reads endpoints named in an intent', () => {
    expect(
      namedEndpoints('Add GET /api/tags/:tag with its count. Also POST /api/user/password.'),
    ).toEqual(['GET /api/tags/:tag', 'POST /api/user/password']);
  });

  it('reads identifiers from involved symbols, case-insensitively', () => {
    expect([
      ...symbolNames(['process.env.JWT_SECRET', 'Article.body', 'articlesListPrisma']),
    ]).toEqual(['jwt_secret', 'article', 'body', 'articleslistprisma']);
  });

  it('scores detection by link strength and only counts cases merge-check passes', () => {
    const s = summarize([
      row({ id: 'c1', strongest: 'data', anyLink: true, hitRank: 1 }),
      row({ id: 'c2', strongest: 'module', anyLink: true, hitRank: 3 }),
      row({ id: 'n1', label: 'no_conflict', type: 'negative', strongest: 'helper', anyLink: true }),
      row({ id: 'n2', label: 'no_conflict', type: 'negative' }),
      row({ id: 'b1', type: 'build', strongest: 'direct', anyLink: true }),
    ]);
    expect(s.afterMergeCheck).toBe(4);
    expect(s.detection['direct+data']).toMatchObject({ tp: 1, fn: 1, fp: 0, tn: 2 });
    expect(s.detection['any link']).toMatchObject({ tp: 2, fn: 0, fp: 1, tn: 1 });
    expect(s.localization).toMatchObject({ hitAt1: '50%', hitAt3: '100%', mrr: 0.67 });
    expect(s.gating.helper).toEqual({ skipped: 2, conflictsLost: ['c2'] });
  });
});
