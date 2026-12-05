import { Router } from 'express';
import { supabase, getUserId } from '../db/supabase.js';
import { createError } from '../middleware/error.js';

const router = Router();

// Attach topics to a resource
async function withTopics(resource) {
  const { data: rows } = await supabase
    .from('resource_topics')
    .select('topics(name)')
    .eq('resource_id', resource.id);
  return {
    ...resource,
    topics: (rows ?? []).map(r => r.topics?.name).filter(Boolean),
  };
}

function mapResource(r, topics = []) {
  return {
    id: r.id,
    _id: r.id,
    type: r.source_type,
    by: r.creator_name ?? '',
    title: r.title ?? '',
    meta: r.duration_seconds
      ? `${Math.round(r.duration_seconds / 60)} min`
      : r.reading_time_minutes
      ? `${r.reading_time_minutes} min read`
      : r.page_count
      ? `${r.page_count} pages`
      : '',
    date: r.saved_at ? `Saved ${new Date(r.saved_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}` : '',
    topics,
    url: r.url,
    thumbnail: r.thumbnail_url ?? null,
    summary: r.ai_summary ?? r.content_text?.slice(0, 300) ?? '',
    ai_summary: r.ai_summary ?? null,
    description: r.ai_summary ?? null,
    covers: Array.isArray(r.ai_key_takeaways) ? r.ai_key_takeaways : [],
    status: r.processing_status,
    progress: r.progress_percentage ?? 0,
    source: r.source ?? '',
    source_type: r.source_type,
    creator_name: r.creator_name ?? '',
    added_at: r.saved_at,
    completed_at: r.completed_at ?? null,
    last_opened_at: r.last_opened_at ?? null,
    time_spent_seconds: r.time_spent_seconds ?? 0,
    note: r.user_note ?? '',
    note_updated_at: r.user_note_updated_at ?? null,
    updated_at: r.updated_at,
  };
}

// Library listing never needs the full extracted text or transcript.
const LIST_COLUMNS = [
  'id', 'url', 'title', 'source', 'source_type', 'creator_name', 'thumbnail_url',
  'duration_seconds', 'reading_time_minutes', 'page_count', 'saved_at', 'ai_summary',
  'ai_key_takeaways', 'processing_status', 'progress_percentage', 'completed_at',
  'last_opened_at', 'time_spent_seconds', 'user_note', 'user_note_updated_at', 'updated_at',
].join(', ');

// GET /api/resources
router.get('/', async (req, res, next) => {
  try {
    const userId = await getUserId(req);
    const { type, topic, search, limit = 50 } = req.query;

    let query = supabase
      .from('resources')
      .select(LIST_COLUMNS)
      .eq('user_id', userId)
      .is('deleted_at', null)
      .order('saved_at', { ascending: false })
      .limit(Number(limit));

    if (type && type !== 'all') query = query.eq('source_type', type === 'youtube' ? 'video' : type);
    if (search) query = query.ilike('title', `%${search}%`);

    const { data: resources, error } = await query;
    if (error) throw createError(error.message, 500);

    // Fetch all topics for these resources in one query
    const ids = (resources ?? []).map(r => r.id);
    let topicMap = {};
    if (ids.length > 0) {
      const { data: topicRows } = await supabase
        .from('resource_topics')
        .select('resource_id, topics(name)')
        .in('resource_id', ids);
      for (const row of topicRows ?? []) {
        if (!topicMap[row.resource_id]) topicMap[row.resource_id] = [];
        if (row.topics?.name) topicMap[row.resource_id].push(row.topics.name);
      }
    }

    // Filter by topic if requested
    let filtered = resources ?? [];
    if (topic && topic !== 'all') {
      filtered = filtered.filter(r => (topicMap[r.id] ?? []).includes(topic));
    }

    const mapped = filtered.map(r => mapResource(r, topicMap[r.id] ?? []));
    res.json({ data: mapped });
  } catch (err) { next(err); }
});

// GET /api/resources/:id
router.get('/:id', async (req, res, next) => {
  try {
    const userId = await getUserId(req);
    const { data: resource, error } = await supabase
      .from('resources')
      .select('*')
      .eq('id', req.params.id)
      .eq('user_id', userId)
      .is('deleted_at', null)
      .single();

    if (error || !resource) throw createError('Resource not found', 404);

    const withT = await withTopics(resource);
    const mapped = mapResource(withT, withT.topics);

    // Find related resources by shared topics
    let related = [];
    if (withT.topics.length > 0) {
      const { data: topicRows } = await supabase
        .from('topics')
        .select('id')
        .in('name', withT.topics);
      const topicIds = (topicRows ?? []).map(t => t.id);

      if (topicIds.length > 0) {
        const { data: relRows } = await supabase
          .from('resource_topics')
          .select('resource_id, resources!inner(id, title, source_type, creator_name, saved_at, ai_summary, thumbnail_url, user_id, deleted_at, processing_status)')
          .in('topic_id', topicIds)
          .neq('resource_id', req.params.id)
          .eq('resources.user_id', userId)
          .is('resources.deleted_at', null)
          .limit(8);

        const seen = new Set();
        related = (relRows ?? [])
          .map(r => r.resources)
          .filter(r => r && !seen.has(r.id) && seen.add(r.id))
          .slice(0, 4)
          .map(r => mapResource(r));
      }
    }

    res.json({ data: { ...mapped, related } });
  } catch (err) { next(err); }
});

// POST /api/resources
router.post('/', async (req, res, next) => {
  try {
    const userId = await getUserId(req);
    const { url } = req.body;
    if (!url) throw createError('URL is required', 400);

    // Normalize URL
    const normalizedUrl = url.trim().replace(/\/$/, '');
    try { new URL(normalizedUrl); } catch { throw createError('Invalid URL', 400); }

    // Check for duplicate
    const { data: existing } = await supabase
      .from('resources')
      .select('id, processing_status')
      .eq('user_id', userId)
      .eq('url', normalizedUrl)
      .is('deleted_at', null)
      .single();

    if (existing) {
      return res.json({ data: { id: existing.id, status: existing.processing_status }, duplicate: true });
    }

    // Create resource
    const { data: resource, error } = await supabase
      .from('resources')
      .insert({
        user_id: userId,
        url: normalizedUrl,
        processing_status: 'processing',
      })
      .select()
      .single();

    if (error || !resource) throw createError(error?.message ?? 'Failed to create resource', 500);

    // Respond immediately so the client can start polling
    res.status(201).json({
      data: {
        id: resource.id,
        status: resource.processing_status,
        source_type: resource.source_type,
      },
    });

    // Trigger processing as a separate Vercel invocation (fire-and-forget HTTP call).
    // Each request on Vercel is an independent function instance, so this one runs
    // to completion on its own — the current function can exit safely.
    const proto = req.headers['x-forwarded-proto'] || 'http';
    const host  = req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3001';
    const baseUrl = `${proto}://${host}`;
    const INTERNAL_SECRET = process.env.INTERNAL_SECRET || 'learning-engine-internal';

    fetch(`${baseUrl}/api/process-resource`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-secret': INTERNAL_SECRET,
      },
      body: JSON.stringify({ resource_id: resource.id }),
    }).catch(err => console.error('[resources] failed to trigger processor:', err.message));
    // intentionally NOT awaited
  } catch (err) { next(err); }
});

// PATCH /api/resources/:id/progress
router.patch('/:id/progress', async (req, res, next) => {
  try {
    const userId = await getUserId(req);
    const { progress_percentage } = req.body;
    if (progress_percentage == null) throw createError('progress_percentage is required', 400);

    const { data, error } = await supabase
      .from('resources')
      .update({ progress_percentage: Math.min(100, Math.max(0, Number(progress_percentage))) })
      .eq('id', req.params.id)
      .eq('user_id', userId)
      .select()
      .single();

    if (error || !data) throw createError('Resource not found', 404);
    res.json({ data: { id: data.id, progress_percentage: data.progress_percentage } });
  } catch (err) { next(err); }
});

// POST /api/resources/:id/complete
router.post('/:id/complete', async (req, res, next) => {
  try {
    const userId = await getUserId(req);
    const { data, error } = await supabase
      .from('resources')
      .update({ progress_percentage: 100, completed_at: new Date().toISOString() })
      .eq('id', req.params.id)
      .eq('user_id', userId)
      .select()
      .single();

    if (error || !data) throw createError('Resource not found', 404);

    await supabase.from('activity_events').insert({
      user_id: userId,
      resource_id: req.params.id,
      event_type: 'completed',
      progress_percentage: 100,
    });

    res.json({ data: { id: data.id, completed_at: data.completed_at } });
  } catch (err) { next(err); }
});

// DELETE /api/resources/:id/complete — undo "mark as done"
router.delete('/:id/complete', async (req, res, next) => {
  try {
    const userId = await getUserId(req);
    const { data, error } = await supabase
      .from('resources')
      .update({ completed_at: null, progress_percentage: 0 })
      .eq('id', req.params.id)
      .eq('user_id', userId)
      .select('id')
      .single();

    if (error || !data) throw createError('Resource not found', 404);

    await supabase.from('activity_events').insert({
      user_id: userId,
      resource_id: req.params.id,
      event_type: 'marked_unconsumed',
    });

    res.json({ data: { id: data.id, completed_at: null } });
  } catch (err) { next(err); }
});

// PUT /api/resources/:id/note — one free-text note per resource; empty clears it
router.put('/:id/note', async (req, res, next) => {
  try {
    const userId = await getUserId(req);
    const raw = req.body?.note;
    if (raw != null && typeof raw !== 'string') throw createError('note must be a string', 400);
    const note = (raw ?? '').trim().slice(0, 20000);

    const { data: existing } = await supabase
      .from('resources')
      .select('id, user_note')
      .eq('id', req.params.id)
      .eq('user_id', userId)
      .is('deleted_at', null)
      .single();
    if (!existing) throw createError('Resource not found', 404);

    const now = new Date().toISOString();
    const { data, error } = await supabase
      .from('resources')
      .update({ user_note: note || null, user_note_updated_at: note ? now : null })
      .eq('id', req.params.id)
      .eq('user_id', userId)
      .select('id, user_note, user_note_updated_at')
      .single();
    if (error || !data) throw createError(error?.message ?? 'Failed to save note', 500);

    // Writing a note is a strong engagement signal; log it once per note.
    if (note && !existing.user_note) {
      await supabase.from('activity_events').insert({
        user_id: userId,
        resource_id: req.params.id,
        event_type: 'note_added',
      });
    }

    res.json({ data: { id: data.id, note: data.user_note ?? '', note_updated_at: data.user_note_updated_at } });
  } catch (err) { next(err); }
});

// POST /api/resources/:id/retry  — re-trigger processing for a failed/stuck resource
router.post('/:id/retry', async (req, res, next) => {
  try {
    const userId = await getUserId(req);

    const { data: resource, error } = await supabase
      .from('resources')
      .select('id, processing_status')
      .eq('id', req.params.id)
      .eq('user_id', userId)
      .is('deleted_at', null)
      .single();

    if (error || !resource) throw createError('Resource not found', 404);
    if (resource.processing_status === 'processing') {
      return res.json({ data: { id: resource.id, status: 'processing', message: 'Already processing' } });
    }

    // Reset to processing
    const { error: resetErr } = await supabase
      .from('resources')
      .update({ processing_status: 'processing', processing_error: null })
      .eq('id', req.params.id);

    if (resetErr) throw createError(resetErr.message, 500);

    // Fire background processor
    const proto   = req.headers['x-forwarded-proto'] || 'http';
    const host    = req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3001';
    const secret  = process.env.INTERNAL_SECRET || 'learning-engine-internal';
    fetch(`${proto}://${host}/api/process-resource`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-internal-secret': secret },
      body: JSON.stringify({ resource_id: req.params.id }),
    }).catch(err => console.error('[resources] retry trigger failed:', err.message));

    res.json({ data: { id: req.params.id, status: 'processing' } });
  } catch (err) { next(err); }
});

// DELETE /api/resources/:id
router.delete('/:id', async (req, res, next) => {
  try {
    const userId = await getUserId(req);
    const { data, error } = await supabase
      .from('resources')
      .update({ deleted_at: new Date().toISOString() })
      .eq('id', req.params.id)
      .eq('user_id', userId)
      .select()
      .single();

    if (error || !data) throw createError('Resource not found', 404);
    res.json({ data: { id: data.id, deleted: true } });
  } catch (err) { next(err); }
});

export default router;
