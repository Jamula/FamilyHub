-- Owner-private benefits only. No shared-room records or external delivery.
CREATE TABLE IF NOT EXISTS benefits_state(
 owner_id TEXT PRIMARY KEY,
 version INTEGER NOT NULL CHECK(version >= 0),
 ciphertext TEXT NOT NULL,
 last_request TEXT,
 reminders_enabled INTEGER NOT NULL DEFAULT 0 CHECK(reminders_enabled IN (0,1))
);
CREATE TABLE IF NOT EXISTS benefits_requests(
 owner_id TEXT NOT NULL REFERENCES benefits_state(owner_id),
 request_id TEXT NOT NULL,
 ciphertext TEXT NOT NULL,
 PRIMARY KEY(owner_id,request_id)
);
CREATE TABLE IF NOT EXISTS benefits_notices(
 owner_id TEXT NOT NULL REFERENCES benefits_state(owner_id),
 notice_id TEXT NOT NULL,
 created TEXT NOT NULL,
 acknowledged INTEGER NOT NULL DEFAULT 0 CHECK(acknowledged IN (0,1)),
 PRIMARY KEY(owner_id,notice_id)
);
