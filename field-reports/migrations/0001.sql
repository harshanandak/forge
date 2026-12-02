CREATE TABLE ingest_batches (
  day TEXT NOT NULL CHECK (date(day, '+0 days') IS day),
  install_tag TEXT NOT NULL CHECK (length(install_tag) = 64 AND install_tag NOT GLOB '*[^0-9a-f]*'),
  digest TEXT NOT NULL CHECK (length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*'),
  row_count INTEGER NOT NULL CHECK (row_count BETWEEN 1 AND 50),
  PRIMARY KEY (day, install_tag)
) STRICT;

CREATE TABLE report_days (
  day TEXT NOT NULL,
  install_tag TEXT NOT NULL,
  fingerprint TEXT NOT NULL CHECK (length(fingerprint) = 68 AND substr(fingerprint, 1, 4) = 'fp1:'
    AND substr(fingerprint, 5) NOT GLOB '*[^0-9a-f]*'),
  kind TEXT NOT NULL CHECK (kind IN ('bug', 'wrong', 'suggest', 'missing')),
  count INTEGER NOT NULL CHECK (count BETWEEN 1 AND 65535),
  first_seen TEXT NOT NULL CHECK (first_seen = day || 'T00:00:00.000Z'),
  last_seen TEXT NOT NULL CHECK (last_seen = first_seen),
  forge_version TEXT NOT NULL CHECK (forge_version = 'unknown' OR (
    length(forge_version) <= 32 AND forge_version GLOB '[0-9]*.[0-9]*.[0-9]*'
    AND forge_version NOT GLOB '*[^.0-9]*' AND length(replace(forge_version, '.', '')) = length(forge_version) - 2
    AND '.' || forge_version NOT GLOB '*.0[0-9]*'
  )),
  os TEXT NOT NULL CHECK (os IN ('linux', 'darwin', 'win32', 'freebsd', 'aix', 'openbsd', 'sunos', 'android', 'unknown')),
  harness TEXT NOT NULL CHECK (harness IN ('cli', 'mcp', 'unknown')),
  op TEXT NOT NULL CHECK (op = 'unknown'),
  code TEXT NOT NULL CHECK (code = 'unknown'),
  line TEXT NOT NULL CHECK (line = 'Forge ' || kind || ' report; operation unknown; code unknown.'),
  PRIMARY KEY (day, install_tag, fingerprint),
  FOREIGN KEY (day, install_tag) REFERENCES ingest_batches (day, install_tag) ON DELETE CASCADE
) STRICT;
CREATE INDEX report_days_fingerprint ON report_days (day, fingerprint);

CREATE TABLE admission_days (
  day TEXT NOT NULL CHECK (date(day, '+0 days') IS day),
  kind TEXT NOT NULL,
  tag TEXT NOT NULL,
  batches INTEGER NOT NULL,
  rows INTEGER NOT NULL,
  PRIMARY KEY (day, kind, tag),
  CHECK (
    (kind = 'global' AND tag = 'global' AND batches BETWEEN 1 AND 1000 AND rows BETWEEN 1 AND 10000) OR
    (kind = 'ip' AND length(tag) = 64 AND tag NOT GLOB '*[^0-9a-f]*'
      AND batches BETWEEN 1 AND 60 AND rows BETWEEN 1 AND 3000)
  )
) STRICT;
