-- ============================================================
-- Ask AI: remember which library item a chat is about, so a chat
-- opened on another device keeps its item scope.
-- Idempotent so it can be re-run safely.
-- ============================================================

ALTER TABLE chat_conversations
  ADD COLUMN IF NOT EXISTS resource_id UUID REFERENCES resources(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_convs_resource
  ON chat_conversations(resource_id)
  WHERE resource_id IS NOT NULL;
