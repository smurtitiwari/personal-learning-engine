// Run with: node --test   (supabase client is never called by the pure functions)
process.env.SUPABASE_URL ||= 'http://localhost';
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test';

import { test } from 'node:test';
import assert from 'node:assert/strict';

const { scoreInterests, matchTopics, topicSimilarity } = await import('../server/services/interest-profile.js');
const { rankCandidates } = await import('../server/services/limited-ai.js');

const NOW = Date.parse('2026-12-05T12:00:00Z');
const daysAgo = (d) => new Date(NOW - d * 86_400_000).toISOString();

test('finished content outweighs saved-only content', () => {
  const p = scoreInterests({
    now: NOW,
    resources: [
      { id: 'a', topics: ['AI evaluation'], saved_at: daysAgo(3), completed_at: daysAgo(1) },
      { id: 'b', topics: ['Design systems'], saved_at: daysAgo(1) },
      { id: 'c', topics: ['Design systems'], saved_at: daysAgo(1) },
    ],
  });
  assert.equal(p.behaviour['AI evaluation'], 1);
  assert.ok(p.behaviour['Design systems'] < 0.3);
});

test('recency decay favours recent engagement', () => {
  const p = scoreInterests({
    now: NOW,
    resources: [
      { id: 'old', topics: ['Old topic'], saved_at: daysAgo(80), completed_at: daysAgo(60) },
      { id: 'new', topics: ['New topic'], saved_at: daysAgo(3), completed_at: daysAgo(2) },
    ],
  });
  assert.ok(p.behaviour['New topic'] > p.behaviour['Old topic'] * 5);
  assert.deepEqual(p.emerging, ['New topic']);
});

test('notes and Ask AI questions add engagement', () => {
  const p = scoreInterests({
    now: NOW,
    resources: [
      { id: 'n', topics: ['Noted'], saved_at: daysAgo(1), last_opened_at: daysAgo(1), note: 'my thoughts' },
      { id: 'q', topics: ['Asked'], saved_at: daysAgo(1), last_opened_at: daysAgo(1) },
      { id: 'o', topics: ['Opened'], saved_at: daysAgo(1), last_opened_at: daysAgo(1) },
    ],
    events: [{ resource_id: 'q', event_type: 'asked_ai', created_at: daysAgo(1) }],
  });
  assert.ok(p.behaviour.Noted > p.behaviour.Opened);
  assert.ok(p.behaviour.Asked > p.behaviour.Opened);
});

test('dismissed recommendations push topics into avoid', () => {
  const p = scoreInterests({
    now: NOW,
    resources: [{ id: 'a', topics: ['Crypto'], saved_at: daysAgo(80) }],
    dismissed: [{ title: 'x', topics: ['Crypto'], dismissed_at: daysAgo(1) }, { title: 'y', topics: ['Crypto'], dismissed_at: daysAgo(1) }],
  });
  assert.deepEqual(p.avoid, ['Crypto']);
  assert.equal(p.behaviour.Crypto, undefined);
});

test('declared weight shifts from personalization to behaviour as you finish more', () => {
  const declared = { topics: ['Stated'] };
  const cold = scoreInterests({ now: NOW, resources: [], declared });
  assert.equal(cold.declaredWeight, 1);
  const finished = Array.from({ length: 12 }, (_, i) => ({ id: `r${i}`, topics: ['Watched'], saved_at: daysAgo(2), completed_at: daysAgo(1) }));
  const active = scoreInterests({ now: NOW, resources: finished, declared });
  assert.equal(active.declaredWeight, 0.2);
  assert.ok(active.blended.Watched > active.blended.Stated);
});

test('topic matching is fuzzy but not loose', () => {
  assert.equal(topicSimilarity('AI agents', 'ai agents'), 1);
  assert.ok(topicSimilarity('AI agents', 'Building AI agents') >= 0.8);
  assert.ok(topicSimilarity('AI agents', 'Pottery') === 0);
  assert.ok(matchTopics(['LLM evaluation'], { 'AI evaluation': 1 }) > 0);
  assert.equal(topicSimilarity('AI agents', 'AI UX'), 0);
});

test('rankCandidates excludes library/dismissed titles, avoid topics, and caps per topic', () => {
  const profile = {
    behaviour: { Evals: 1 }, declared: { Agents: 1 }, declaredWeight: 0.2,
    formats: { video: 0.8, article: 0.2 }, trendKeywords: [], avoid: ['Crypto'],
    libraryTitles: ['Already saved'], dismissedTitles: ['Rejected'],
  };
  const c = (title, topics, isVideo = false) => ({ title, topics, isVideo });
  const ranked = rankCandidates([
    c('Already saved', ['Evals']), c('Rejected', ['Evals']), c('Coins', ['Crypto']),
    c('E1', ['Evals'], true), c('E2', ['Evals']), c('E3', ['Evals']), c('A1', ['Agents']),
  ], profile);
  assert.deepEqual(ranked.map(r => r.title), ['E1', 'E2', 'A1']);
  assert.ok(ranked[0].breakdown.behaviour === 1);
});
