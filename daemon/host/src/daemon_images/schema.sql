CREATE TABLE daemon_images (
  profile_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('icon', 'photo')),
  format TEXT NOT NULL,
  revision TEXT NOT NULL CHECK (length(revision) BETWEEN 1 AND 128),
  data BLOB NOT NULL CHECK (typeof(data) = 'blob' AND length(data) > 0),
  PRIMARY KEY (profile_id, kind),
  CHECK (
    (kind = 'icon' AND format = 'svg' AND length(data) <= 65536)
    OR (kind = 'icon' AND format = 'png' AND length(data) <= 98304)
    OR (kind = 'photo' AND format = 'jpeg' AND length(data) <= 1048576)
  )
) WITHOUT ROWID;
