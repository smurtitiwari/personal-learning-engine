/**
 * One-off: build Ask AI passages for resources saved before resource_chunks existed.
 * Re-fetches YouTube transcripts (with timestamps) where possible.
 *
 *   node server/scripts/backfill-chunks.js
 */
import 'dotenv/config';
import { supabase } from '../db/supabase.js';
import { buildChunks, saveChunks } from '../services/chunker.js';
import { extractContent, detectSourceType } from '../services/content-extractor.js';

const { data: resources, error } = await supabase
  .from('resources')
  .select('id, user_id, url, source_type, transcript, content_text')
  .eq('processing_status', 'ready')
  .is('deleted_at', null);
if (error) throw error;

const { data: chunked } = await supabase.from('resource_chunks').select('resource_id').eq('chunk_index', 0);
const done = new Set((chunked ?? []).map(r => r.resource_id));

let ok = 0;
for (const r of resources) {
  if (done.has(r.id)) continue;
  try {
    let segments = null;
    let text = r.transcript || r.content_text || '';
    if (r.source_type === 'video') {
      const extracted = await extractContent(r.url, detectSourceType(r.url));
      if (extracted.transcript_segments?.length) {
        segments = extracted.transcript_segments;
        text = extracted.transcript;
        await supabase.from('resources').update({ transcript: text.slice(0, 200000) }).eq('id', r.id);
      }
    }
    const n = await saveChunks(r.user_id, r.id, buildChunks({ segments, text }));
    console.log(`chunked ${r.id}: ${n}`);
    ok++;
  } catch (e) {
    console.warn(`failed ${r.id}: ${e.message}`);
  }
}
console.log(`Backfilled ${ok} resources`);
