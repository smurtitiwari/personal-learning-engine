import { Router } from 'express';
import { supabase, getUserId } from '../db/supabase.js';
import { createError } from '../middleware/error.js';
import { analyzeGoalLimited } from '../services/limited-ai.js';
import { extractContent, detectSourceType } from '../services/content-extractor.js';
import { processWithAI } from '../services/ai-processor.js';

const router = Router();

async function ensureProfile(userId) {
  const { data } = await supabase.from('user_profiles').select('*').eq('user_id', userId).single();
  if (data) return data;
  const { data: created } = await supabase.from('user_profiles').insert({ user_id: userId }).select().single();
  return created;
}

function cleanText(value, maxLength) {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

function cleanList(value, limit = 12) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map(item => cleanText(item, 60)).filter(Boolean))].slice(0, limit);
}

const LEVELS = ['beginner', 'intermediate', 'advanced'];
const OUTCOMES = ['job_skills', 'career_switch', 'build_project', 'curiosity'];
const FORMATS = ['video', 'article', 'newsletter', 'pdf'];
const DEPTHS = ['quick', 'balanced', 'deep'];

/** Whitelists the personalization questionnaire so arbitrary JSON never lands in the profile. */
function cleanQuestionnaire(q) {
  if (!q || typeof q !== 'object') return {};
  const pick = (v, allowed) => (allowed.includes(v) ? v : null);
  return {
    level: pick(q.level, LEVELS),
    outcome: pick(q.outcome, OUTCOMES),
    formats: Array.isArray(q.formats) ? [...new Set(q.formats.filter(f => FORMATS.includes(f)))] : [],
    depth: pick(q.depth, DEPTHS),
    topics: cleanList(q.topics, 15),
    completed_at: new Date().toISOString(),
  };
}

function profileMemory(profile) {
  const preferences = profile.preferred_content_types && typeof profile.preferred_content_types === 'object'
    ? profile.preferred_content_types
    : {};
  return {
    industry: cleanText(preferences.industry, 140),
    learning_intent: cleanText(preferences.learning_intent, 360),
    preferred_apps: cleanList(preferences.preferred_apps),
    learning_questionnaire: profile.learning_questionnaire && typeof profile.learning_questionnaire === 'object'
      ? profile.learning_questionnaire : {},
  };
}

// GET /api/profile
router.get('/', async (req, res, next) => {
  try {
    const userId = await getUserId(req);
    const profile = await ensureProfile(userId);

    // Enrich with live topic analytics
    const { data: topicData } = await supabase.rpc('get_topic_analytics', { p_user_id: userId });
    const topics = topicData ?? [];
    const topic_strength = Object.fromEntries(
      topics.slice(0, 10).map(t => [t.topic, Math.min(100, Math.round((Number(t.count) / 10) * 100))])
    );
    const knowledge_gaps = (profile.knowledge_gaps ?? []);

    res.json({
      data: {
        user_id: userId,
        about: profile.about ?? '',
        interests: profile.interests ?? [],
        preferred_content_types: profile.preferred_content_types ?? {},
        topic_strength,
        knowledge_gaps,
        emerging_interests: profile.emerging_interests ?? [],
        learning_frequency: profile.learning_frequency ?? { daily_avg_mins: 0, active_days_30d: 0 },
        ...profileMemory(profile),
        updated_at: profile.updated_at,
      },
    });
  } catch (err) { next(err); }
});

// PATCH /api/profile
router.patch('/', async (req, res, next) => {
  try {
    const userId = await getUserId(req);
    await ensureProfile(userId);
    const { about, interests, preferred_content_types, industry, learning_intent, preferred_apps, learning_questionnaire } = req.body;
    const updates = { updated_at: new Date().toISOString() };
    if (learning_questionnaire !== undefined) updates.learning_questionnaire = cleanQuestionnaire(learning_questionnaire);
    if (about !== undefined) updates.about = about;
    if (interests !== undefined) updates.interests = cleanList(interests);
    const previous = await ensureProfile(userId);
    const existingPrefs = previous.preferred_content_types && typeof previous.preferred_content_types === 'object'
      ? previous.preferred_content_types : {};
    if (preferred_content_types !== undefined || industry !== undefined || learning_intent !== undefined || preferred_apps !== undefined) {
      updates.preferred_content_types = {
        ...existingPrefs,
        ...(preferred_content_types && typeof preferred_content_types === 'object' ? preferred_content_types : {}),
        ...(industry !== undefined ? { industry: cleanText(industry, 140) } : {}),
        ...(learning_intent !== undefined ? { learning_intent: cleanText(learning_intent, 360) } : {}),
        ...(preferred_apps !== undefined ? { preferred_apps: cleanList(preferred_apps) } : {}),
      };
    }

    const { data, error } = await supabase
      .from('user_profiles')
      .update(updates)
      .eq('user_id', userId)
      .select().single();

    if (error) throw createError(error.message, 500);
    res.json({ data: { ...data, ...profileMemory(data) } });
  } catch (err) { next(err); }
});

// POST /api/profile/suggest-topics  { learning_intent, industry }
router.post('/suggest-topics', async (req, res, next) => {
  try {
    await getUserId(req);
    const intent = cleanText(req.body?.learning_intent, 360);
    if (!intent) throw createError('learning_intent is required', 400);
    const { topics } = await analyzeGoalLimited(intent, {
      industry: cleanText(req.body?.industry, 140),
      level: LEVELS.includes(req.body?.level) ? req.body.level : undefined,
    });
    res.json({ data: { topics } });
  } catch (err) { next(err); }
});

// ── Taste-profile seeds: sample content and trends to follow ──
// Seeds steer recommendations only; they never appear in the Library or History.

function mapSeed(s) {
  return {
    id: s.id, kind: s.kind, url: s.url, label: s.label,
    summary: s.ai_summary ?? '', topics: Array.isArray(s.topics) ? s.topics : [],
    status: s.processing_status, created_at: s.created_at,
  };
}

// GET /api/profile/seeds
router.get('/seeds', async (req, res, next) => {
  try {
    const userId = await getUserId(req);
    const { data, error } = await supabase.from('profile_seeds')
      .select('*').eq('user_id', userId).order('created_at', { ascending: false }).limit(50);
    if (error) throw createError(error.message, 500);
    res.json({ data: (data ?? []).map(mapSeed) });
  } catch (err) { next(err); }
});

// POST /api/profile/seeds  { kind, url?, label? }
router.post('/seeds', async (req, res, next) => {
  try {
    const userId = await getUserId(req);
    const kind = req.body?.kind;
    if (!['blog', 'video', 'trend_source', 'trend_keyword'].includes(kind)) throw createError('Invalid kind', 400);

    const { count } = await supabase.from('profile_seeds').select('id', { count: 'exact', head: true }).eq('user_id', userId);
    if ((count ?? 0) >= 50) throw createError('You can add up to 50 examples and trends', 400);

    if (kind === 'trend_keyword') {
      const label = cleanText(req.body?.label, 80);
      if (!label) throw createError('label is required', 400);
      const { data, error } = await supabase.from('profile_seeds')
        .insert({ user_id: userId, kind, label, topics: [label], processing_status: 'ready' })
        .select().single();
      if (error) throw createError(error.message, 500);
      return res.status(201).json({ data: mapSeed(data) });
    }

    const url = cleanText(req.body?.url, 2000);
    let parsed;
    try { parsed = new URL(url); } catch { throw createError('A valid URL is required', 400); }
    if (!['http:', 'https:'].includes(parsed.protocol)) throw createError('A valid URL is required', 400);

    // Analyze synchronously (same pattern as process-resource) so the user sees topics right away.
    let label = parsed.hostname.replace(/^www\./, '');
    let summary = null;
    let topics = [];
    let status = 'ready';
    try {
      const extracted = await extractContent(url, detectSourceType(url));
      const ai = await processWithAI(extracted, {});
      label = cleanText(ai?.title || extracted.title || label, 200);
      summary = ai?.ai_summary || extracted.description || null;
      topics = cleanList(ai?.topics ?? extracted.topics ?? [], 6);
    } catch (err) {
      console.warn('[profile/seeds] analysis failed:', err.message);
      status = 'failed';
    }

    const { data, error } = await supabase.from('profile_seeds')
      .insert({ user_id: userId, kind, url, label, ai_summary: summary, topics, processing_status: status })
      .select().single();
    if (error) throw createError(error.message, 500);
    res.status(201).json({ data: mapSeed(data) });
  } catch (err) { next(err); }
});

// DELETE /api/profile/seeds/:id
router.delete('/seeds/:id', async (req, res, next) => {
  try {
    const userId = await getUserId(req);
    const { data, error } = await supabase.from('profile_seeds')
      .delete().eq('id', req.params.id).eq('user_id', userId).select('id').maybeSingle();
    if (error || !data) throw createError('Not found', 404);
    res.json({ data: { id: data.id, deleted: true } });
  } catch (err) { next(err); }
});

export default router;
