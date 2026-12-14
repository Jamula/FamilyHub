CREATE TABLE IF NOT EXISTS private_record_generations(owner TEXT NOT NULL, source_id TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(owner,source_id));
CREATE TRIGGER IF NOT EXISTS private_record_deleted_generation AFTER DELETE ON private_records
BEGIN
 INSERT INTO private_record_generations(owner,source_id,generation) VALUES(OLD.owner,OLD.source_id,1)
 ON CONFLICT(owner,source_id) DO UPDATE SET generation=private_record_generations.generation+1;
END;
