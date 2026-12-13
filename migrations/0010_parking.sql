CREATE TABLE parking_sessions(
 id TEXT PRIMARY KEY,
 owner TEXT NOT NULL,
 vehicle TEXT NOT NULL,
 zone TEXT NOT NULL,
 region TEXT NOT NULL,
 started INTEGER NOT NULL,
 expires INTEGER NOT NULL,
 amount INTEGER NOT NULL CHECK(amount>=0),
 currency TEXT NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('active','cancelled')),
 revision INTEGER NOT NULL CHECK(revision>0),
 updated INTEGER NOT NULL
);
CREATE INDEX parking_owner ON parking_sessions(owner,expires);
CREATE TABLE parking_requests(
 owner TEXT NOT NULL,
 key TEXT NOT NULL,
 digest TEXT NOT NULL,
 execution TEXT NOT NULL,
 session TEXT NOT NULL REFERENCES parking_sessions(id) DEFERRABLE INITIALLY DEFERRED,
 result TEXT NOT NULL,
 created INTEGER NOT NULL,
 PRIMARY KEY(owner,key)
);
CREATE TABLE parking_reminders(
 id TEXT PRIMARY KEY,
 session TEXT NOT NULL REFERENCES parking_sessions(id),
 revision INTEGER NOT NULL,
 due INTEGER NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('pending','delivered','cancelled'))
);
CREATE INDEX parking_reminders_due ON parking_reminders(state,due);
