CREATE TABLE daily_rank (
  day TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  installs INTEGER NOT NULL CHECK (installs > 0),
  occurrences INTEGER NOT NULL CHECK (occurrences BETWEEN 1 AND 65535),
  kind TEXT NOT NULL,
  line TEXT NOT NULL,
  rank INTEGER NOT NULL CHECK (rank > 0),
  status TEXT NOT NULL CHECK (status IN ('observed', 'pending', 'ready', 'acknowledged')),
  PRIMARY KEY (day, fingerprint)
) STRICT;
CREATE INDEX daily_rank_order ON daily_rank (day, rank);
CREATE INDEX daily_rank_fingerprint ON daily_rank (fingerprint);
CREATE INDEX daily_rank_pending ON daily_rank (day) WHERE status = 'pending';

CREATE TABLE promotion_budget (
  day TEXT PRIMARY KEY,
  used INTEGER NOT NULL CHECK (used BETWEEN 1 AND 5)
) STRICT;

CREATE TABLE promotion_keys (
  fingerprint TEXT PRIMARY KEY,
  qualifying_day TEXT NOT NULL,
  ready_day TEXT NOT NULL,
  installs INTEGER NOT NULL CHECK (installs >= 3),
  occurrences INTEGER NOT NULL CHECK (occurrences BETWEEN 1 AND 65535),
  kind TEXT NOT NULL,
  line TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'ready' CHECK (state IN ('ready', 'acknowledged')),
  acknowledged_at TEXT
) STRICT;
CREATE INDEX promotion_keys_feed ON promotion_keys (state, fingerprint);
CREATE INDEX promotion_keys_ready_day ON promotion_keys (ready_day);

CREATE TRIGGER charge_promotion_budget AFTER INSERT ON promotion_keys
BEGIN
  INSERT INTO promotion_budget (day, used) VALUES (NEW.ready_day, 1)
  ON CONFLICT (day) DO UPDATE SET used = used + 1;
END;
