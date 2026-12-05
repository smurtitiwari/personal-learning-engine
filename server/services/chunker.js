/**
 * Splits resource text into overlapping passages and stores them in
 * resource_chunks, which Ask AI searches with Postgres full-text search.
 */
import { supabase } from '../db/supabase.js';

const TARGET_CHARS = 1200;
const OVERLAP_CHARS = 150;
const MAX_CHUNKS = 400;

/** Transcript segments [{text, start}] → passages that keep their start time. */
function chunkSegments(segments) {
  const chunks = [];
  let buf = [];
  let len = 0;
  for (const seg of segments) {
    const text = String(seg.text || '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    buf.push({ text, start: seg.start });
    len += text.length + 1;
    if (len >= TARGET_CHARS) {
      chunks.push({ content: buf.map(s => s.text).join(' '), start_seconds: buf[0].start ?? null });
      // Carry the tail forward so an idea split across the boundary stays searchable.
      const tail = [];
      let tailLen = 0;
      for (let i = buf.length - 1; i >= 0 && tailLen < OVERLAP_CHARS; i--) {
        tail.unshift(buf[i]);
        tailLen += buf[i].text.length + 1;
      }
      buf = tail;
      len = tailLen;
    }
  }
  if (buf.length && (chunks.length === 0 || len > OVERLAP_CHARS)) {
    chunks.push({ content: buf.map(s => s.text).join(' '), start_seconds: buf[0].start ?? null });
  }
  return chunks;
}

/** Plain text → passages that end on sentence boundaries where possible. */
function chunkText(text) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  const chunks = [];
  let pos = 0;
  while (pos < clean.length) {
    let end = Math.min(clean.length, pos + TARGET_CHARS);
    if (end < clean.length) {
      const window = clean.slice(pos + TARGET_CHARS * 0.6, end);
      const lastStop = Math.max(window.lastIndexOf('. '), window.lastIndexOf('? '), window.lastIndexOf('! '));
      if (lastStop >= 0) end = pos + Math.floor(TARGET_CHARS * 0.6) + lastStop + 1;
    }
    chunks.push({ content: clean.slice(pos, end).trim(), start_seconds: null });
    if (end >= clean.length) break;
    pos = Math.max(end - OVERLAP_CHARS, pos + 1);
  }
  return chunks.filter(c => c.content);
}

export function buildChunks({ segments, text }) {
  const chunks = Array.isArray(segments) && segments.length ? chunkSegments(segments) : chunkText(text);
  return chunks.slice(0, MAX_CHUNKS);
}

export async function saveChunks(userId, resourceId, chunks) {
  await supabase.from('resource_chunks').delete().eq('resource_id', resourceId);
  const rows = chunks.map((c, i) => ({
    user_id: userId,
    resource_id: resourceId,
    chunk_index: i,
    content: c.content,
    start_seconds: c.start_seconds,
  }));
  for (let i = 0; i < rows.length; i += 100) {
    const { error } = await supabase.from('resource_chunks').insert(rows.slice(i, i + 100));
    if (error) throw error;
  }
  return rows.length;
}

/** Chunks a stored resource from its saved transcript/text (used lazily and by the backfill). */
export async function chunkStoredResource(resource) {
  const text = resource.transcript || resource.content_text || '';
  if (!text.trim()) return 0;
  return saveChunks(resource.user_id, resource.id, buildChunks({ text }));
}
