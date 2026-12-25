-- Raise the bootstrap admin password minimum. Existing accounts keep signing
-- in; the new minimum applies to future password writes.
DROP TRIGGER lock_system_collection_update;

UPDATE __collections
SET fields = json_set(
  fields,
  (SELECT '$[' || key || '].checks.minLength' FROM json_each(fields)
   WHERE json_extract(value, '$.name') = 'password'), 8
)
WHERE name = '__admins' AND kind = 'auth' AND is_system = 1;

CREATE TRIGGER lock_system_collection_update
BEFORE UPDATE ON __collections
WHEN OLD.is_system = 1
  OR NEW.is_system IS NOT OLD.is_system
  OR (NEW.name IS NOT OLD.name AND EXISTS (
    SELECT 1 FROM __collections WHERE name = NEW.name AND is_system = 1
  ))
BEGIN
  SELECT RAISE(ABORT, 'System collection metadata is read-only');
END;
