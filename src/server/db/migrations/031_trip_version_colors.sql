-- A trip version shows in its everyday category's color, so a trip's
-- breakdown keeps the colors the household knows. Linking in settings copies
-- the color from then on (setTripVersionOf); this aligns existing links.
UPDATE categories
SET color = (
  SELECT e.color FROM categories e
  WHERE e.id = categories.trip_version_of AND e.workspace_id = categories.workspace_id
)
WHERE trip_version_of IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM categories e
    WHERE e.id = categories.trip_version_of AND e.workspace_id = categories.workspace_id
  );
