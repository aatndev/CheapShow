// db.js - SQLite schema, seed data and small shared helpers
const path = require('path');
const { DatabaseSync } = require('node:sqlite'); // built into Node 22.13+, nothing to compile
const bcrypt = require('bcryptjs');

const db = new DatabaseSync(process.env.DB_FILE || path.join(__dirname, 'cheapshow.db'));
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

// small transaction helper (node:sqlite has none built in)
db.transaction = (fn) => (...args) => {
  db.exec('BEGIN');
  try { const r = fn(...args); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
};

const LOCALITIES = ['Koramangala', 'Indiranagar', 'HSR Layout'];
const EVENT_CATS = ['College fests', 'Music', 'Parties', 'Workshops', 'Sports', 'Meetups', 'Tech'];

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  college       TEXT NOT NULL DEFAULT '',
  locality      TEXT NOT NULL DEFAULT 'Koramangala',
  mode          TEXT NOT NULL DEFAULT 'online' CHECK (mode IN ('online','away','invisible')),
  at_event      INTEGER REFERENCES events(id) ON DELETE SET NULL,
  show_online   INTEGER NOT NULL DEFAULT 1,
  show_seen     INTEGER NOT NULL DEFAULT 1,
  share_stats   INTEGER NOT NULL DEFAULT 0,
  last_seen_at  INTEGER,
  demo_presence TEXT,                -- only used by seeded demo users
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  title           TEXT NOT NULL,
  category        TEXT NOT NULL,
  venue           TEXT NOT NULL,
  locality        TEXT NOT NULL,
  starts_at       INTEGER NOT NULL,  -- epoch ms
  fee             INTEGER NOT NULL DEFAULT 0,
  was_fee         INTEGER,           -- previous price, when there is a price drop
  organiser       TEXT NOT NULL,
  description     TEXT NOT NULL DEFAULT '',
  base_interested INTEGER NOT NULL DEFAULT 0,
  base_going      INTEGER NOT NULL DEFAULT 0,
  seed_key        TEXT UNIQUE,       -- set for demo events so their dates can be refreshed
  created_by      INTEGER REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS places (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  category    TEXT NOT NULL,
  locality    TEXT NOT NULL,
  dist        REAL NOT NULL,
  price       INTEGER NOT NULL CHECK (price BETWEEN 0 AND 3),
  rating      REAL NOT NULL,
  description TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS user_interests (
  user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category TEXT NOT NULL,
  PRIMARY KEY (user_id, category)
);

CREATE TABLE IF NOT EXISTS event_status (
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  event_id   INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  status     TEXT NOT NULL CHECK (status IN ('int','go')),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, event_id)
);

CREATE TABLE IF NOT EXISTS saves (
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('event','place')),
  item_id    INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, kind, item_id)
);

CREATE TABLE IF NOT EXISTS follows (
  follower_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  followee_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (follower_id, followee_id),
  CHECK (follower_id <> followee_id)
);

CREATE TABLE IF NOT EXISTS notifications (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  text       TEXT NOT NULL,
  is_read    INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS activity_daily (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day     TEXT NOT NULL,             -- YYYY-MM-DD (server local time)
  seconds INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
);

CREATE INDEX IF NOT EXISTS idx_events_starts   ON events(starts_at);
CREATE INDEX IF NOT EXISTS idx_status_event    ON event_status(event_id);
CREATE INDEX IF NOT EXISTS idx_follows_followee ON follows(followee_id);
CREATE INDEX IF NOT EXISTS idx_notes_user      ON notifications(user_id, is_read);
`);

// ---------- demo events keep "upcoming" dates ----------
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/** "today@19:30" or "sat@09:00" -> epoch ms of the next matching moment */
function nextOccurrence(spec, now = new Date()) {
  const [day, time] = spec.split('@');
  const [h, m] = time.split(':').map(Number);
  const d = new Date(now);
  d.setHours(h, m, 0, 0);
  if (day !== 'today') {
    d.setDate(d.getDate() + ((WEEKDAYS.indexOf(day) - now.getDay() + 7) % 7));
    if (d.getTime() < now.getTime() - 2 * 3600e3) d.setDate(d.getDate() + 7);
  }
  return d.getTime();
}

const SEED_EVENTS = [
  { key: 'open-mic', title: 'Open Mic Night', cat: 'Music', venue: 'Hive Cafe', loc: 'Koramangala', when: 'today@19:30', fee: 0, was: null, org: 'Strings Club', bi: 84, bg: 41, d: 'Sign up on the spot and play three songs. Chai and snacks from Rs 40.' },
  { key: 'hack-day', title: 'Inter-college Hack Day', cat: 'Tech', venue: 'Nova Campus Hall', loc: 'HSR Layout', when: 'sat@09:00', fee: 150, was: 250, org: 'Nova Coders', bi: 210, bg: 96, d: 'Eight hours, teams of four, prizes for the best student build.' },
  { key: 'silent-disco', title: 'Rooftop Silent Disco', cat: 'Parties', venue: 'Skyline Terrace', loc: 'Indiranagar', when: 'fri@21:00', fee: 299, was: 499, org: 'After Hours', bi: 340, bg: 180, d: 'Three channels, one rooftop. Headphones included with entry.' },
  { key: 'pottery', title: 'Pottery for Beginners', cat: 'Workshops', venue: 'Clay Studio', loc: 'Koramangala', when: 'sun@11:00', fee: 250, was: 400, org: 'Clay Studio', bi: 57, bg: 22, d: 'Make and glaze a bowl. All materials provided.' },
  { key: 'five-a-side', title: 'Sunday 5-a-side', cat: 'Sports', venue: 'Turf Arena', loc: 'HSR Layout', when: 'sun@18:00', fee: 100, was: 150, org: 'Kick Club', bi: 63, bg: 40, d: 'Show up with a friend or get placed in a team. Bibs provided.' },
  { key: 'freshers', title: "Fresher's Fest Night", cat: 'College fests', venue: "St. Mark's Grounds", loc: 'Koramangala', when: 'today@17:00', fee: 0, was: null, org: 'Student Council', bi: 520, bg: 300, d: 'Food stalls, a live band and a cultural walk. Free with college ID.' },
  { key: 'photo-walk', title: 'Photo Walk: Old Market', cat: 'Meetups', venue: 'Chickpet Gate', loc: 'Indiranagar', when: 'sat@06:30', fee: 0, was: null, org: 'Frame Friends', bi: 48, bg: 19, d: 'Bring any camera, a phone is fine. Breakfast after.' },
];

function refreshSeedEvents() {
  const upd = db.prepare('UPDATE events SET starts_at = ? WHERE seed_key = ?');
  db.transaction(() => SEED_EVENTS.forEach((e) => upd.run(nextOccurrence(e.when), e.key)))();
}

function seed() {
  if (db.prepare('SELECT COUNT(*) AS c FROM events').get().c > 0) return;
  const now = Date.now();
  const hash = bcrypt.hashSync('demo1234', 10);
  const dinoHash = bcrypt.hashSync('TinyDino@123', 10); // main demo account

  db.transaction(() => {
    const insEv = db.prepare(`INSERT INTO events (title,category,venue,locality,starts_at,fee,was_fee,organiser,description,base_interested,base_going,seed_key)
                              VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
    SEED_EVENTS.forEach((e) => insEv.run(e.title, e.cat, e.venue, e.loc, nextOccurrence(e.when), e.fee, e.was, e.org, e.d, e.bi, e.bg, e.key));

    const insPl = db.prepare('INSERT INTO places (name,category,locality,dist,price,rating,description) VALUES (?,?,?,?,?,?,?)');
    [
      ['Hive Cafe', 'Cafes', 'Koramangala', 0.4, 1, 4.6, 'Filter coffee under Rs 60 and fast wifi.'],
      ['Biryani Boys', 'Restaurants', 'HSR Layout', 1.8, 1, 4.4, 'Student thali and biryani combos.'],
      ['Cubbon Lawn', 'Parks', 'Indiranagar', 3.1, 0, 4.7, 'Free, shaded, great for picnics.'],
      ['Respawn Arcade', 'Gaming zones', 'Koramangala', 1.1, 2, 4.3, 'Console hours from Rs 99.'],
      ['The Copper Pub', 'Pubs', 'Indiranagar', 2.6, 3, 4.2, 'Happy hours and trivia on Wednesdays.'],
      ['Chai Point 24x7', 'College hangouts', 'HSR Layout', 0.9, 1, 4.5, 'Open late, popular with the library crowd.'],
    ].forEach((p) => insPl.run(...p));

    // demo people (password for all: demo1234)
    const insU = db.prepare(`INSERT INTO users (username,password_hash,college,locality,last_seen_at,demo_presence,created_at) VALUES (?,?,?,?,?,?,?)`);
    const insI = db.prepare('INSERT INTO user_interests (user_id,category) VALUES (?,?)');
    const id = {};
    [
      ['tinydino', 'Nova College', 'HSR Layout', now, 'online', ['Tech', 'Music']],
      ['meera_s', "St. Mark's", 'Koramangala', now, 'online', ['Workshops', 'Meetups']],
      ['dev.rao', 'Nova College', 'HSR Layout', now - 2 * 3600e3, 'offline', ['Sports', 'Tech']],
      ['isha.p', '', 'Indiranagar', now, 'online', ['Parties', 'Music']],
      ['rohan_b', "St. Mark's", 'Koramangala', now - 26 * 3600e3, 'offline', ['Sports', 'Meetups']],
    ].forEach(([n, col, loc, seen, pres, ints]) => {
      id[n] = insU.run(n, n === 'tinydino' ? dinoHash : hash, col, loc, seen, pres, now).lastInsertRowid;
      ints.forEach((c) => insI.run(id[n], c));
    });

    const fol = db.prepare('INSERT INTO follows (follower_id,followee_id,created_at) VALUES (?,?,?)');
    [['tinydino', 'meera_s'], ['tinydino', 'isha.p'], ['tinydino', 'dev.rao'], ['meera_s', 'tinydino'],
     ['isha.p', 'tinydino'], ['rohan_b', 'tinydino'], ['rohan_b', 'meera_s'], ['dev.rao', 'tinydino']]
      .forEach(([a, b]) => fol.run(id[a], id[b], now));

    const st = db.prepare('INSERT INTO event_status (user_id,event_id,status,updated_at) VALUES (?,?,?,?)');
    [['meera_s', 4, 'go'], ['meera_s', 2, 'int'], ['isha.p', 3, 'go'], ['dev.rao', 2, 'go'],
     ['dev.rao', 5, 'go'], ['rohan_b', 5, 'int'], ['tinydino', 1, 'int']]
      .forEach(([u, e, s], i) => st.run(id[u], e, s, now - i * 600e3));

    const nt = db.prepare('INSERT INTO notifications (user_id,text,created_at) VALUES (?,?,?)');
    nt.run(id['tinydino'], 'meera_s started following you', now - 3000);
    nt.run(id['tinydino'], 'Hive Cafe open mic starts at 7:30 PM today', now - 2000);
    nt.run(id['tinydino'], 'Recommended: Hack Day matches your interests', now - 1000);
  })();
}

seed();
// databases created earlier still have the old demo account: rename it and reset its password
if (!db.prepare("SELECT 1 FROM users WHERE username = 'tinydino'").get() && db.prepare("SELECT 1 FROM users WHERE username = 'aarav.k'").get()) {
  db.prepare("UPDATE users SET username = 'tinydino', password_hash = ? WHERE username = 'aarav.k'").run(bcrypt.hashSync('TinyDino@123', 10));
}
refreshSeedEvents();

module.exports = { db, LOCALITIES, EVENT_CATS, refreshSeedEvents, nextOccurrence };
