CREATE TABLE usage_daily (
  day TEXT NOT NULL CHECK (date(day, '+0 days') IS day),
  install_tag TEXT NOT NULL CHECK (length(install_tag) = 64 AND install_tag NOT GLOB '*[^0-9a-f]*'),
  op TEXT NOT NULL CHECK (length(op) BETWEEN 1 AND 64
    AND (op = 'other' OR op GLOB '[a-z0-9][a-z0-9_.-]*')),
  count INTEGER NOT NULL CHECK (count BETWEEN 0 AND 100000),
  PRIMARY KEY (day, install_tag, op)
) STRICT;
CREATE INDEX usage_daily_op ON usage_daily (day, op);
