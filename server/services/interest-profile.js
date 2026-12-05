/**
 * Interest profile — what the user actually consumes, weighted above what they
 * merely saved or said they like.
 *
 * Engagement weight per resource (before recency decay):
 *   finished 5 · ≥50% progress or ≥10 min spent 3 · opened 0.8–2 (log of time)
 *   · saved only 0.5;  + note written 2;  + asked AI about it 1.5 (+0.5 per extra, max 2.5)
 * Recency decay: exp(-days / 21) from the last time the user touched the item.
 * Dismissed recommendations subtract from their topics.
 *
 * Declared interests (questionnaire topics, profile interests, sample-content
 * topics, trend keywords) form a second vector. The two are blended with
 *   declaredWeight = max(0.2, 1 − finishedCount / 10)
 * so a new user is steered by personalization and an active learner by behaviour.
 */
import { supabase } from '../db/supabase.js';

const DAY = 86_400_000;
const DECAY_DAYS = 21;
const LOOKBACK_DAYS = 90;

const GENERIC_TOKENS = new Set(['ai', 'the', 'and', 'of', 'for', 'in', 'to', 'a', 'with', 'on', 'how']);
const norm = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9+#]+/g, ' ').trim();

function normalizeVector(vec) {
  const max = Math.max(0, ...Object.values(vec));
  if (max <= 0) return {};
  const out = {};
  for (const [k, v] of Object.entries(vec)) if (v > 0) out[k] = Math.round((v / max) * 1000) / 1000;
  return out;
}

function topEntries(vec, n) {
  return Object.entries(vec).sort((a, b) => b[1] - a[1]).slice(0, n);
}

/** Similarity of two topic labels: 1 exact, 0.8 containment, otherwise token Jaccard. */
export function topicSimilarity(a, b) {
  const x = norm(a), y = norm(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.includes(y) || y.includes(x)) return 0.8;
  // Generic words ("AI", "and") would make every AI topic look related.
  const tokens = (v) => new Set(v.split(' ').filter(t => !GENERIC_TOKENS.has(t)));
  const xs = tokens(x), ys = tokens(y);
  const union = new Set([...xs, ...ys]).size;
  if (!union) return 0;
  return [...xs].filter(t => ys.has(t)).length / union;
}

/** Best weighted match of any candidate topic against a topic vector (0–1). */
export function matchTopics(topics, vector) {
  let best = 0;
  for (const t of topics || []) {
    for (const [k, w] of Object.entries(vector)) {
      const sim = topicSimilarity(t, k);
      if (sim >= 0.34) best = Math.max(best, sim * w);
    }
  }
  return best;
}

function engagementWeight(r, ev) {
  const minutes = (r.time_spent_seconds || 0) / 60;
  let base;
  if (r.completed_at) base = 5;
  else if ((r.progress || 0) >= 50 || minutes >= 10) base = 3;
  else if (r.last_opened_at || ev.opened) base = Math.min(2, 0.8 + 0.4 * Math.log2(1 + minutes));
  else base = 0.5;
  if (r.note) base += 2;
  if (ev.asked) base += Math.min(2.5, 1.5 + 0.5 * (ev.asked - 1));
  return base;
}

/**
 * Pure scoring step — no I/O, so it can be unit-tested.
 * @param {object} input
 * @param {Array} input.resources  [{id,title,source_type,topics,saved_at,completed_at,progress,time_spent_seconds,last_opened_at,note,ai_summary}]
 * @param {Array} input.events     [{resource_id,event_type,created_at}]
 * @param {Array} input.dismissed  [{title,topics,dismissed_at}]
 * @param {object} input.declared  {topics,interests,seedTopics,trendKeywords,formats}
 * @param {number} [input.now]
 */
export function scoreInterests({ resources = [], events = [], dismissed = [], declared = {}, now = Date.now() }) {
  const evByResource = {};
  for (const e of events) {
    if (!e.resource_id) continue;
    const s = (evByResource[e.resource_id] ||= { opened: 0, asked: 0, last: 0 });
    if (e.event_type === 'opened' || e.event_type === 'progressed') s.opened++;
    if (e.event_type === 'asked_ai') s.asked++;
    s.last = Math.max(s.last, Date.parse(e.created_at) || 0);
  }

  const behaviourRaw = {};
  const recentRaw = {};      // last 14 days only — for "emerging"
  const formatRaw = {};
  const engaged = [];

  for (const r of resources) {
    const ev = evByResource[r.id] || { opened: 0, asked: 0, last: 0 };
    const lastTouch = Math.max(
      Date.parse(r.completed_at) || 0, Date.parse(r.last_opened_at) || 0,
      Date.parse(r.note_updated_at) || 0, ev.last, Date.parse(r.saved_at) || 0,
    );
    const days = lastTouch ? Math.max(0, (now - lastTouch) / DAY) : LOOKBACK_DAYS;
    const weight = engagementWeight(r, ev) * Math.exp(-days / DECAY_DAYS);
    const topics = r.topics || [];
    for (const t of topics) {
      behaviourRaw[t] = (behaviourRaw[t] || 0) + weight;
      if (days <= 14) recentRaw[t] = (recentRaw[t] || 0) + weight;
    }
    const isEngaged = r.completed_at || r.last_opened_at || ev.opened || ev.asked || r.note;
    if (isEngaged) {
      formatRaw[r.source_type || 'article'] = (formatRaw[r.source_type || 'article'] || 0) + weight;
      engaged.push({ r, weight });
    }
  }

  for (const d of dismissed) {
    const days = Math.max(0, (now - (Date.parse(d.dismissed_at) || now)) / DAY);
    for (const t of d.topics || []) behaviourRaw[t] = (behaviourRaw[t] || 0) - Math.exp(-days / DECAY_DAYS);
  }
  const avoid = Object.entries(behaviourRaw).filter(([, v]) => v < 0).map(([k]) => k);
  const behaviour = normalizeVector(behaviourRaw);

  const declaredRaw = {};
  const add = (list, w) => { for (const t of list || []) if (t) declaredRaw[t] = Math.max(declaredRaw[t] || 0, w); };
  add(declared.topics, 1);
  add(declared.interests, 0.8);
  add(declared.seedTopics, 0.7);
  add(declared.trendKeywords, 0.6);
  const declaredVec = normalizeVector(declaredRaw);

  const finishedCount = resources.filter(r => r.completed_at).length;
  const declaredWeight = Object.keys(behaviour).length === 0 ? 1
    : Object.keys(declaredVec).length === 0 ? 0
    : Math.max(0.2, 1 - finishedCount / 10);

  const blendedRaw = {};
  for (const [k, v] of Object.entries(behaviour)) blendedRaw[k] = (blendedRaw[k] || 0) + (1 - declaredWeight) * v;
  for (const [k, v] of Object.entries(declaredVec)) blendedRaw[k] = (blendedRaw[k] || 0) + declaredWeight * v;
  const blended = normalizeVector(blendedRaw);

  // Format preference: behaviour first, questionnaire as a prior.
  const formatTotal = Object.values(formatRaw).reduce((a, b) => a + b, 0);
  const formats = {};
  for (const [k, v] of Object.entries(formatRaw)) formats[k] = formatTotal ? v / formatTotal : 0;
  for (const f of declared.formats || []) formats[f] = Math.max(formats[f] || 0, 0.35);

  const emerging = topEntries(recentRaw, 10)
    .filter(([k, v]) => v >= 0.5 * Math.max(behaviourRaw[k] || 0, 0.0001))
    .slice(0, 5)
    .map(([k]) => k);

  const gaps = Object.keys(declaredVec)
    .filter(t => matchTopics([t], behaviour) < 0.2)
    .slice(0, 8);

  const recentlyConsumed = resources
    .filter(r => r.completed_at)
    .sort((a, b) => String(b.completed_at).localeCompare(String(a.completed_at)))
    .slice(0, 5)
    .map(r => ({
      title: r.title,
      type: r.source_type,
      topics: (r.topics || []).slice(0, 3),
      summary: (r.ai_summary || '').slice(0, 180),
      note: (r.note || '').slice(0, 200),
    }));

  const mostEngaged = engaged
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 5)
    .map(({ r }) => ({ title: r.title, type: r.source_type, topics: (r.topics || []).slice(0, 3) }));

  return {
    behaviour,
    declared: declaredVec,
    blended,
    declaredWeight: Math.round(declaredWeight * 100) / 100,
    formats,
    avoid,
    emerging,
    gaps,
    recentlyConsumed,
    mostEngaged,
    finishedCount,
    trendKeywords: declared.trendKeywords || [],
  };
}

/** Loads the user's signals, scores them, and stores the summary on user_profiles. */
export async function buildInterestProfile(userId, { goalTopics = [] } = {}) {
  const since = new Date(Date.now() - LOOKBACK_DAYS * DAY).toISOString();
  const [resourcesRes, eventsRes, dismissedRes, profileRes, seedsRes] = await Promise.all([
    supabase.from('resources')
      .select('id, title, url, source_type, saved_at, completed_at, progress_percentage, time_spent_seconds, last_opened_at, user_note, user_note_updated_at, ai_summary, resource_topics(topics(name))')
      .eq('user_id', userId).eq('processing_status', 'ready').is('deleted_at', null)
      .order('saved_at', { ascending: false }).limit(300),
    supabase.from('activity_events')
      .select('resource_id, event_type, created_at')
      .eq('user_id', userId).gte('created_at', since)
      .in('event_type', ['opened', 'progressed', 'asked_ai'])
      .limit(2000),
    supabase.from('recommendations')
      .select('title, topics, dismissed_at')
      .eq('user_id', userId).eq('status', 'dismissed').gte('dismissed_at', since)
      .limit(100),
    supabase.from('user_profiles')
      .select('interests, preferred_content_types, learning_questionnaire')
      .eq('user_id', userId).maybeSingle(),
    supabase.from('profile_seeds')
      .select('kind, label, topics').eq('user_id', userId).limit(50),
  ]);

  const resources = (resourcesRes.data || []).map(r => ({
    id: r.id,
    title: r.title,
    url: r.url,
    source_type: r.source_type,
    topics: (r.resource_topics || []).map(x => x.topics?.name).filter(Boolean),
    saved_at: r.saved_at,
    completed_at: r.completed_at,
    progress: r.progress_percentage,
    time_spent_seconds: r.time_spent_seconds,
    last_opened_at: r.last_opened_at,
    note: r.user_note,
    note_updated_at: r.user_note_updated_at,
    ai_summary: r.ai_summary,
  }));

  // Only recommendations the user actively dismissed count against a topic;
  // ones replaced by a weekly refresh are also stored as dismissed, so require an explicit event.
  const { data: dismissEvents } = await supabase.from('activity_events')
    .select('metadata, created_at').eq('user_id', userId).eq('event_type', 'rec_dismissed').gte('created_at', since).limit(100);
  const explicitTitles = new Set((dismissEvents || []).map(e => e.metadata?.title).filter(Boolean));
  const dismissed = (dismissedRes.data || []).filter(d => explicitTitles.has(d.title));

  const profile = profileRes.data || {};
  const q = profile.learning_questionnaire || {};
  const seeds = seedsRes.data || [];
  const declared = {
    topics: [...goalTopics, ...(Array.isArray(q.topics) ? q.topics : [])],
    interests: Array.isArray(profile.interests) ? profile.interests : [],
    seedTopics: seeds.filter(s => s.kind !== 'trend_keyword').flatMap(s => s.topics || []),
    trendKeywords: seeds.filter(s => s.kind === 'trend_keyword').map(s => s.label),
    formats: Array.isArray(q.formats) ? q.formats : [],
  };

  const scored = scoreInterests({ resources, events: eventsRes.data || [], dismissed, declared });

  const prefs = profile.preferred_content_types && typeof profile.preferred_content_types === 'object'
    ? profile.preferred_content_types : {};
  await supabase.from('user_profiles').update({
    topic_strength: Object.fromEntries(topEntries(scored.behaviour, 15)),
    emerging_interests: scored.emerging,
    knowledge_gaps: scored.gaps,
    updated_at: new Date().toISOString(),
  }).eq('user_id', userId).then(({ error }) => {
    if (error) console.warn('[interest-profile] profile write failed:', error.message);
  });

  return {
    ...scored,
    learner: {
      industry: prefs.industry || '',
      learning_intent: prefs.learning_intent || '',
      level: q.level || null,
      outcome: q.outcome || null,
      depth: q.depth || null,
    },
    seeds: seeds.filter(s => s.kind !== 'trend_keyword').map(s => ({ label: s.label, topics: s.topics || [] })).slice(0, 8),
    libraryTitles: resources.map(r => r.title).filter(Boolean),
    libraryUrls: resources.map(r => r.url).filter(Boolean),
    dismissedTitles: (dismissedRes.data || []).map(d => d.title).filter(Boolean),
  };
}
