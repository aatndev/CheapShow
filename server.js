// server.js - Cheap Show REST API + static front-end
const path = require('path');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { db, LOCALITIES, EVENT_CATS, refreshSeedEvents } = require('./db');

const PORT = process.env.PORT || 3000;
const SECRET = process.env.JWT_SECRET || 'dev-only-secret-change-me';
if (!process.env.JWT_SECRET) console.warn('! JWT_SECRET not set, using a development secret.');

const ONLINE_WINDOW_MS = 90 * 1000;   // heartbeat must be this fresh to count as online
const PAST_GRACE_MS = 6 * 3600e3;     // keep events visible this long after they start

const app = express();
app.use(express.json({ limit: '20kb' }));

// ---------- helpers ----------
const bad = (res, msg, code = 400) => res.status(code).json({ error: msg });
const now = () => Date.now();
const cutoff = () => now() - PAST_GRACE_MS;
const PLACE_KIND = { event: 'events', place: 'places' };

function dayKey(d) {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function fmtWhen(ts) {
  const d = new Date(ts), n = new Date();
  let h = d.getHours();
  const time = (h % 12 || 12) + ':' + String(d.getMinutes()).padStart(2, '0') + ' ' + (h >= 12 ? 'PM' : 'AM');
  const sod = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((sod(d) - sod(n)) / 864e5);
  const day = diff === 0 ? 'Today' : diff === 1 ? 'Tomorrow' : diff === -1 ? 'Yesterday'
    : diff > 1 && diff < 7 ? DAYS[d.getDay()] : d.getDate() + ' ' + MONTHS[d.getMonth()];
  return day + ', ' + time;
}

function ago(ms) {
  const s = Math.floor(ms / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return Math.floor(s / 60) + 'm ago';
  if (s < 86400) return Math.floor(s / 3600) + 'h ago';
  if (s < 172800) return 'yesterday';
  return Math.floor(s / 86400) + 'd ago';
}

function notify(userId, text) {
  db.prepare('INSERT INTO notifications (user_id,text,created_at) VALUES (?,?,?)').run(userId, text, now());
}

// ---------- auth ----------
const signToken = (u) => jwt.sign({ id: u.id }, SECRET, { expiresIn: '30d' });

function readUser(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return null;
  try {
    const p = jwt.verify(h.slice(7), SECRET);
    return db.prepare('SELECT * FROM users WHERE id = ?').get(p.id) || null;
  } catch { return null; }
}
function auth(req, res, next) {
  const u = readUser(req);
  if (!u) return bad(res, 'Please log in', 401);
  req.user = u;
  next();
}
function softAuth(req, res, next) { req.user = readUser(req); next(); }

// ---------- presence & shaping ----------
function presenceOf(u, t = now()) {
  let state = 'offline';
  if (u.last_seen_at && t - u.last_seen_at < ONLINE_WINDOW_MS) state = u.mode === 'invisible' ? 'offline' : u.mode;
  else if (u.demo_presence === 'online') state = u.mode === 'invisible' ? 'offline' : 'online';
  return u.show_online ? state : 'offline';
}

function meFor(id) {
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  const interests = db.prepare('SELECT category FROM user_interests WHERE user_id = ? ORDER BY category').all(id).map((r) => r.category);
  return {
    id: u.id, username: u.username, college: u.college, locality: u.locality, mode: u.mode,
    atEvent: u.at_event || 0, showOnline: !!u.show_online, showSeen: !!u.show_seen, shareStats: !!u.share_stats, interests,
  };
}

function eventsFor(userId, id = null) {
  const uid = userId || 0;
  const rows = db.prepare(`
    SELECT e.*,
      e.base_interested + (SELECT COUNT(*) FROM event_status s WHERE s.event_id = e.id AND s.status = 'int') AS int_count,
      e.base_going      + (SELECT COUNT(*) FROM event_status s WHERE s.event_id = e.id AND s.status = 'go')  AS go_count,
      (SELECT status FROM event_status s WHERE s.event_id = e.id AND s.user_id = @uid) AS my_status,
      EXISTS (SELECT 1 FROM saves v WHERE v.user_id = @uid AND v.kind = 'event' AND v.item_id = e.id) AS saved
    FROM events e
    WHERE e.starts_at >= @cutoff OR e.id = @id
    ORDER BY e.starts_at`).all({ uid, cutoff: cutoff(), id });

  const friends = {};
  if (userId) {
    db.prepare(`SELECT s.event_id, u.username FROM event_status s
                JOIN follows f ON f.followee_id = s.user_id AND f.follower_id = ?
                JOIN users u ON u.id = s.user_id WHERE s.status = 'go'`).all(userId)
      .forEach((r) => (friends[r.event_id] = friends[r.event_id] || []).push(r.username));
  }
  const list = rows.map((e) => ({
    id: e.id, t: e.title, cat: e.category, venue: e.venue, loc: e.locality, when: fmtWhen(e.starts_at), startsAt: e.starts_at,
    fee: e.fee, was: e.was_fee || null, org: e.organiser, d: e.description,
    int: e.int_count, att: e.go_count, status: e.my_status || null, saved: !!e.saved,
    friends: friends[e.id] || [], mine: !!userId && e.created_by === userId,
  }));
  return id ? list.find((e) => e.id === id) : list;
}

function placesFor(userId) {
  return db.prepare(`
    SELECT p.*, EXISTS (SELECT 1 FROM saves v WHERE v.user_id = ? AND v.kind = 'place' AND v.item_id = p.id) AS saved
    FROM places p ORDER BY p.id`).all(userId || 0)
    .map((p) => ({ id: p.id, n: p.name, cat: p.category, loc: p.locality, dist: p.dist, price: p.price, rate: p.rating, d: p.description, saved: !!p.saved }));
}

function peopleFor(viewerId) {
  const t = now();
  const users = db.prepare('SELECT * FROM users WHERE id <> ? ORDER BY username').all(viewerId);
  const ints = {};
  db.prepare('SELECT user_id, category FROM user_interests ORDER BY category').all()
    .forEach((r) => (ints[r.user_id] = ints[r.user_id] || []).push(r.category));
  const following = new Set(db.prepare('SELECT followee_id AS id FROM follows WHERE follower_id = ?').all(viewerId).map((r) => r.id));
  const titles = Object.fromEntries(db.prepare('SELECT id, title FROM events').all().map((e) => [e.id, e.title]));
  const counts = Object.fromEntries(db.prepare(`SELECT user_id, SUM(status='go') AS g, SUM(status='int') AS i
                                                FROM event_status GROUP BY user_id`).all().map((r) => [r.user_id, r]));
  return users.map((u) => {
    const state = presenceOf(u, t);
    const c = counts[u.id] || { g: 0, i: 0 };
    return {
      id: u.id, n: u.username, col: u.college, loc: u.locality, ints: ints[u.id] || [],
      presence: state, on: state === 'online',
      seen: state === 'offline' && u.show_seen && u.last_seen_at ? ago(t - u.last_seen_at) : null,
      atTitle: state !== 'offline' && u.at_event ? titles[u.at_event] || null : null,
      stats: u.share_stats ? { going: c.g, interested: c.i } : null,
      following: following.has(u.id),
    };
  });
}

function socialFor(userId) {
  const feed = db.prepare(`
    SELECT s.status, s.updated_at AS at, u.username AS who, e.id AS eventId, e.title
    FROM event_status s
    JOIN follows f ON f.followee_id = s.user_id AND f.follower_id = ?
    JOIN users u ON u.id = s.user_id
    JOIN events e ON e.id = s.event_id
    WHERE e.starts_at >= ? ORDER BY s.updated_at DESC LIMIT 15`).all(userId, cutoff());
  const followers = db.prepare('SELECT follower_id AS id FROM follows WHERE followee_id = ?').all(userId).map((r) => r.id);
  return { feed, followers };
}

function notificationsFor(userId) {
  return db.prepare('SELECT id, text FROM notifications WHERE user_id = ? AND is_read = 0 ORDER BY id DESC LIMIT 30').all(userId);
}

function activityFor(userId) {
  const days = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(); d.setDate(d.getDate() - i);
    days.push({ key: dayKey(d), label: DAYS[d.getDay()] });
  }
  const rows = db.prepare('SELECT day, seconds FROM activity_daily WHERE user_id = ? AND day >= ?').all(userId, days[0].key);
  const by = Object.fromEntries(rows.map((r) => [r.day, r.seconds]));
  const out = days.map((d) => ({ label: d.label, seconds: by[d.key] || 0 }));
  return { today: out[6].seconds, week: out.reduce((a, d) => a + d.seconds, 0), activeDays: out.filter((d) => d.seconds > 0).length, days: out };
}

// ---------- auth routes ----------
app.post('/api/auth/register', (req, res) => {
  const { username, password, college = '', locality = 'Koramangala' } = req.body || {};
  if (!/^[a-zA-Z0-9._]{3,20}$/.test(username || '')) return bad(res, 'Username must be 3 to 20 letters, numbers, dots or underscores');
  if (typeof password !== 'string' || password.length < 6 || password.length > 72) return bad(res, 'Password must be 6 to 72 characters');
  if (!LOCALITIES.includes(locality)) return bad(res, 'Pick a valid locality');
  if (typeof college !== 'string' || college.length > 60) return bad(res, 'College name is too long');
  if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) return bad(res, 'That username is taken', 409);

  const info = db.prepare(`INSERT INTO users (username,password_hash,college,locality,last_seen_at,created_at) VALUES (?,?,?,?,?,?)`)
    .run(username, bcrypt.hashSync(password, 10), college.trim(), locality, now(), now());
  notify(info.lastInsertRowid, 'Welcome to Cheap Show! Pick your interests in Profile to get recommendations.');
  res.status(201).json({ token: signToken({ id: info.lastInsertRowid }) });
});

app.post('/api/auth/login', (req, res) => {
  const { username, password } = req.body || {};
  const u = typeof username === 'string' && db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  if (!u || typeof password !== 'string' || !bcrypt.compareSync(password, u.password_hash)) return bad(res, 'Wrong username or password', 401);
  db.prepare('UPDATE users SET last_seen_at = ? WHERE id = ?').run(now(), u.id);
  res.json({ token: signToken(u) });
});

app.post('/api/auth/logout', auth, (req, res) => {
  db.prepare('UPDATE users SET last_seen_at = ? WHERE id = ?').run(now() - ONLINE_WINDOW_MS - 1000, req.user.id); // appear offline right away
  res.json({ ok: true });
});

// ---------- read routes ----------
app.get('/api/bootstrap', auth, (req, res) => {
  const id = req.user.id;
  db.prepare('UPDATE users SET last_seen_at = ? WHERE id = ?').run(now(), id);
  res.json({
    me: meFor(id), events: eventsFor(id), places: placesFor(id), people: peopleFor(id),
    notifications: notificationsFor(id), activity: activityFor(id), ...socialFor(id),
  });
});

app.get('/api/events', softAuth, (req, res) => {
  const { cat, q, locality } = req.query;
  let list = eventsFor(req.user && req.user.id);
  if (cat === 'Free') list = list.filter((e) => !e.fee);
  else if (cat && cat !== 'All') list = list.filter((e) => e.cat === cat);
  if (locality) list = list.filter((e) => e.loc === locality);
  if (q) { const s = String(q).toLowerCase(); list = list.filter((e) => (e.t + e.venue + e.cat).toLowerCase().includes(s)); }
  res.json(list);
});

app.get('/api/places', softAuth, (req, res) => {
  const { cat, q, maxPrice } = req.query;
  let list = placesFor(req.user && req.user.id);
  if (cat && cat !== 'All') list = list.filter((p) => p.cat === cat);
  if (maxPrice !== undefined) list = list.filter((p) => p.price <= Number(maxPrice));
  if (q) { const s = String(q).toLowerCase(); list = list.filter((p) => (p.n + p.cat).toLowerCase().includes(s)); }
  res.json(list);
});

app.get('/api/people', auth, (req, res) => {
  const q = String(req.query.q || '').toLowerCase();
  res.json(peopleFor(req.user.id).filter((p) => !q || (p.n + p.loc + p.ints.join(' ')).toLowerCase().includes(q)));
});

app.get('/api/social', auth, (req, res) => res.json(socialFor(req.user.id)));
app.get('/api/notifications', auth, (req, res) => res.json(notificationsFor(req.user.id)));
app.get('/api/activity', auth, (req, res) => res.json(activityFor(req.user.id)));

// ---------- write routes ----------
app.post('/api/notifications/read', auth, (req, res) => {
  db.prepare('UPDATE notifications SET is_read = 1 WHERE user_id = ?').run(req.user.id);
  res.json({ ok: true });
});

app.post('/api/heartbeat', auth, (req, res) => {
  const t = now(), u = req.user;
  const gap = u.last_seen_at ? Math.floor((t - u.last_seen_at) / 1000) : 0;
  const add = gap > 0 && gap <= 90 ? gap : 0; // a long gap means a new session, so it adds nothing
  db.prepare('UPDATE users SET last_seen_at = ? WHERE id = ?').run(t, u.id);
  if (add) {
    db.prepare(`INSERT INTO activity_daily (user_id,day,seconds) VALUES (?,?,?)
                ON CONFLICT(user_id,day) DO UPDATE SET seconds = seconds + excluded.seconds`).run(u.id, dayKey(new Date()), add);
  }
  res.json({ ok: true });
});

app.patch('/api/me', auth, (req, res) => {
  const b = req.body || {}, sets = [], vals = [];
  if ('mode' in b) {
    if (!['online', 'away', 'invisible'].includes(b.mode)) return bad(res, 'Invalid status');
    sets.push('mode = ?'); vals.push(b.mode);
  }
  for (const [k, col] of [['showOnline', 'show_online'], ['showSeen', 'show_seen'], ['shareStats', 'share_stats']]) {
    if (k in b) {
      if (typeof b[k] !== 'boolean') return bad(res, k + ' must be true or false');
      sets.push(col + ' = ?'); vals.push(b[k] ? 1 : 0);
    }
  }
  if ('locality' in b) {
    if (!LOCALITIES.includes(b.locality)) return bad(res, 'Invalid locality');
    sets.push('locality = ?'); vals.push(b.locality);
  }
  if ('college' in b) {
    if (typeof b.college !== 'string' || b.college.length > 60) return bad(res, 'College name is too long');
    sets.push('college = ?'); vals.push(b.college.trim());
  }
  if ('atEvent' in b) {
    if (b.atEvent) {
      if (!Number.isInteger(b.atEvent) || !db.prepare('SELECT 1 FROM events WHERE id = ?').get(b.atEvent)) return bad(res, 'Event not found', 404);
      sets.push('at_event = ?'); vals.push(b.atEvent);
    } else sets.push('at_event = NULL');
  }
  if (!sets.length) return bad(res, 'Nothing to update');
  db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).run(...vals, req.user.id);
  res.json(meFor(req.user.id));
});

app.put('/api/me/interests', auth, (req, res) => {
  const list = (req.body || {}).interests;
  if (!Array.isArray(list) || !list.every((c) => EVENT_CATS.includes(c))) return bad(res, 'Invalid interests');
  db.transaction(() => {
    db.prepare('DELETE FROM user_interests WHERE user_id = ?').run(req.user.id);
    const ins = db.prepare('INSERT OR IGNORE INTO user_interests (user_id,category) VALUES (?,?)');
    list.forEach((c) => ins.run(req.user.id, c));
  })();
  res.json(meFor(req.user.id));
});

// events: interested / going
app.post('/api/events/:id/status', auth, (req, res) => {
  const id = Number(req.params.id), status = (req.body || {}).status;
  if (!db.prepare('SELECT 1 FROM events WHERE id = ?').get(id)) return bad(res, 'Event not found', 404);
  if (status !== null && !['int', 'go'].includes(status)) return bad(res, 'Status must be int, go or null');
  const prev = db.prepare('SELECT status FROM event_status WHERE user_id = ? AND event_id = ?').get(req.user.id, id);
  if (status === null) db.prepare('DELETE FROM event_status WHERE user_id = ? AND event_id = ?').run(req.user.id, id);
  else db.prepare(`INSERT INTO event_status (user_id,event_id,status,updated_at) VALUES (?,?,?,?)
                   ON CONFLICT(user_id,event_id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at`).run(req.user.id, id, status, now());
  if (status === 'go' && (!prev || prev.status !== 'go')) {
    const title = db.prepare('SELECT title FROM events WHERE id = ?').get(id).title;
    db.prepare('SELECT follower_id AS id FROM follows WHERE followee_id = ?').all(req.user.id)
      .forEach((f) => notify(f.id, `${req.user.username} is going to ${title}`));
  }
  res.json(eventsFor(req.user.id, id));
});

// create / delete events
app.post('/api/events', auth, (req, res) => {
  const b = req.body || {};
  const title = String(b.title || '').trim(), venue = String(b.venue || '').trim(), desc = String(b.description || '').trim();
  const startsAt = new Date(b.startsAt).getTime(), fee = Number(b.fee || 0);
  if (title.length < 3 || title.length > 80) return bad(res, 'Title must be 3 to 80 characters');
  if (venue.length < 2 || venue.length > 80) return bad(res, 'Venue must be 2 to 80 characters');
  if (!EVENT_CATS.includes(b.category)) return bad(res, 'Pick a valid category');
  if (!LOCALITIES.includes(b.locality)) return bad(res, 'Pick a valid locality');
  if (!Number.isFinite(startsAt) || startsAt < now() - 3600e3) return bad(res, 'Pick a date and time in the future');
  if (!Number.isInteger(fee) || fee < 0 || fee > 100000) return bad(res, 'Entry fee must be a whole number, 0 or more');
  if (desc.length > 300) return bad(res, 'Description must be 300 characters or fewer');

  const info = db.prepare(`INSERT INTO events (title,category,venue,locality,starts_at,fee,organiser,description,created_by)
                           VALUES (?,?,?,?,?,?,?,?,?)`).run(title, b.category, venue, b.locality, startsAt, fee, req.user.username, desc, req.user.id);
  db.prepare(`INSERT INTO notifications (user_id,text,created_at)
              SELECT DISTINCT ui.user_id, ?, ? FROM user_interests ui JOIN users u ON u.id = ui.user_id
              WHERE ui.category = ? AND u.locality = ? AND u.id <> ?`)
    .run(`New ${b.category} event near you: ${title}`, now(), b.category, b.locality, req.user.id);
  res.status(201).json(eventsFor(req.user.id, info.lastInsertRowid));
});

app.delete('/api/events/:id', auth, (req, res) => {
  const e = db.prepare('SELECT created_by FROM events WHERE id = ?').get(Number(req.params.id));
  if (!e) return bad(res, 'Event not found', 404);
  if (e.created_by !== req.user.id) return bad(res, 'You can only delete events you posted', 403);
  db.prepare('DELETE FROM events WHERE id = ?').run(Number(req.params.id));
  db.prepare("DELETE FROM saves WHERE kind = 'event' AND item_id = ?").run(Number(req.params.id));
  res.json({ ok: true });
});

// saves
function saveTarget(req, res) {
  const table = PLACE_KIND[req.params.kind], id = Number(req.params.id);
  if (!table) { bad(res, 'kind must be event or place'); return null; }
  if (!db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id)) { bad(res, 'Not found', 404); return null; }
  return id;
}
app.put('/api/saves/:kind/:id', auth, (req, res) => {
  const id = saveTarget(req, res); if (id === null) return;
  db.prepare('INSERT OR IGNORE INTO saves (user_id,kind,item_id,created_at) VALUES (?,?,?,?)').run(req.user.id, req.params.kind, id, now());
  res.json({ saved: true });
});
app.delete('/api/saves/:kind/:id', auth, (req, res) => {
  const id = saveTarget(req, res); if (id === null) return;
  db.prepare('DELETE FROM saves WHERE user_id = ? AND kind = ? AND item_id = ?').run(req.user.id, req.params.kind, id);
  res.json({ saved: false });
});

// follows
function followTarget(req, res) {
  const id = Number(req.params.id);
  if (id === req.user.id) { bad(res, "You can't follow yourself"); return null; }
  if (!db.prepare('SELECT 1 FROM users WHERE id = ?').get(id)) { bad(res, 'User not found', 404); return null; }
  return id;
}
app.put('/api/follows/:id', auth, (req, res) => {
  const id = followTarget(req, res); if (id === null) return;
  const r = db.prepare('INSERT OR IGNORE INTO follows (follower_id,followee_id,created_at) VALUES (?,?,?)').run(req.user.id, id, now());
  if (r.changes) notify(id, `${req.user.username} started following you`);
  res.json({ following: true });
});
app.delete('/api/follows/:id', auth, (req, res) => {
  const id = followTarget(req, res); if (id === null) return;
  db.prepare('DELETE FROM follows WHERE follower_id = ? AND followee_id = ?').run(req.user.id, id);
  res.json({ following: false });
});

// ---------- static front-end + errors ----------
app.use('/api', (req, res) => bad(res, 'Not found', 404));
app.use(express.static(path.join(__dirname, 'public')));
app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') return bad(res, 'Invalid JSON');
  console.error(err);
  bad(res, 'Server error', 500);
});

setInterval(refreshSeedEvents, 3600e3).unref(); // keep demo events upcoming on long-running servers

if (require.main === module) app.listen(PORT, () => console.log(`Cheap Show running at http://localhost:${PORT}`));
module.exports = app;
