/**
 * Ask AI Service — DeepSeek with RAG context from Supabase.
 * Resource chats get the full transcript/text (or the best-matching passages
 * for long items) plus the user's note; general chats get passages from the
 * whole library via Postgres full-text search, recently finished items, topics and goals.
 * Persists conversation + messages to chat_conversations / chat_messages tables.
 */

import { supabase } from '../db/supabase.js';

const MAX_TOKENS = 900;
const MAX_HISTORY_MESSAGES = 12;
const MAX_MESSAGE_CHARS = 4000;

function getDeepSeekConfig() {
  const apiKey  = process.env.DEEPSEEK_API_KEY;
  const baseUrl = process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com';
  const model   = process.env.DEEPSEEK_MODEL    || 'deepseek-chat';
  return { apiKey, baseUrl, model };
}

async function callDeepSeek(systemPrompt, messages) {
  const { apiKey, baseUrl, model } = getDeepSeekConfig();

  if (!apiKey) {
    throw new Error('DEEPSEEK_API_KEY is not configured — add it to Vercel environment variables');
  }

  console.log(`[ask-service] calling DeepSeek model=${model}`);

  const payload = {
    model,
    max_tokens: MAX_TOKENS,
    messages: [
      { role: 'system', content: systemPrompt },
      ...messages.slice(-MAX_HISTORY_MESSAGES).map(m => ({
        role: m.role,
        content: String(m.content).slice(0, MAX_MESSAGE_CHARS),
      })),
    ],
  };

  let resp;
  try {
    resp = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(45_000),
    });
  } catch (fetchErr) {
    if (fetchErr.name === 'TimeoutError') {
      throw new Error('DeepSeek request timed out after 45s');
    }
    throw new Error(`DeepSeek network error: ${fetchErr.message}`);
  }

  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    if (resp.status === 401) throw new Error(`DeepSeek 401 Unauthorized — check DEEPSEEK_API_KEY`);
    if (resp.status === 404) throw new Error(`DeepSeek 404 — model "${model}" not found. Check DEEPSEEK_MODEL env var`);
    if (resp.status === 429) throw new Error(`DeepSeek 429 Rate limited`);
    throw new Error(`DeepSeek ${resp.status}: ${text.slice(0, 200)}`);
  }

  const data = await resp.json();
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== 'string') {
    throw new Error(`Unexpected DeepSeek response: ${JSON.stringify(data).slice(0, 200)}`);
  }
  return content.trim();
}

// ── Context retrieval ─────────────────────────────────────────

const FULL_TEXT_LIMIT = 40_000;   // whole resource fits in the prompt below this
const PASSAGE_LIMIT = 8;

function fmtTime(sec) {
  if (sec == null) return '';
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  const pad = n => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

function passageLabel(p) {
  return p.start_seconds != null ? `[${fmtTime(p.start_seconds)}] ` : '';
}

async function getTopTopics(userId, limit = 8) {
  try {
    const { data } = await supabase.rpc('get_topic_analytics', { p_user_id: userId });
    return (data ?? []).slice(0, limit).map(t => ({ topic: t.topic, count: Number(t.count) }));
  } catch (err) {
    console.warn('[ask-service] getTopTopics failed:', err.message);
    return [];
  }
}

async function getActiveGoals(userId) {
  try {
    const { data } = await supabase
      .from('goals')
      .select('title')
      .eq('user_id', userId)
      .eq('status', 'active')
      .limit(5);
    return data || [];
  } catch (err) {
    console.warn('[ask-service] getActiveGoals failed:', err.message);
    return [];
  }
}

async function getRecentlyConsumed(userId) {
  try {
    const { data } = await supabase
      .from('resources')
      .select('title, source_type, completed_at, user_note')
      .eq('user_id', userId)
      .is('deleted_at', null)
      .not('completed_at', 'is', null)
      .order('completed_at', { ascending: false })
      .limit(6);
    return data || [];
  } catch (err) {
    console.warn('[ask-service] getRecentlyConsumed failed:', err.message);
    return [];
  }
}

async function searchPassages(userId, query, resourceId = null, limit = PASSAGE_LIMIT) {
  const { data, error } = await supabase.rpc('search_resource_chunks', {
    p_user_id: userId,
    p_query: query,
    p_resource_id: resourceId,
    p_limit: limit,
  });
  if (error) throw error;
  return data ?? [];
}

/** Older keyword match over summaries — used if passage search is unavailable. */
async function getRelevantSummaries(userId, query, limit = 5) {
  try {
    const { data } = await supabase
      .from('resources')
      .select('title, source_type, ai_summary, user_note')
      .eq('user_id', userId)
      .eq('processing_status', 'ready')
      .is('deleted_at', null)
      .order('saved_at', { ascending: false })
      .limit(60);
    const words = query.toLowerCase().split(/\W+/).filter(w => w.length > 3);
    return (data ?? [])
      .map(r => {
        const text = `${r.title} ${r.ai_summary || ''} ${r.user_note || ''}`.toLowerCase();
        return { ...r, score: words.filter(w => text.includes(w)).length };
      })
      .filter(r => r.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  } catch (err) {
    console.warn('[ask-service] getRelevantSummaries failed:', err.message);
    return [];
  }
}

/**
 * Everything Ask AI needs about one resource: metadata, the user's note and
 * either the whole text (short items) or the passages that best match the question.
 */
async function getResourceContext(userId, resourceId, query) {
  const { data: r } = await supabase
    .from('resources')
    .select('id, user_id, title, url, source_type, creator_name, ai_summary, ai_key_takeaways, user_note, transcript, content_text, duration_seconds, completed_at')
    .eq('id', resourceId)
    .eq('user_id', userId)
    .is('deleted_at', null)
    .maybeSingle();
  if (!r) return null;

  let chunks = [];
  try {
    const { data } = await supabase
      .from('resource_chunks')
      .select('chunk_index, content, start_seconds')
      .eq('resource_id', r.id)
      .order('chunk_index', { ascending: true })
      .limit(400);
    chunks = data ?? [];
    if (!chunks.length && (r.transcript || r.content_text)) {
      // Saved before chunking existed — build passages now so search works next time.
      const { chunkStoredResource } = await import('./chunker.js');
      await chunkStoredResource(r);
      const { data: fresh } = await supabase
        .from('resource_chunks')
        .select('chunk_index, content, start_seconds')
        .eq('resource_id', r.id)
        .order('chunk_index', { ascending: true })
        .limit(400);
      chunks = fresh ?? [];
    }
  } catch (err) {
    console.warn('[ask-service] chunk load failed:', err.message);
  }

  const fullText = r.transcript || r.content_text || '';
  let content = '';
  let mode = 'summary';
  const totalChunkChars = chunks.reduce((n, c) => n + c.content.length, 0);

  if (chunks.length && totalChunkChars <= FULL_TEXT_LIMIT) {
    content = chunks.map(c => passageLabel(c) + c.content).join('\n');
    mode = 'full';
  } else if (chunks.length) {
    let hits = [];
    try { hits = await searchPassages(userId, query, r.id, PASSAGE_LIMIT); } catch (err) {
      console.warn('[ask-service] resource passage search failed:', err.message);
    }
    const picked = new Map();
    for (const c of chunks.slice(0, 2)) picked.set(c.chunk_index, c);       // opening for orientation
    for (const h of hits) picked.set(h.chunk_index, h);
    content = [...picked.values()]
      .sort((a, b) => a.chunk_index - b.chunk_index)
      .map(c => passageLabel(c) + c.content)
      .join('\n…\n');
    mode = 'passages';
  } else if (fullText) {
    content = fullText.slice(0, FULL_TEXT_LIMIT);
    mode = fullText.length <= FULL_TEXT_LIMIT ? 'full' : 'partial';
  }

  return { resource: r, content, mode };
}

// ── System prompt ─────────────────────────────────────────────

function buildSystemPrompt({ topTopics, activeGoals, passages, summaries, consumed, current, fallbackResource }) {
  const parts = [
    `You are the Ask AI assistant inside the user's personal Learning Engine, where they save videos, articles, newsletters and PDFs.

HOW TO ANSWER:
- Answer whatever the user asks: explain ideas, go deeper, compare, quiz them, give examples, or help apply it to their work.
- Use the CONTENT and PASSAGES below first. When you rely on them, name the source title; for videos include the [m:ss] timestamp of the passage.
- If the saved content doesn't cover the question, answer from your general knowledge and say so briefly (e.g. "This isn't covered in the video, but…"). Never claim something is in their content when it isn't.
- Never invent resources, notes, progress or quotes that are not shown below.
- Be clear and direct. Use short paragraphs or bullet lists; keep most answers under 250 words unless asked for more detail.`,
  ];

  if (current) {
    const r = current.resource;
    const takeaways = Array.isArray(r.ai_key_takeaways) && r.ai_key_takeaways.length
      ? `\nKey takeaways: ${r.ai_key_takeaways.join('; ')}` : '';
    const header = `\nCURRENT RESOURCE (the user is asking about this):
Title: ${r.title}
Type: ${r.source_type}${r.creator_name ? `\nBy: ${r.creator_name}` : ''}${r.url ? `\nURL: ${r.url}` : ''}${r.duration_seconds ? `\nLength: ${fmtTime(r.duration_seconds)}` : ''}
Status: ${r.completed_at ? 'finished' : 'not finished yet'}${r.ai_summary ? `\nSummary: ${r.ai_summary}` : ''}${takeaways}${r.user_note ? `\nUser's own notes: ${r.user_note.slice(0, 3000)}` : ''}`;
    const body = current.content
      ? `\n\nCONTENT (${current.mode === 'full' ? 'complete transcript/text' : current.mode === 'passages' ? 'passages most relevant to the question, in order' : 'beginning of the text'}):\n${current.content}`
      : '\n\n(No transcript or full text is available for this item — only the summary above.)';
    parts.push(header + body);
  } else if (fallbackResource) {
    parts.push(`\nCURRENT RESOURCE:
Title: ${fallbackResource.title}
Type: ${fallbackResource.type}${fallbackResource.summary ? `\nSummary: ${fallbackResource.summary}` : ''}${fallbackResource.url ? `\nURL: ${fallbackResource.url}` : ''}`);
  }

  if (passages.length) {
    parts.push(`\nPASSAGES FROM THEIR LIBRARY matching the question:\n${passages
      .map(p => `- "${p.title}" (${p.source_type}) ${passageLabel(p)}${p.content.slice(0, 900)}`)
      .join('\n')}`);
  } else if (summaries.length) {
    parts.push(`\nRELEVANT ITEMS IN THEIR LIBRARY:\n${summaries
      .map(r => `- ${r.title} [${r.source_type}]${r.ai_summary ? `: ${r.ai_summary.slice(0, 200)}` : ''}${r.user_note ? ` (their note: ${r.user_note.slice(0, 200)})` : ''}`)
      .join('\n')}`);
  }

  if (consumed.length) {
    parts.push(`\nRECENTLY FINISHED:\n${consumed
      .map(r => `- ${r.title} [${r.source_type}]${r.user_note ? ` — their note: ${r.user_note.slice(0, 200)}` : ''}`)
      .join('\n')}`);
  }

  if (topTopics.length) {
    parts.push(`\nMost-saved topics: ${topTopics.map(t => `${t.topic} (${t.count})`).join(', ')}`);
  }
  if (activeGoals.length) {
    parts.push(`\nActive learning goals: ${activeGoals.map(g => g.title).join('; ')}`);
  }

  return parts.join('\n');
}

// ── Conversation persistence ──────────────────────────────────

// True when the chat_conversations.resource_id migration has not been applied yet.
export function isMissingResourceColumn(error) {
  return /resource_id/.test(error?.message ?? '') && /column|schema cache/i.test(error?.message ?? '');
}

/**
 * Returns { id, created }. A conversation id that no longer exists (deleted on
 * another device) starts a fresh conversation instead of failing the insert.
 */
async function getOrCreateConversation(userId, convId, firstUserMessage, resourceId = null) {
  if (convId) {
    const { data: touched } = await supabase
      .from('chat_conversations')
      .update({ updated_at: new Date().toISOString() })
      .eq('id', convId)
      .eq('user_id', userId)
      .select('id');
    if (touched?.length) return { id: convId, created: false };
  }

  const title = firstUserMessage.slice(0, 80).trim() || 'New chat';
  const row = { user_id: userId, title };
  if (resourceId) row.resource_id = resourceId;
  let { data: conv, error } = await supabase.from('chat_conversations').insert(row).select('id').single();

  // Before the migration runs, save the chat without its item scope.
  if (error && resourceId && isMissingResourceColumn(error)) {
    delete row.resource_id;
    ({ data: conv, error } = await supabase.from('chat_conversations').insert(row).select('id').single());
  }

  if (error || !conv) throw new Error(error?.message ?? 'Failed to create conversation');
  return { id: conv.id, created: true };
}

// ── Main export ───────────────────────────────────────────────

/**
 * @param {string} userId
 * @param {Array<{role:string,content:string}>} messages
 * @param {string|null} conversationId - server-side UUID, null for new conversation
 * @param {object|null} resource  - optional current resource context
 * @returns {{ answer: string, conversation_id: string, source: string }}
 */
export async function askAI(userId, messages, conversationId = null, resource = null) {
  const lastUserMsg = [...messages].reverse().find(m => m.role === 'user');
  if (!lastUserMsg) throw new Error('No user message found');

  const query = lastUserMsg.content;
  // Follow-ups ("what about the second point?") need the previous question for retrieval.
  const userTurns = messages.filter(m => m.role === 'user').slice(-2).map(m => m.content);
  const retrievalQuery = userTurns.join(' ').slice(0, 1000);

  const resourceId = typeof resource?.id === 'string' && resource.id ? resource.id : null;

  const [topTopics, activeGoals, consumed, current] = await Promise.all([
    getTopTopics(userId),
    getActiveGoals(userId),
    getRecentlyConsumed(userId),
    resourceId ? getResourceContext(userId, resourceId, retrievalQuery).catch(err => {
      console.warn('[ask-service] resource context failed:', err.message);
      return null;
    }) : null,
  ]);

  // Library passages: always for general chats; for a resource chat only a few
  // cross-references so the answer can connect to other saved items.
  let passages = [];
  let summaries = [];
  try {
    passages = await searchPassages(userId, retrievalQuery, null, current ? 3 : 6);
    if (current) passages = passages.filter(p => p.resource_id !== current.resource.id);
  } catch (err) {
    console.warn('[ask-service] library passage search unavailable:', err.message);
    summaries = await getRelevantSummaries(userId, retrievalQuery);
  }

  const systemPrompt = buildSystemPrompt({
    topTopics, activeGoals, passages, summaries, consumed, current,
    fallbackResource: !current && resource ? resource : null,
  });

  // This throws with specific error if DeepSeek fails — caller gets real message
  const answer = await callDeepSeek(systemPrompt, messages);

  // Questions about an item are an engagement signal for recommendations.
  if (current) {
    supabase.from('activity_events').insert({
      user_id: userId,
      resource_id: current.resource.id,
      event_type: 'asked_ai',
      metadata: { question: query.slice(0, 200) },
    }).then(({ error }) => { if (error) console.warn('[ask-service] activity log failed:', error.message); });
  }

  // Persist conversation (best-effort — don't fail the user response)
  let finalConvId = conversationId;
  try {
    const conv = await getOrCreateConversation(userId, conversationId, query, current?.resource.id ?? null);
    finalConvId = conv.id;

    // If new conversation, save all prior messages first
    if (conv.created && messages.length > 1) {
      const priorMessages = messages.slice(0, -1);
      await supabase.from('chat_messages').insert(
        priorMessages.map(m => ({ conversation_id: finalConvId, role: m.role, content: m.content })),
      );
    }

    await supabase.from('chat_messages').insert([
      { conversation_id: finalConvId, role: 'user',      content: query  },
      { conversation_id: finalConvId, role: 'assistant', content: answer },
    ]);
  } catch (persistErr) {
    console.warn('[ask-service] persistence failed:', persistErr.message);
    // Answer is still returned even if DB persistence fails
  }

  return { answer, conversation_id: finalConvId, source: 'ai' };
}
