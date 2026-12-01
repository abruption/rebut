-- Provider handles and frozen accounting parameters only. Never store source or review bodies.
ALTER TABLE requests ADD COLUMN background_params TEXT;
ALTER TABLE requests ADD COLUMN background_interaction_id TEXT;
ALTER TABLE requests ADD COLUMN background_deleted_at TEXT;

CREATE UNIQUE INDEX requests_background_interaction
ON requests(background_interaction_id)
WHERE background_interaction_id IS NOT NULL;
