CREATE TABLE mailbox_relay_next (
  slot TEXT PRIMARY KEY CHECK (slot IN ('pending', 'active') OR slot GLOB 'active:*' OR slot GLOB 'pending:*'),
  generation TEXT NOT NULL,
  source_key TEXT NOT NULL,
  profile TEXT NOT NULL,
  credential TEXT NOT NULL,
  uid_validity TEXT NOT NULL,
  last_uid INTEGER NOT NULL,
  confirmation TEXT,
  expires_at INTEGER,
  lock_id TEXT,
  lock_until INTEGER NOT NULL DEFAULT 0,
  in_flight INTEGER,
  problem TEXT,
  checked_at INTEGER,
  sent_at INTEGER,
  listener_epoch INTEGER NOT NULL DEFAULT -1,
  listener_token TEXT,
  listener_until INTEGER NOT NULL DEFAULT 0,
  listener_mode TEXT,
  target_slot TEXT,
  paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1))
);

-- Preserve the original keys so old Worker calls can finish updating the same delivery state.
INSERT INTO mailbox_relay_next (
  slot, generation, source_key, profile, credential, uid_validity, last_uid, confirmation, expires_at,
  lock_id, lock_until, in_flight, problem, checked_at, sent_at, listener_epoch, listener_token,
  listener_until, listener_mode
)
SELECT slot, generation, source_key, profile, credential, uid_validity, last_uid, confirmation, expires_at,
  lock_id, lock_until, in_flight, problem, checked_at, sent_at, listener_epoch, listener_token,
  listener_until, listener_mode
FROM mailbox_relay;

DROP TABLE mailbox_relay;
ALTER TABLE mailbox_relay_next RENAME TO mailbox_relay;
CREATE UNIQUE INDEX mailbox_relay_active_address
  ON mailbox_relay (lower(json_extract(profile, '$.address'))) WHERE slot GLOB 'active*';
