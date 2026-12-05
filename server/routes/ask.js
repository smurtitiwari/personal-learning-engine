import { Router } from 'express';
import { getUserId } from '../db/supabase.js';
import { supabase } from '../db/supabase.js';
import { createError } from '../middleware/error.js';
import { askAI, isMissingResourceColumn } from '../services/ask-service.js';

const router = Router();

// POST /api/ask
router.post('/', async (req, res, next) => {
  try {
    const userId = await getUserId(req);
    const { messages, resource, conversation_id } = req.body;

    if (!Array.isArray(messages) || messages.length === 0) {
      throw createError('messages array is required', 400);
    }

    const result = await askAI(userId, messages, conversation_id ?? null, resource ?? null);
    res.json({ data: result });
  } catch (err) { next(err); }
});

const CONV_LIMIT = 30;
const CONV_COLS = 'id, title, created_at, updated_at';
const CONV_COLS_WITH_RESOURCE = `${CONV_COLS}, resource_id, resource:resources(id, title, source_type, creator_name, url, ai_summary)`;

// Runs a conversation select with the item join, falling back to the plain
// columns while the resource_id migration has not been applied.
async function selectConversations(build) {
  let result = await build(CONV_COLS_WITH_RESOURCE);
  if (result.error && isMissingResourceColumn(result.error)) result = await build(CONV_COLS);
  return result;
}

function toResourceContext(r) {
  if (!r) return null;
  return { id: r.id, title: r.title, type: r.source_type, by: r.creator_name ?? '', summary: r.ai_summary ?? '', url: r.url };
}

function mapConversation(c, extra = {}) {
  return {
    id: c.id,
    title: c.title,
    created_at: c.created_at,
    updated_at: c.updated_at,
    resource: toResourceContext(c.resource),
    ...extra,
  };
}

// GET /api/ask/conversations — newest first, with the last message as a preview
router.get('/conversations', async (req, res, next) => {
  try {
    const userId = await getUserId(req);
    const { data, error } = await selectConversations(cols => supabase
      .from('chat_conversations')
      .select(cols)
      .eq('user_id', userId)
      .order('updated_at', { ascending: false })
      .limit(CONV_LIMIT));

    if (error) throw createError(error.message, 500);
    const convs = data ?? [];

    // Latest message per conversation, for the list preview.
    const last = new Map();
    if (convs.length) {
      const { data: msgs } = await supabase
        .from('chat_messages')
        .select('conversation_id, role, content, created_at')
        .in('conversation_id', convs.map(c => c.id))
        .order('created_at', { ascending: false })
        .limit(convs.length * 4);
      for (const m of msgs ?? []) {
        if (!last.has(m.conversation_id)) last.set(m.conversation_id, m.content.slice(0, 120));
      }
    }

    res.json({
      data: convs.map(c => mapConversation(c, { preview: last.get(c.id) ?? null })),
      limit: CONV_LIMIT,
    });
  } catch (err) { next(err); }
});

// GET /api/ask/conversations/:id — one conversation with all its messages
router.get('/conversations/:id', async (req, res, next) => {
  try {
    const userId = await getUserId(req);
    const { data: conv, error } = await selectConversations(cols => supabase
      .from('chat_conversations')
      .select(cols)
      .eq('id', req.params.id)
      .eq('user_id', userId)
      .maybeSingle());

    if (error || !conv) throw createError('Conversation not found', 404);

    const { data: messages } = await supabase
      .from('chat_messages')
      .select('id, role, content, created_at')
      .eq('conversation_id', req.params.id)
      .order('created_at', { ascending: true });

    res.json({ data: mapConversation(conv, { messages: messages ?? [] }) });
  } catch (err) { next(err); }
});

// DELETE /api/ask/conversations/:id
router.delete('/conversations/:id', async (req, res, next) => {
  try {
    const userId = await getUserId(req);
    // Verify ownership
    const { data: conv } = await supabase
      .from('chat_conversations')
      .select('id')
      .eq('id', req.params.id)
      .eq('user_id', userId)
      .maybeSingle();
    if (!conv) throw createError('Conversation not found', 404);

    await supabase.from('chat_messages').delete().eq('conversation_id', req.params.id);
    await supabase.from('chat_conversations').delete().eq('id', req.params.id);
    res.json({ data: { id: req.params.id, deleted: true } });
  } catch (err) { next(err); }
});

export default router;
