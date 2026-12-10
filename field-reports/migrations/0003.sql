CREATE TABLE usage_daily (
  day TEXT NOT NULL CHECK (date(day, '+0 days') IS day),
  install_tag TEXT NOT NULL CHECK (length(install_tag) = 64 AND install_tag NOT GLOB '*[^0-9a-f]*'),
  op TEXT NOT NULL CHECK (
    op = 'other' OR (
      length(op) <= 43 AND
      instr(op, '.') > 1 AND
      instr(substr(op, instr(op, '.') + 1), '.') = 0 AND
      substr(op, 1, 1) GLOB '[a-z]' AND
      substr(op, instr(op, '.') + 1, 1) GLOB '[a-z]' AND
      op NOT GLOB '*[^a-z0-9.-]*' AND
      op NOT GLOB '*--*' AND
      op NOT GLOB '*.-*' AND
      op NOT GLOB '*-.*' AND
      op NOT GLOB '*-'
    )
  ),
  count INTEGER NOT NULL CHECK (count BETWEEN 0 AND 100000),
  PRIMARY KEY (day, install_tag, op)
) STRICT;
CREATE INDEX usage_daily_op ON usage_daily (day, op);
