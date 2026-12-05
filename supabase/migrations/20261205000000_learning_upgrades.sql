-- ============================================================
-- Learning upgrades: notes, consumption history, content chunks
-- for Ask AI, taste-profile seeds, personalization questionnaire.
-- Idempotent so it can be re-run safely.
-- ============================================================

-- ── Resources: notes + consumption tracking ─────────────────
ALTER TABLE resources ADD COLUMN IF NOT EXISTS user_note            TEXT;
ALTER TABLE resources ADD COLUMN IF NOT EXISTS user_note_updated_at TIMESTAMPTZ;
ALTER TABLE resources ADD COLUMN IF NOT EXISTS last_opened_at       TIMESTAMPTZ;
ALTER TABLE resources ADD COLUMN IF NOT EXISTS time_spent_seconds   INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_resources_completed
  ON resources(user_id, completed_at DESC)
  WHERE completed_at IS NOT NULL AND deleted_at IS NULL;

-- ── Recommendations: cover image for resolved links ─────────
ALTER TABLE recommendations ADD COLUMN IF NOT EXISTS thumbnail_url TEXT;

-- ── Personalization questionnaire ───────────────────────────
ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS learning_questionnaire JSONB NOT NULL DEFAULT '{}';

-- ── Activity events: new event types ────────────────────────
ALTER TABLE activity_events DROP CONSTRAINT IF EXISTS activity_events_event_type_check;
ALTER TABLE activity_events ADD CONSTRAINT activity_events_event_type_check
  CHECK (event_type IN (
    'added','opened','started','progressed','completed','note_added',
    'asked_ai','marked_unconsumed','rec_dismissed','rec_opened'
  ));

CREATE INDEX IF NOT EXISTS idx_activity_user_time
  ON activity_events(user_id, created_at DESC);

-- ── Resource chunks: full-text passages for Ask AI ──────────
CREATE TABLE IF NOT EXISTS resource_chunks (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  resource_id   UUID NOT NULL REFERENCES resources(id) ON DELETE CASCADE,
  chunk_index   INTEGER NOT NULL,
  content       TEXT NOT NULL,
  start_seconds INTEGER,
  tsv           TSVECTOR GENERATED ALWAYS AS (to_tsvector('english', content)) STORED,
  embedding     vector(1536),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (resource_id, chunk_index)
);

CREATE INDEX IF NOT EXISTS idx_resource_chunks_tsv  ON resource_chunks USING gin (tsv);
CREATE INDEX IF NOT EXISTS idx_resource_chunks_user ON resource_chunks(user_id, resource_id);

ALTER TABLE resource_chunks ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "resource_chunks_self" ON resource_chunks;
CREATE POLICY "resource_chunks_self" ON resource_chunks
  FOR ALL USING ((select auth.uid()) = user_id);

-- Ranked passage search. Builds an OR query from the question's lexemes so
-- long natural-language questions still match and user input can't break the
-- tsquery syntax. Runs as the caller, so RLS on resource_chunks still applies.
CREATE OR REPLACE FUNCTION search_resource_chunks(
  p_user_id     UUID,
  p_query       TEXT,
  p_resource_id UUID DEFAULT NULL,
  p_limit       INT  DEFAULT 8
)
RETURNS TABLE (
  resource_id   UUID,
  title         TEXT,
  source_type   TEXT,
  url           TEXT,
  chunk_index   INTEGER,
  start_seconds INTEGER,
  content       TEXT,
  rank          REAL
) LANGUAGE sql STABLE
SET search_path = public
AS $$
  WITH q AS (
    -- Lexemes are already stemmed by the english config, so rebuild the query
    -- with 'simple' (no second stemming) and quote each term.
    SELECT to_tsquery('simple', COALESCE(NULLIF(
      array_to_string(ARRAY(
        SELECT DISTINCT quote_literal(t.lexeme) FROM unnest(to_tsvector('english', COALESCE(p_query, ''))) AS t
      ), ' | '), ''), '''xyznomatch''')) AS query
  )
  SELECT c.resource_id, r.title, r.source_type, r.url, c.chunk_index, c.start_seconds, c.content,
         ts_rank(c.tsv, q.query) AS rank
  FROM resource_chunks c
  JOIN resources r ON r.id = c.resource_id
  CROSS JOIN q
  WHERE c.user_id = p_user_id
    AND r.deleted_at IS NULL
    AND (p_resource_id IS NULL OR c.resource_id = p_resource_id)
    AND c.tsv @@ q.query
  ORDER BY rank DESC
  LIMIT p_limit;
$$;

-- ── Profile seeds: taste-profile samples (not library items) ─
CREATE TABLE IF NOT EXISTS profile_seeds (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  kind              TEXT NOT NULL CHECK (kind IN ('blog','video','trend_source','trend_keyword')),
  url               TEXT,
  label             TEXT NOT NULL,
  ai_summary        TEXT,
  topics            JSONB NOT NULL DEFAULT '[]',
  processing_status TEXT NOT NULL DEFAULT 'ready'
                      CHECK (processing_status IN ('processing','ready','failed')),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_profile_seeds_user ON profile_seeds(user_id, created_at DESC);

ALTER TABLE profile_seeds ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "profile_seeds_self" ON profile_seeds;
CREATE POLICY "profile_seeds_self" ON profile_seeds
  FOR ALL USING ((select auth.uid()) = user_id);

-- ── Server access (Express uses the service_role key) ───────
GRANT ALL ON TABLE resource_chunks, profile_seeds TO service_role;
GRANT EXECUTE ON FUNCTION search_resource_chunks(UUID, TEXT, UUID, INT) TO service_role;
