import { Router } from 'express';
import { supabase, getUserId } from '../db/supabase.js';
import { createError } from '../middleware/error.js';

const router = Router();

const PAGE_SIZE = 20;
const TYPE_TO_DB = { youtube: 'video', video: 'video', substack: 'newsletter', newsletter: 'newsletter', article: 'article', pdf: 'pdf' };

// GET /api/history?type=&q=&before=
// Consumed ("done") items, newest first, paged by completed_at cursor.
router.get('/', async (req, res, next) => {
  try {
    const userId = await getUserId(req);
    const { type, q, before } = req.query;

    let query = supabase
      .from('resources')
      .select('id, url, title, source_type, creator_name, thumbnail_url, duration_seconds, reading_time_minutes, completed_at, saved_at, last_opened_at, time_spent_seconds, user_note, ai_summary, resource_topics(topics(name))')
      .eq('user_id', userId)
      .is('deleted_at', null)
      .not('completed_at', 'is', null)
      .order('completed_at', { ascending: false })
      .limit(PAGE_SIZE + 1);

    if (type && type !== 'all' && TYPE_TO_DB[type]) query = query.eq('source_type', TYPE_TO_DB[type]);
    if (before) {
      if (Number.isNaN(Date.parse(before))) throw createError('before must be an ISO date', 400);
      query = query.lt('completed_at', before);
    }
    // PostgREST filter syntax treats , ( ) as separators — strip them from user text.
    const term = typeof q === 'string' ? q.replace(/[,()%*\\]/g, ' ').trim().slice(0, 80) : '';
    if (term) query = query.or(`title.ilike.%${term}%,user_note.ilike.%${term}%,creator_name.ilike.%${term}%`);

    const { data, error } = await query;
    if (error) throw createError(error.message, 500);

    const rows = data ?? [];
    const page = rows.slice(0, PAGE_SIZE);
    res.json({
      data: page.map(r => ({
        id: r.id,
        url: r.url,
        title: r.title ?? '',
        source_type: r.source_type,
        creator_name: r.creator_name ?? '',
        thumbnail: r.thumbnail_url ?? null,
        duration_seconds: r.duration_seconds,
        reading_time_minutes: r.reading_time_minutes,
        completed_at: r.completed_at,
        added_at: r.saved_at,
        last_opened_at: r.last_opened_at,
        time_spent_seconds: r.time_spent_seconds ?? 0,
        note: r.user_note ?? '',
        summary: r.ai_summary ?? '',
        topics: (r.resource_topics ?? []).map(x => x.topics?.name).filter(Boolean),
      })),
      next_before: rows.length > PAGE_SIZE ? page[page.length - 1].completed_at : null,
    });
  } catch (err) { next(err); }
});

export default router;
