import { Router } from 'express';
import { supabase, getUserId } from '../db/supabase.js';
import { createError } from '../middleware/error.js';
import { generateWeeklyRecommendations } from '../services/limited-ai.js';

const router = Router();

const WEEK = 7 * 24 * 60 * 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;
const CONSUMPTION_TRIGGER = 2;

/** Finishing things, writing notes or asking about content since the last batch means it's stale. */
async function consumptionSince(userId, sinceIso) {
  if (!sinceIso) return 0;
  const { count } = await supabase.from('activity_events')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId)
    .in('event_type', ['completed', 'note_added', 'asked_ai'])
    .gt('created_at', sinceIso);
  return count ?? 0;
}

function mapRec(r) {
  return {
    id: r.id,
    title: r.title,
    url: r.url ?? null,
    source_type: r.source_type ?? 'article',
    creator_name: r.creator_name ?? null,
    thumbnail: r.thumbnail_url ?? null,
    description: r.reason_detail ?? r.reason ?? r.description ?? '',
    topics: Array.isArray(r.topics) ? r.topics : [],
    score: Number(r.score ?? 0),
    reason: r.reason ?? '',
    reason_detail: r.reason_detail ?? '',
    score_breakdown: r.score_breakdown ?? {},
    generated_at: r.generated_at ?? r.created_at,
  };
}

// GET /api/recommendations
router.get('/', async (req, res, next) => {
  try {
    const userId = await getUserId(req);
    const { goal_id } = req.query;

    let query = supabase
      .from('recommendations')
      .select('*')
      .eq('user_id', userId)
      .eq('status', 'active')
      .order('score', { ascending: false })
      .limit(12);

    if (goal_id) {
      query = query.eq('goal_id', goal_id);
    } else {
      query = query.is('goal_id', null);
    }

    const { data: recs, error } = await query;
    if (error) throw createError(error.message, 500);

    const newestIso = recs?.reduce((m, r) => (r.generated_at > m ? r.generated_at : m), '') || null;
    const newest = newestIso ? new Date(newestIso).getTime() : 0;
    const weeklyRefreshDue = Date.now() - newest >= WEEK;
    // Refresh early (at most daily) once the user has consumed enough new things.
    const consumptionDue = !weeklyRefreshDue && Date.now() - newest >= DAY
      && (await consumptionSince(userId, newestIso)) >= CONSUMPTION_TRIGGER;
    // Older goal records were topic-only. Regenerate them once as concrete
    // resource suggestions so the goal page can show a type, destination and cover.
    const needsResourceUpgrade = Boolean(goal_id && recs?.some(rec => !rec.url));

    // Generate at most once per week; all page loads reuse the stored set.
    if (!recs?.length || weeklyRefreshDue || consumptionDue || needsResourceUpgrade) {
      try {
        await generateWeeklyRecommendations(userId, goal_id || null);
      } catch (genErr) {
        console.warn('[recommendations] auto-generate failed:', genErr.message);
        return res.json({ data: (recs ?? []).map(mapRec) });
      }
      // Fetch newly generated
      const { data: fresh } = await query;
      return res.json({ data: (fresh ?? []).map(mapRec) });
    }

    res.json({ data: recs.map(mapRec) });
  } catch (err) { next(err); }
});

// POST /api/recommendations/refresh
router.post('/refresh', async (req, res, next) => {
  try {
    const userId = await getUserId(req);
    const { goal_id, force } = req.body ?? {};
    let existingQuery = supabase.from('recommendations').select('*')
      .eq('user_id', userId).eq('status', 'active')
      .order('generated_at', { ascending: false }).limit(12);
    existingQuery = goal_id ? existingQuery.eq('goal_id', goal_id) : existingQuery.is('goal_id', null);
    const { data: existing } = await existingQuery;
    const newest = existing?.[0]?.generated_at ? new Date(existing[0].generated_at).getTime() : 0;
    // `force` (after saving personalization) skips the weekly gate but not a 1-minute debounce.
    const minGap = force ? 60 * 1000 : WEEK;
    if (existing?.length && Date.now() - newest < minGap) {
      return res.json({ data: existing.map(mapRec), next_refresh_at: new Date(newest + WEEK).toISOString() });
    }
    try {
      await generateWeeklyRecommendations(userId, goal_id || null);
    } catch (fnErr) {
      throw createError(`Refresh failed: ${fnErr.message}`, 500);
    }

    let freshQuery = supabase
      .from('recommendations')
      .select('*')
      .eq('user_id', userId)
      .eq('status', 'active')
      .order('score', { ascending: false })
      .limit(12);
    freshQuery = goal_id ? freshQuery.eq('goal_id', goal_id) : freshQuery.is('goal_id', null);
    const { data: recs } = await freshQuery;

    res.json({ data: (recs ?? []).map(mapRec) });
  } catch (err) { next(err); }
});

// POST /api/recommendations/:id/dismiss
router.post('/:id/dismiss', async (req, res, next) => {
  try {
    const userId = await getUserId(req);
    const { data, error } = await supabase
      .from('recommendations')
      .update({ status: 'dismissed', dismissed_at: new Date().toISOString() })
      .eq('id', req.params.id)
      .eq('user_id', userId)
      .select().single();

    if (error || !data) throw createError('Recommendation not found', 404);
    // An explicit "not for me" counts against these topics in the interest profile.
    await supabase.from('activity_events').insert({
      user_id: userId,
      event_type: 'rec_dismissed',
      metadata: { title: data.title, topics: data.topics ?? [] },
    });
    res.json({ data: { id: data.id, dismissed: true } });
  } catch (err) { next(err); }
});

export default router;
