CREATE TABLE review_profile_list_generation (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  epoch TEXT NOT NULL DEFAULT (lower(hex(randomblob(16)))),
  generation INTEGER NOT NULL DEFAULT 0 CHECK (generation BETWEEN 0 AND 9007199254740991)
);

INSERT INTO review_profile_list_generation (id) VALUES (1);

CREATE TRIGGER review_profile_list_insert AFTER INSERT ON review_profiles
BEGIN
  UPDATE review_profile_list_generation SET generation = generation + 1 WHERE id = 1;
END;

CREATE TRIGGER review_profile_list_update AFTER UPDATE ON review_profiles
BEGIN
  UPDATE review_profile_list_generation SET generation = generation + 1 WHERE id = 1;
END;

CREATE TRIGGER review_profile_list_delete AFTER DELETE ON review_profiles
BEGIN
  UPDATE review_profile_list_generation SET generation = generation + 1 WHERE id = 1;
END;
