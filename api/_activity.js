// Member activity log (Dakotah, Dec 1, 2026: "so we can see when people use,
// read, sign in"). One row per thing a member did:
//   sign_in      signed in with their password (and code)
//   visit        came back to the site while already signed in (at most one per 30 minutes)
//   page         opened a page (Courses, Community, Resources...), at most once per page per 10 minutes
//   lesson_open  opened a lesson; `seconds` grows while the lesson is on screen
// Team accounts are never logged.
let ready = false;
export async function ensureActivityTable(sql) {
  if (ready) return;
  await sql`CREATE TABLE IF NOT EXISTS activity_log (
    id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL, kind TEXT NOT NULL,
    label TEXT, path TEXT, seconds INTEGER, created_at TIMESTAMPTZ DEFAULT NOW())`;
  await sql`CREATE INDEX IF NOT EXISTS activity_log_user_time ON activity_log (user_id, created_at DESC)`;
  ready = true;
}

const isTeam = async (sql, uid) => {
  const [u] = await sql`SELECT role FROM users WHERE id = ${uid}`;
  return !u || (u.role || 'member') === 'admin';
};

// Never throws: logging must not break sign-in or a page load.
export async function logActivity(sql, uid, kind, { label = null, path = null, skipTeamCheck = false } = {}) {
  try {
    if (!uid) return null;
    await ensureActivityTable(sql);
    if (!skipTeamCheck && await isTeam(sql, uid)) return null;
    const [row] = await sql`INSERT INTO activity_log (user_id, kind, label, path) VALUES (${uid}, ${kind}, ${label}, ${path}) RETURNING id`;
    return row?.id || null;
  } catch (e) { console.error('activity log failed', e.message); return null; }
}

// "Came back while still signed in": called from GET /api/auth, which runs on
// every page load. Logged only when nothing else was logged in the last 30 minutes.
export async function logVisit(sql, uid) {
  try {
    await ensureActivityTable(sql);
    const [recent] = await sql`SELECT 1 FROM activity_log WHERE user_id = ${uid} AND created_at > NOW() - interval '30 minutes' LIMIT 1`;
    if (recent) return;
    await logActivity(sql, uid, 'visit', { skipTeamCheck: true });
  } catch (e) { console.error('visit log failed', e.message); }
}

// POST /api/auth { action: 'track' } from the member's browser.
export async function trackFromClient(sql, uid, body) {
  await ensureActivityTable(sql);
  if (await isTeam(sql, uid)) return { ok: true };
  const kind = String(body.kind || '');
  const label = String(body.label || '').replace(/[<>]/g, '').slice(0, 240) || null;
  const path = String(body.path || '').slice(0, 120) || null;
  if (kind === 'page') {
    const [dup] = await sql`SELECT 1 FROM activity_log WHERE user_id = ${uid} AND kind = 'page' AND path = ${path} AND created_at > NOW() - interval '10 minutes' LIMIT 1`;
    if (dup) return { ok: true };
    await sql`INSERT INTO activity_log (user_id, kind, label, path) VALUES (${uid}, 'page', ${label}, ${path})`;
    return { ok: true };
  }
  if (kind === 'lesson_open') {
    const [row] = await sql`INSERT INTO activity_log (user_id, kind, label, path, seconds) VALUES (${uid}, 'lesson_open', ${label}, ${path}, 0) RETURNING id`;
    return { ok: true, id: row.id };
  }
  if (kind === 'lesson_read') {
    // Seconds the lesson was on screen; capped at 4 hours per opening.
    const secs = Math.max(0, Math.min(4 * 3600, Math.round(Number(body.seconds) || 0)));
    await sql`UPDATE activity_log SET seconds = GREATEST(COALESCE(seconds, 0), ${secs}) WHERE id = ${Number(body.id) || 0} AND user_id = ${uid} AND kind = 'lesson_open'`;
    return { ok: true };
  }
  return { ok: true };
}

// Admin view: a summary per member and the latest events. The log only starts
// on Dec 1, 2026, so older history comes from what was already recorded:
// accounts created, lessons marked complete, Lunch & Learn RSVPs.
export async function activityReport(sql, userId = null) {
  await ensureActivityTable(sql);
  const uid = userId ? Number(userId) : null;
  const members = await sql`
    SELECT u.id, u.name, u.email, u.tier, u.membership_status, u.created_at, u.last_seen_community,
      (SELECT MAX(created_at) FROM activity_log a WHERE a.user_id = u.id) AS last_logged,
      (SELECT MAX(completed_at) FROM lesson_progress p WHERE p.user_id = u.id) AS last_completed,
      (SELECT MAX(seen_at) FROM thread_seen t WHERE t.user_id = u.id) AS last_thread,
      (SELECT COUNT(*)::int FROM activity_log a WHERE a.user_id = u.id AND a.kind = 'sign_in' AND a.created_at > NOW() - interval '30 days') AS sign_ins_30,
      (SELECT COUNT(DISTINCT DATE(a.created_at AT TIME ZONE 'America/New_York'))::int FROM activity_log a WHERE a.user_id = u.id AND a.created_at > NOW() - interval '30 days') AS days_active_30,
      (SELECT COUNT(DISTINCT label)::int FROM activity_log a WHERE a.user_id = u.id AND a.kind = 'lesson_open') AS lessons_opened,
      (SELECT COALESCE(SUM(seconds), 0)::int FROM activity_log a WHERE a.user_id = u.id AND a.kind = 'lesson_open') AS read_seconds,
      (SELECT COUNT(*)::int FROM lesson_progress p WHERE p.user_id = u.id) AS lessons_completed
    FROM users u WHERE COALESCE(u.role, 'member') <> 'admin' AND u.email NOT LIKE '%@removed.groundup%'
      -- the team's own member-level test accounts (same name as a team account)
      AND NOT EXISTS (SELECT 1 FROM users t WHERE t.role = 'admin'
        AND regexp_replace(LOWER(TRIM(t.name)), '^dr[.]?[[:space:]]+', '') = regexp_replace(LOWER(TRIM(u.name)), '^dr[.]?[[:space:]]+', ''))
    ORDER BY u.created_at`;
  for (const m of members) {
    // Signup itself stamps last_seen_community, so it only counts as activity
    // when it is later than the account's creation.
    const seen = m.last_seen_community && new Date(m.last_seen_community) - new Date(m.created_at) > 5 * 60 * 1000 ? m.last_seen_community : null;
    const times = [m.last_logged, m.last_completed, m.last_thread, seen].filter(Boolean).map(d => new Date(d).getTime());
    m.last_active = times.length ? new Date(Math.max(...times)).toISOString() : null;
    delete m.last_seen_community; delete m.last_logged; delete m.last_thread;
  }
  const logged = uid
    ? await sql`SELECT a.id, a.user_id, a.kind, a.label, a.path, a.seconds, a.created_at FROM activity_log a WHERE a.user_id = ${uid} ORDER BY a.created_at DESC LIMIT 500`
    : await sql`SELECT a.id, a.user_id, a.kind, a.label, a.path, a.seconds, a.created_at FROM activity_log a JOIN users u ON u.id = a.user_id WHERE COALESCE(u.role,'member') <> 'admin' ORDER BY a.created_at DESC LIMIT 500`;
  const done = uid
    ? await sql`SELECT user_id, course_id, lesson_idx, completed_at FROM lesson_progress WHERE user_id = ${uid} ORDER BY completed_at DESC LIMIT 200`
    : await sql`SELECT user_id, course_id, lesson_idx, completed_at FROM lesson_progress ORDER BY completed_at DESC LIMIT 200`;
  let rsvps = [];
  try {
    rsvps = uid
      ? await sql`SELECT user_id, event_key, created_at FROM lnl_rsvps WHERE user_id = ${uid} ORDER BY created_at DESC LIMIT 100`
      : await sql`SELECT user_id, event_key, created_at FROM lnl_rsvps ORDER BY created_at DESC LIMIT 100`;
  } catch {}
  const ids = new Set(members.map(m => m.id));
  // Lesson names for "marked complete" (the course list lives in the database)
  const titles = new Map();
  try {
    for (const c of await sql`SELECT id, title, lessons FROM courses`) {
      const ls = Array.isArray(c.lessons) ? c.lessons : [];
      titles.set(c.id, { course: String(c.title || c.id).split(':')[0], lessons: ls.map(l => l?.title || '') });
    }
  } catch {}
  const lessonName = (cid, idx) => { const t = titles.get(cid); return t ? `${t.course} › ${t.lessons[idx] || `Lesson ${idx + 1}`}` : null; };
  const events = [
    ...logged.filter(e => ids.has(e.user_id)).map(e => ({ ...e, at: e.created_at })),
    ...done.filter(d => ids.has(d.user_id)).map(d => ({ user_id: d.user_id, kind: 'lesson_done', course_id: d.course_id, lesson_idx: d.lesson_idx, label: lessonName(d.course_id, d.lesson_idx), at: d.completed_at })),
    ...rsvps.filter(r => ids.has(r.user_id)).map(r => ({ user_id: r.user_id, kind: 'rsvp', label: r.event_key, at: r.created_at })),
    ...members.filter(m => !uid || m.id === uid).map(m => ({ user_id: m.id, kind: 'joined', label: m.tier, at: m.created_at })),
  ].sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, 600);
  const [{ since }] = await sql`SELECT MIN(created_at) AS since FROM activity_log`;
  return { members, events, tracking_since: since || null };
}
