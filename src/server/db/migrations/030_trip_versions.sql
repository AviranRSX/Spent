-- A trip version is a trip-only expense leaf (for example "Trip Restaurants"
-- under "Trips & Travel") that stands for an everyday expense leaf on a trip.
-- Deleting the everyday category unlinks it; the leaf then acts as ordinary.
ALTER TABLE categories ADD COLUMN trip_version_of INTEGER REFERENCES categories(id) ON DELETE SET NULL;

-- At most one trip version per everyday category.
CREATE UNIQUE INDEX idx_categories_trip_version_of
  ON categories(trip_version_of) WHERE trip_version_of IS NOT NULL;

-- Link by name: an expense leaf with a parent, named 'Trip ' || x.name, where
-- x is a childless expense category of the same workspace (top level or not)
-- that is not itself a 'Trip ...' leaf with a parent. Other pairs stay
-- unlinked; the user links them in settings.
UPDATE categories AS t
SET trip_version_of = (
  SELECT x.id FROM categories x
  WHERE x.workspace_id = t.workspace_id
    AND x.kind = 'expense'
    AND x.id <> t.id
    AND x.name = substr(t.name, 6)
    AND NOT EXISTS (SELECT 1 FROM categories ch WHERE ch.parent_id = x.id)
    AND NOT (x.parent_id IS NOT NULL AND substr(x.name, 1, 5) = 'Trip ')
)
WHERE t.kind = 'expense'
  AND t.parent_id IS NOT NULL
  AND substr(t.name, 1, 5) = 'Trip '
  AND NOT EXISTS (SELECT 1 FROM categories ch WHERE ch.parent_id = t.id);
