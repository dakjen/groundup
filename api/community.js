import { neon } from '@neondatabase/serverless';
import { getSession, getAdmin, TIER_RANK } from './_utils.js';
import { sendEmail, dmReplyEmail } from './_email.js';
import { sendPush, adminIds, PUSH_PUBLIC_KEY } from './_push.js';

const CHAT_ALERT_TO = 'dakotah@dakjencreative.com';

// A channel is visible when the tier gate passes, team-only channels stay with
// the team, and a cohort channel stays inside its cohort (admins see all).
function canSeeChannel(ch, user) {
  if (ch.team_only && user.role !== 'admin') return false;
  if (ch.partner_slug && user.role !== 'admin' && user.partner_slug !== ch.partner_slug) return false;
  // Course Discussions stay dark until the December public launch — the
  // insider month runs on the topic channels; the team sees everything.
  if (ch.section === 'course' && user.role !== 'admin' && !user.courseChannelsLive) return false;
  return user.rank >= (TIER_RANK[ch.min_tier] ?? 1);
}

// Resolve the requesting user (member or admin). Admins get Elite-level access.
async function resolveUser(req, sql) {
  const session = getSession(req);
  if (!session) return null;
  if (session.role === 'admin') {
    if (session.uid) {
      const [u] = await sql`SELECT id, name, email, tier, role, badge, badges, partner_slug FROM users WHERE id = ${session.uid}`;
      if (u) return { ...u, role: 'admin', badge: u.badge || 'team', rank: TIER_RANK.Elite };
    }
    return { id: null, name: 'GroundUp Team', tier: 'Elite', role: 'admin', badge: 'team', rank: TIER_RANK.Elite };
  }
  if (!session.uid) return null;
  const [u] = await sql`SELECT id, name, email, tier, role, membership_status, badge, badges, partner_slug FROM users WHERE id = ${session.uid}`;
  if (!u || u.membership_status !== 'active') return null;  // past_due/suspended = no access
  let rank = TIER_RANK[u.tier] ?? 0;
  // A Senior Advisor retainer includes everything in Owner — the Owner Lounge too.
  try { const [r] = await sql`SELECT id FROM retainers WHERE user_id = ${u.id} AND status = 'active' LIMIT 1`; if (r) rank = Math.max(rank, TIER_RANK.Elite); } catch {}
  return { ...u, rank };
}

// Course-discussion channels unlock at the general (December) launch
async function courseChannelsLive(sql) {
  try {
    const [row] = await sql`SELECT value FROM settings WHERE key = 'launch_at'`;
    return !!row?.value && new Date(row.value).getTime() <= Date.now();
  } catch { return false; }
}

export default async function handler(req, res) {
  const sql = neon(process.env.DATABASE_URL);

  try {
    const user = await resolveUser(req, sql);
    if (!user) return res.status(401).json({ error: 'Sign in required' });
    user.courseChannelsLive = user.role === 'admin' ? true : await courseChannelsLive(sql);

    // GET ?resource=notifications — unread counts + latest unseen announcement
    if (req.method === 'GET' && req.query.resource === 'notifications') {
      if (!user.id) return res.json({ unread: 0, dm_unread: 0, announcement: null });
      const [me] = await sql`SELECT last_seen_community, last_seen_dm, seen_announcement_id, notify_mode FROM users WHERE id = ${user.id}`;
      const mentionsOnly = me?.notify_mode === 'mentions';
      const channels = await sql`SELECT * FROM channels`;
      let mutedIds = [];
      try { mutedIds = (await sql`SELECT channel_id FROM channel_mutes WHERE user_id = ${user.id}`).map(r => r.channel_id); } catch {}
      const visibleIds = channels.filter(ch => canSeeChannel(ch, user) && !mutedIds.includes(ch.id)).map(ch => ch.id);
      let unread = 0;
      if (visibleIds.length) {
        const [row] = await sql`
          SELECT COUNT(*)::int AS n FROM messages
          WHERE channel_id = ANY(${visibleIds}) AND deleted = FALSE
            AND created_at > ${me?.last_seen_community || new Date(0).toISOString()}
            AND (user_id IS NULL OR user_id != ${user.id})`;
        unread = row.n;
      }
      // Members are alerted to team replies; the team (admin) is alerted to
      // any member-sent DM across every thread.
      const [dmRow] = user.role === 'admin'
        ? await sql`
            SELECT COUNT(*)::int AS n FROM dms
            WHERE from_admin = FALSE
              AND created_at > ${me?.last_seen_dm || new Date(0).toISOString()}`
        : await sql`
            SELECT COUNT(*)::int AS n FROM dms
            WHERE user_id = ${user.id} AND from_admin = TRUE
              AND created_at > ${me?.last_seen_dm || new Date(0).toISOString()}`;
      const [annCh] = await sql`SELECT id FROM channels WHERE slug = 'announcements'`;
      let announcement = null;
      if (annCh && user.rank >= 1) {
        const [ann] = await sql`
          SELECT id, body, created_at FROM messages
          WHERE channel_id = ${annCh.id} AND deleted = FALSE AND parent_id IS NULL
            AND id > ${me?.seen_announcement_id || 0}
          ORDER BY id DESC LIMIT 1`;
        announcement = ann || null;
      }
      // The newest unseen things, for desktop notifications. Channel posts since
      // the community was last opened; for the team, member DMs since the inbox was.
      let latest = [];
      let mentions = 0;
      let advisoryUnread = 0;
      try {
        if (visibleIds.length) {
          const posts = await sql`
            SELECT m.id, m.parent_id, m.body, m.created_at, c.name AS channel, c.slug, u.name AS author FROM messages m
            JOIN channels c ON c.id = m.channel_id LEFT JOIN users u ON u.id = m.user_id
            WHERE m.channel_id = ANY(${visibleIds}) AND m.deleted = FALSE
              AND m.created_at > ${me?.last_seen_community || new Date(0).toISOString()}
              AND (m.user_id IS NULL OR m.user_id != ${user.id})
            ORDER BY m.id DESC LIMIT 3`;
          latest = posts.map(p => ({ key: 'post:' + p.id, title: `${p.author || 'Someone'} in #${p.channel}`, body: String(p.body).slice(0, 140), at: p.created_at, slug: p.slug, thread: p.parent_id || p.id }));
        }
        if (user.role === 'admin') {
          const dms = await sql`
            SELECT d.id, d.body, d.created_at, u.name AS author FROM dms d JOIN users u ON u.id = d.user_id
            WHERE d.from_admin = FALSE AND d.created_at > ${me?.last_seen_dm || new Date(0).toISOString()}
            ORDER BY d.id DESC LIMIT 3`;
          latest = latest.concat(dms.map(d => ({ key: 'dm:' + d.id, title: `DM from ${d.author}`, body: String(d.body).slice(0, 140), at: d.created_at })));
        }
        // The advisory direct line is its own thread (not a DM): the team hears
        // about client messages, the client hears about Dr. Merritt's replies.
        try {
          if (user.role === 'admin' && user.badge === 'drmerritt') {
            // Only Dr. Merritt is told about advisory messages — it is her thread
            const adv = await sql`
              SELECT m.id, m.retainer_id, m.body, m.created_at, u.name AS author FROM retainer_messages m
              JOIN retainers r ON r.id = m.retainer_id JOIN users u ON u.id = r.user_id
              LEFT JOIN thread_seen t ON t.user_id = ${user.id} AND t.kind = 'advisory' AND t.ref_id = m.retainer_id
              WHERE m.from_admin = FALSE AND m.created_at > COALESCE(t.seen_at, ${new Date(0).toISOString()})
              ORDER BY m.id DESC LIMIT 5`;
            advisoryUnread = adv.length;
            latest = latest.concat(adv.slice(0, 3).map(a => ({ key: 'advisory:' + a.id, title: `${a.author} — advisory`, body: String(a.body).slice(0, 140), at: a.created_at, page: 'admin-retainers', retainer: a.retainer_id })));
          } else if (user.role !== 'admin') {
            const adv = await sql`
              SELECT m.id, m.retainer_id, m.body, m.created_at FROM retainer_messages m
              JOIN retainers r ON r.id = m.retainer_id AND r.user_id = ${user.id} AND r.status = 'active'
              LEFT JOIN thread_seen t ON t.user_id = ${user.id} AND t.kind = 'advisory' AND t.ref_id = m.retainer_id
              WHERE m.from_admin = TRUE AND m.created_at > COALESCE(t.seen_at, ${new Date(0).toISOString()})
              ORDER BY m.id DESC LIMIT 5`;
            advisoryUnread = adv.length;
            latest = latest.concat(adv.slice(0, 3).map(a => ({ key: 'advisory:' + a.id, title: 'Dr. Merritt in your advisory workspace', body: String(a.body).slice(0, 140), at: a.created_at, page: 'advisory' })));
          }
        } catch (e) { console.error('advisory unseen failed', e.message); }
        // Mentions: unseen until the person opens that channel
        const ment = await sql`
          SELECT mn.id, mn.channel_id, m.id AS message_id, m.parent_id, m.body, m.created_at, c.name AS channel, c.slug, u.name AS author FROM mentions mn
          JOIN messages m ON m.id = mn.message_id JOIN channels c ON c.id = mn.channel_id LEFT JOIN users u ON u.id = mn.by_user_id
          LEFT JOIN thread_seen t ON t.user_id = mn.user_id AND t.kind = 'channel' AND t.ref_id = mn.channel_id
          WHERE mn.user_id = ${user.id} AND m.deleted = FALSE AND m.created_at > COALESCE(t.seen_at, ${new Date(0).toISOString()})
          ORDER BY m.id DESC LIMIT 5`;
        mentions = ment.length;
        latest = latest.filter(l => !ment.some(x => l.key === 'post:' + x.id)).concat(ment.map(x => ({ key: 'mention:' + x.id, title: `${x.author || 'Someone'} tagged you in #${x.channel}`, body: String(x.body).slice(0, 140), at: x.created_at, channel_id: x.channel_id, slug: x.slug, thread: x.parent_id || x.message_id })));
        if (mentionsOnly) latest = latest.filter(l => l.key.startsWith('mention:') || l.key.startsWith('dm:') || l.key.startsWith('advisory:'));
        latest.sort((x, y) => new Date(y.at) - new Date(x.at));
      } catch (e) { console.error('latest unseen failed', e.message); }
      return res.json({ unread, dm_unread: dmRow.n, advisory_unread: advisoryUnread, announcement, latest, mentions });
    }

    // Push notifications: the browser asks for our public key, then hands us
    // its subscription. One row per device; turning off removes that device.
    if (req.method === 'GET' && req.query.resource === 'push_key') return res.json({ key: PUSH_PUBLIC_KEY });
    if (req.method === 'POST' && req.body && req.body.action === 'push_subscribe') {
      if (!user.id) return res.status(401).json({ error: 'Sign in required' });
      const sub = req.body.subscription || {};
      if (!sub.endpoint || !sub.keys) return res.status(400).json({ error: 'Subscription required' });
      await sql`INSERT INTO push_subscriptions (user_id, endpoint, keys) VALUES (${user.id}, ${sub.endpoint}, ${JSON.stringify(sub.keys)}::jsonb)
        ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, keys = EXCLUDED.keys`;
      return res.json({ success: true });
    }
    if (req.method === 'POST' && req.body && req.body.action === 'push_unsubscribe') {
      if (!user.id) return res.status(401).json({ error: 'Sign in required' });
      if (req.body.endpoint) await sql`DELETE FROM push_subscriptions WHERE user_id = ${user.id} AND endpoint = ${req.body.endpoint}`;
      return res.json({ success: true });
    }

    // POST { action: 'mark_seen', what: 'community' | 'dm' | 'announcement', id? }
    // What to be told about: every post, or only posts that @-tag you.
    if (req.method === 'POST' && req.body && req.body.action === 'notify_mode') {
      if (!user.id) return res.status(401).json({ error: 'Sign in required' });
      const mode = req.body.mode === 'mentions' ? 'mentions' : 'all';
      await sql`UPDATE users SET notify_mode = ${mode} WHERE id = ${user.id}`;
      return res.json({ success: true, mode });
    }
    // Mute a channel: no bubble, no desktop notification, no digest line for it.
    if (req.method === 'POST' && req.body && req.body.action === 'mute_channel') {
      if (!user.id) return res.status(401).json({ error: 'Sign in required' });
      const cid = Number(req.body.channel_id);
      if (!cid) return res.status(400).json({ error: 'channel_id required' });
      if (req.body.muted) await sql`INSERT INTO channel_mutes (user_id, channel_id) VALUES (${user.id}, ${cid}) ON CONFLICT DO NOTHING`;
      else await sql`DELETE FROM channel_mutes WHERE user_id = ${user.id} AND channel_id = ${cid}`;
      return res.json({ success: true, muted: !!req.body.muted });
    }
    if (req.method === 'POST' && req.body && req.body.action === 'mark_seen') {
      if (!user.id) return res.json({ success: true });
      const what = req.body.what;
      if (what === 'community') await sql`UPDATE users SET last_seen_community = NOW() WHERE id = ${user.id}`;
      else if (what === 'dm') await sql`UPDATE users SET last_seen_dm = NOW() WHERE id = ${user.id}`;
      else if (what === 'announcement') await sql`UPDATE users SET seen_announcement_id = GREATEST(COALESCE(seen_announcement_id, 0), ${Number(req.body.id) || 0}) WHERE id = ${user.id}`;
      return res.json({ success: true });
    }

    // GET ?resource=channels — channels visible to this user
    // Who can be @-mentioned: every active member and the team, names only.
    if (req.method === 'GET' && req.query.resource === 'members') {
      const rows = await sql`SELECT id, name, tier, role FROM users WHERE membership_status = 'active' AND name IS NOT NULL AND name <> '' ORDER BY name LIMIT 500`;
      const people = rows.map(r => ({ id: r.id, name: r.name, tier: r.role === 'admin' ? 'Team' : r.tier }));
      // The team can also @channel: it shows first in their picker.
      return res.json({ members: user.role === 'admin' ? [{ id: 'channel', name: 'channel', tier: 'Everyone here' }, ...people] : people });
    }
    if (req.method === 'GET' && req.query.resource === 'channels') {
      const channels = await sql`SELECT * FROM channels ORDER BY position, id`;
      const visible = channels.filter(c => canSeeChannel(c, user));
      // Channels above someone's plan still appear in the sidebar, locked, so
      // they can see what a higher plan opens. Private and not-yet-live channels
      // stay hidden. The body of a locked channel is never sent.
      // Owner-level channels are private and do not appear below Owner — except
      // one flagged as a teaser (the Deal Room), which shows locked so people know
      // deal-specific help exists.
      const locked = channels.filter(c => !canSeeChannel(c, user) && !c.team_only && !c.partner_slug && (c.min_tier !== 'Elite' || c.teaser) && !(c.section === 'course' && !user.courseChannelsLive) && user.rank < (TIER_RANK[c.min_tier] ?? 1))
        .map(c => ({ id: c.id, slug: c.slug, name: c.name, description: c.description, min_tier: c.min_tier, admin_only_post: c.admin_only_post, section: c.section, position: c.position, locked: true }));
      // Unread per channel: posts since this person last opened it, not their own
      if (user.id && visible.length) {
        try {
          const rows = await sql`
            SELECT m.channel_id, COUNT(*)::int AS n FROM messages m
            LEFT JOIN thread_seen t ON t.user_id = ${user.id} AND t.kind = 'channel' AND t.ref_id = m.channel_id
            WHERE m.channel_id = ANY(${visible.map(c => c.id)}) AND m.deleted = FALSE
              AND (m.user_id IS NULL OR m.user_id != ${user.id})
              AND m.created_at > COALESCE(t.seen_at, ${new Date(0).toISOString()})
            GROUP BY m.channel_id`;
          const by = Object.fromEntries(rows.map(r => [r.channel_id, r.n]));
          for (const c of visible) c.unread = by[c.id] || 0;
          const mutes = new Set((await sql`SELECT channel_id FROM channel_mutes WHERE user_id = ${user.id}`).map(r => r.channel_id));
          for (const c of visible) c.muted = mutes.has(c.id);
        } catch (e) { console.error('channel unread failed', e.message); }
      }
      const all = [...visible, ...locked].sort((x, y) => (x.position - y.position) || (x.id - y.id));
      return res.json({ channels: all, tier: user.tier });
    }

    // GET ?resource=messages&channel=<id>[&thread=<messageId>]
    if (req.method === 'GET' && req.query.resource === 'messages') {
      const channelId = Number(req.query.channel);
      if (!channelId) return res.status(400).json({ error: 'channel required' });
      const [channel] = await sql`SELECT * FROM channels WHERE id = ${channelId}`;
      if (!channel || !canSeeChannel(channel, user)) {
        return res.status(403).json({ error: 'No access to this channel' });
      }
      if (user.id && !req.query.thread) {
        try { await sql`INSERT INTO thread_seen (user_id, kind, ref_id, seen_at) VALUES (${user.id}, 'channel', ${channelId}, NOW()) ON CONFLICT (user_id, kind, ref_id) DO UPDATE SET seen_at = NOW()`; } catch { /* table appears after migrate */ }
      }
      const threadId = req.query.thread ? Number(req.query.thread) : null;
      const rows = threadId
        ? await sql`
            SELECT m.*, u.name AS author_name, u.tier AS author_tier, u.badge AS author_badge, u.badges AS author_badges, u.avatar_url AS author_avatar, u.headline AS author_headline, u.bio AS author_bio, u.company AS author_company, u.title AS author_title, u.location AS author_location
            FROM messages m LEFT JOIN users u ON u.id = m.user_id
            WHERE m.channel_id = ${channelId} AND m.parent_id = ${threadId} AND m.deleted = FALSE
            ORDER BY m.created_at ASC LIMIT 200`
        : await sql`
            SELECT m.*, u.name AS author_name, u.tier AS author_tier, u.badge AS author_badge, u.badges AS author_badges, u.avatar_url AS author_avatar, u.headline AS author_headline, u.bio AS author_bio, u.company AS author_company, u.title AS author_title, u.location AS author_location,
              (SELECT COUNT(*) FROM messages r WHERE r.parent_id = m.id AND r.deleted = FALSE) AS reply_count
            FROM messages m LEFT JOIN users u ON u.id = m.user_id
            WHERE m.channel_id = ${channelId} AND m.parent_id IS NULL AND m.deleted = FALSE
            ORDER BY m.created_at ASC LIMIT 200`;
      // Reactions: totals per kind, plus which ones are yours.
      if (rows.length) {
        try {
          const ids = rows.map(r => r.id);
          const rx = await sql`SELECT message_id, kind, COUNT(*)::int AS n,
              BOOL_OR(user_id = ${user.id}) AS mine
            FROM message_reactions WHERE message_id = ANY(${ids})
            GROUP BY message_id, kind`;
          const byMsg = {};
          for (const r of rx) (byMsg[r.message_id] ||= []).push({ kind: r.kind, n: r.n, mine: r.mine });
          for (const m of rows) m.reactions = byMsg[m.id] || [];
        } catch { for (const m of rows) m.reactions = []; }
      }

      // Attach poll results (counts, your vote; voter names for the team)
      const pollMsgs = rows.filter(r => r.poll);
      if (pollMsgs.length) {
        const ids = pollMsgs.map(r => r.id);
        const votes = await sql`
          SELECT v.message_id, v.option_idx, v.user_id, u.name
          FROM poll_votes v LEFT JOIN users u ON u.id = v.user_id
          WHERE v.message_id = ANY(${ids})`;
        for (const m of pollMsgs) {
          const mine = votes.find(v => v.message_id === m.id && v.user_id === user.id);
          const counts = (m.poll.options || []).map((_, i) => votes.filter(v => v.message_id === m.id && v.option_idx === i).length);
          m.poll_results = {
            counts,
            total: counts.reduce((a, b) => a + b, 0),
            my_vote: mine ? mine.option_idx : null,
            ...(user.role === 'admin' ? { voters: (m.poll.options || []).map((_, i) => votes.filter(v => v.message_id === m.id && v.option_idx === i).map(v => v.name || 'Member')) } : {}),
          };
        }
      }
      return res.json({ messages: rows });
    }

    // ── Direct messages (Elite benefit): one private thread per member with the team ──
    const isAdminReq = user.role === 'admin';

    // GET ?resource=dm-threads — admin: list members who have DM threads
    if (req.method === 'GET' && req.query.resource === 'dm-threads') {
      if (!isAdminReq) return res.status(403).json({ error: 'Admins only' });
      // Every Owner shows here as soon as they join, so the team can start a
      // conversation (Dakotah, Dec 2, 2026), plus anyone else with an older thread.
      // Threads with messages come first, newest on top; then Owners not yet
      // messaged, by name. The team's own member-level test accounts are left out.
      const threads = await sql`
        SELECT u.id, u.name, u.tier, u.deal_profile, MAX(d.created_at) AS last_at, COUNT(d.id)::int AS msg_count,
          COUNT(d.id) FILTER (WHERE d.from_admin = FALSE AND d.created_at > COALESCE(t.seen_at, ${new Date(0).toISOString()}))::int AS unread
        FROM users u
        LEFT JOIN dms d ON d.user_id = u.id
        LEFT JOIN thread_seen t ON t.user_id = ${user.id} AND t.kind = 'dm' AND t.ref_id = u.id
        WHERE COALESCE(u.role, 'member') <> 'admin' AND u.email NOT LIKE '%@removed.groundup%'
          AND (d.id IS NOT NULL OR (u.tier = 'Elite' AND u.membership_status = 'active'))
          AND NOT EXISTS (SELECT 1 FROM users a WHERE a.role = 'admin'
            AND regexp_replace(LOWER(TRIM(a.name)), '^dr[.]?[[:space:]]+', '') = regexp_replace(LOWER(TRIM(u.name)), '^dr[.]?[[:space:]]+', ''))
        GROUP BY u.id, u.name, u.tier, u.deal_profile, t.seen_at
        ORDER BY MAX(d.created_at) DESC NULLS LAST, u.name LIMIT 100`;
      return res.json({ threads });
    }

    // GET ?resource=dm[&user=<id>] — member reads own thread; admin reads any
    if (req.method === 'GET' && req.query.resource === 'dm') {
      let targetId = user.id;
      if (isAdminReq && req.query.user) targetId = Number(req.query.user);
      else if (!isAdminReq && user.rank < TIER_RANK.Elite) return res.status(403).json({ error: 'Direct messages are an Owner benefit' });
      if (!targetId) return res.status(400).json({ error: 'No thread' });
      const msgs = await sql`SELECT * FROM dms WHERE user_id = ${targetId} ORDER BY created_at ASC LIMIT 200`;
      if (isAdminReq && user.id) { try { await sql`INSERT INTO thread_seen (user_id, kind, ref_id, seen_at) VALUES (${user.id}, 'dm', ${targetId}, NOW()) ON CONFLICT (user_id, kind, ref_id) DO UPDATE SET seen_at = NOW()`; } catch {} }
      return res.json({ messages: msgs });
    }

    // POST { dm: true, body, user_id? } — Elite member messages the team; admin replies
    if (req.method === 'POST' && req.body && req.body.dm) {
      const text = (req.body.body || '').trim();
      if (!text) return res.status(400).json({ error: 'body required' });
      if (text.length > 4000) return res.status(400).json({ error: 'Message too long' });
      let targetId;
      if (isAdminReq) {
        targetId = Number(req.body.user_id);
        if (!targetId) return res.status(400).json({ error: 'user_id required' });
      } else {
        if (user.rank < TIER_RANK.Elite) return res.status(403).json({ error: 'Direct messages are an Owner benefit' });
        targetId = user.id;
      }
      const [msg] = await sql`
        INSERT INTO dms (user_id, from_admin, body, created_at)
        VALUES (${targetId}, ${isAdminReq}, ${text}, NOW()) RETURNING *`;
      // Team replied → let the member know by email (fire-and-forget)
      if (isAdminReq) {
        try {
          const [target] = await sql`SELECT name, email FROM users WHERE id = ${targetId}`;
          if (target) {
            const [prior] = await sql`SELECT 1 FROM dms WHERE user_id = ${targetId} AND from_admin = FALSE LIMIT 1`;
            const mail = dmReplyEmail(target.name, !prior);
            await sendEmail(target.email, mail.subject, mail.html);
          }
          await sendPush(sql, [targetId], { title: 'Message from the GroundUp team', body: text.slice(0, 140), url: '/community#dm', tag: 'dm:' + targetId });
        } catch (e) { console.error('dm email failed', e); }
      } else {
        // Member sent a DM → Dr. Merritt and the team both hear about it
        try {
          const [gina] = await sql`SELECT email FROM users WHERE badge = 'drmerritt' LIMIT 1`;
          // Dakotah gets every chat that is not from Dr. Merritt (Nov 19, 2026).
          const to = [...new Set([process.env.ADMIN_EMAIL || 'admin@nreuv.com', gina?.email, CHAT_ALERT_TO].filter(Boolean))];
          const html = `<h2 style="color:#161616;font-size:22px;margin:0 0 14px;">New direct message</h2>
             <p style="color:#444444;font-size:14px;line-height:1.8;"><strong style="color:#161616;">${user.name}</strong> (${user.email}, ${user.tier}) sent a DM:</p>
             <p style="color:#444444;font-size:14px;line-height:1.8;background:#faf7f7;border:1px solid #e5dccf;border-radius:10px;padding:14px 18px;">${text.slice(0, 500)}</p>
             <p style="color:#7a5050;font-size:12px;line-height:1.7;">The promise is a reply within 2 business days (Mon–Fri). Reply from the admin Community tab.</p>`;
          for (const addr of to) await sendEmail(addr, `DM from ${user.name} (${user.tier})`, html);
          await sendPush(sql, await adminIds(sql), { title: `DM from ${user.name}`, body: text.slice(0, 140), url: '/community#dm', tag: 'dm:' + user.id });
        } catch (e) { console.error('dm notify failed', e); }
      }
      return res.status(201).json({ message: msg });
    }

    // Edit a message: the author for up to 1 HOUR after sending, the team anytime.
    // React to a message. One per person per kind — clicking the same one again
    // takes it off, which is what everyone expects a reaction to do.
    if (req.method === 'POST' && req.body && req.body.action === 'react') {
      const KINDS = ['up', 'heart', 'idea', 'fire', 'celebrate', 'eyes'];
      const kind = String(req.body.kind || '');
      const messageId = Number(req.body.message_id);
      if (!KINDS.includes(kind) || !messageId) return res.status(400).json({ error: 'Bad reaction' });
      const [msg] = await sql`SELECT id, channel_id FROM messages WHERE id = ${messageId} AND deleted = FALSE`;
      if (!msg) return res.status(404).json({ error: 'Message not found' });
      const [ch] = await sql`SELECT * FROM channels WHERE id = ${msg.channel_id}`;
      if (!ch || !canSeeChannel(ch, user)) return res.status(403).json({ error: 'Not your channel' });
      const [existing] = await sql`SELECT 1 AS x FROM message_reactions
        WHERE message_id = ${messageId} AND user_id = ${user.id} AND kind = ${kind}`;
      if (existing) await sql`DELETE FROM message_reactions WHERE message_id = ${messageId} AND user_id = ${user.id} AND kind = ${kind}`;
      else await sql`INSERT INTO message_reactions (message_id, user_id, kind) VALUES (${messageId}, ${user.id}, ${kind}) ON CONFLICT DO NOTHING`;
      const rx = await sql`SELECT kind, COUNT(*)::int AS n, BOOL_OR(user_id = ${user.id}) AS mine
        FROM message_reactions WHERE message_id = ${messageId} GROUP BY kind`;
      return res.json({ success: true, reactions: rx });
    }

    if (req.method === 'POST' && req.body && req.body.action === 'edit_message') {
      const body = String(req.body.body || '').trim().slice(0, 4000);
      if (!body) return res.status(400).json({ error: 'Message required' });
      const [msg] = await sql`SELECT id, user_id, created_at FROM messages WHERE id = ${Number(req.body.message_id)} AND deleted = FALSE`;
      if (!msg) return res.status(404).json({ error: 'Message not found' });
      // Nobody edits another person's words, the team included (Dakotah, Nov
      // 19, 2026). The team may still delete a post; that is moderation.
      if (!user.id || msg.user_id !== user.id) return res.status(403).json({ error: 'You can only edit your own messages' });
      if (!isAdminReq && Date.now() - new Date(msg.created_at).getTime() > 3600 * 1000) return res.status(403).json({ error: 'Messages can be edited for 1 hour after sending' });
      const [updated] = await sql`UPDATE messages SET body = ${body}, edited_at = NOW() WHERE id = ${msg.id} RETURNING *`;
      return res.json({ message: updated });
    }

    // Team: post a poll into a channel (e.g. event interest in Announcements / Owner Lounge)
    if (req.method === 'POST' && req.body && req.body.action === 'create_poll') {
      if (!isAdminReq) return res.status(403).json({ error: 'Team only' });
      const { channel_id, question, options } = req.body;
      const opts = (Array.isArray(options) ? options : []).map(o => String(o).trim()).filter(Boolean).slice(0, 6);
      if (!channel_id || !question || opts.length < 2) return res.status(400).json({ error: 'Question and at least 2 options required' });
      const [msg] = await sql`
        INSERT INTO messages (channel_id, user_id, body, is_admin, poll, created_at)
        VALUES (${channel_id}, ${user.id}, ${String(question).trim().slice(0, 500)}, TRUE, ${JSON.stringify({ options: opts })}, NOW())
        RETURNING *`;
      return res.status(201).json({ message: msg });
    }

    // Anyone with channel access votes (single choice, changeable) — Basic readers included
    if (req.method === 'POST' && req.body && req.body.action === 'vote') {
      const { message_id, option_idx } = req.body;
      const [msg] = await sql`SELECT m.*, c.min_tier FROM messages m JOIN channels c ON c.id = m.channel_id WHERE m.id = ${Number(message_id)}`;
      if (!msg || !msg.poll) return res.status(404).json({ error: 'Poll not found' });
      if (user.rank < (TIER_RANK[msg.min_tier] ?? 1)) return res.status(403).json({ error: 'No access to this channel' });
      const idx = Number(option_idx);
      if (!(idx >= 0 && idx < (msg.poll.options || []).length)) return res.status(400).json({ error: 'Invalid option' });
      if (!user.id) return res.status(400).json({ error: 'Vote from a member account' });
      await sql`
        INSERT INTO poll_votes (message_id, user_id, option_idx, created_at)
        VALUES (${msg.id}, ${user.id}, ${idx}, NOW())
        ON CONFLICT (message_id, user_id) DO UPDATE SET option_idx = ${idx}`;
      return res.json({ success: true });
    }

    // Team: create a channel (max 10)
    if (req.method === 'POST' && req.body && req.body.action === 'create_channel') {
      if (!isAdminReq) return res.status(403).json({ error: 'Team only' });
      const { name, description, min_tier, admin_only_post, team_only } = req.body;
      if (!name || !String(name).trim()) return res.status(400).json({ error: 'Channel name required' });
      const [{ count }] = await sql`SELECT COUNT(*)::int AS count FROM channels`;
      if (count >= 10) return res.status(400).json({ error: 'Channel limit reached (10) — delete one first' });
      const clean = String(name).trim().slice(0, 40);
      const slug = clean.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'channel';
      const safeTier = ['Basic', 'Premium', 'Elite'].includes(min_tier) ? min_tier : 'Basic';
      const [ch] = await sql`
        INSERT INTO channels (slug, name, description, min_tier, admin_only_post, position, team_only, created_at)
        VALUES (${slug}, ${clean}, ${(description || '').slice(0, 200)}, ${safeTier}, ${!!admin_only_post}, ${count}, ${!!team_only}, NOW())
        ON CONFLICT (slug) DO NOTHING RETURNING *`;
      if (!ch) return res.status(409).json({ error: 'A channel with that name already exists' });
      return res.status(201).json({ channel: ch });
    }

    // Team: delete a channel (messages go with it)
    if (req.method === 'POST' && req.body && req.body.action === 'delete_channel') {
      if (!isAdminReq) return res.status(403).json({ error: 'Team only' });
      await sql`DELETE FROM channels WHERE id = ${Number(req.body.id)}`;
      return res.json({ success: true });
    }

    // POST { channel_id, body, parent_id? } — post a message or thread reply
    // Posting requires Premium+; Basic is read-only. Admins always post.
    if (req.method === 'POST') {
      const { channel_id, body, parent_id } = req.body;
      if (!isAdminReq && user.rank < TIER_RANK.Builder) {
        return res.status(403).json({ error: 'Posting opens with the Builder plan and above — Member includes read access' });
      }
      const text = (body || '').trim();
      if (!channel_id || !text) return res.status(400).json({ error: 'channel_id and body required' });
      if (text.length > 4000) return res.status(400).json({ error: 'Message too long' });
      const [channel] = await sql`SELECT * FROM channels WHERE id = ${channel_id}`;
      // Deal Questions is for one specific question, not the whole deal. A short
      // limit keeps it that way; the full picture belongs in an advisory call.
      if (channel?.slug === 'deal-questions' && !isAdminReq && !parent_id && text.length > 600) {
        return res.status(400).json({ error: 'Keep it to one specific question (600 characters). For the whole deal, book an advisory call.' });
      }
      if (!channel || !canSeeChannel(channel, user)) {
        return res.status(403).json({ error: 'No access to this channel' });
      }
      if (channel.admin_only_post && user.role !== 'admin') {
        return res.status(403).json({ error: 'Only the GroundUp team can post here' });
      }
      if (parent_id) {
        const [parent] = await sql`SELECT id, channel_id, parent_id FROM messages WHERE id = ${parent_id}`;
        if (!parent || parent.channel_id !== channel.id || parent.parent_id) {
          return res.status(400).json({ error: 'Invalid thread' });
        }
      }
      const [msg] = await sql`
        INSERT INTO messages (channel_id, user_id, parent_id, body, is_admin, created_at)
        VALUES (${channel_id}, ${user.id}, ${parent_id || null}, ${text}, ${user.role === 'admin'}, NOW())
        RETURNING *`;
      // @-mentions: "@Full Name" in the text tags that person; they get a bubble,
      // an in-site pop-up and (if on) a desktop notification, even in channels
      // they have muted.
      try {
        const names = [...new Set((text.match(/@([A-Za-z][\w.'-]*(?: [A-Za-z][\w.'-]*){0,3})/g) || []).map(m => m.slice(1).trim().toLowerCase()))];
        if (names.length) {
          // try the longest prefix of each candidate first: "@Gina Merritt said" → "gina merritt", then "gina"
          const found = new Map();
          for (const n of names) {
            const words = n.split(' ');
            for (let k = words.length; k >= 1 && !found.has(n); k--) {
              const cand = words.slice(0, k).join(' ');
              const [u] = await sql`SELECT id FROM users WHERE LOWER(name) = ${cand} AND membership_status = 'active' LIMIT 1`;
              if (u && u.id !== user.id) found.set(n, u.id);
            }
          }
          for (const uid of new Set(found.values())) {
            await sql`INSERT INTO mentions (user_id, message_id, channel_id, by_user_id) VALUES (${uid}, ${msg.id}, ${channel_id}, ${user.id || null}) ON CONFLICT DO NOTHING`;
            // Tagged = told, by email too. This is the only per-post email anyone gets.
            try {
              const [tu] = await sql`SELECT name, email FROM users WHERE id = ${uid}`;
              if (tu?.email) {
                const esc = (x) => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
                await sendEmail(tu.email, `${user.name || 'A member'} tagged you in #${channel.slug || channel.name}`,
                  `<h2 style="color:#161616;font-size:22px;margin:0 0 14px;">You were tagged in #${esc(channel.slug || channel.name)}</h2>
                   <p style="color:#444444;font-size:14px;line-height:1.8;"><strong style="color:#161616;">${esc(user.name || 'A member')}</strong> wrote:</p>
                   <p style="color:#333333;font-size:14px;line-height:1.8;background:#faf7f7;border-left:3px solid #b80101;border-radius:0 10px 10px 0;padding:14px 18px;">${esc(text.slice(0, 500))}${text.length > 500 ? '…' : ''}</p>
                   <p style="margin-top:18px;"><a href="https://community.drginamerritt.net/community" style="color:#b80101;font-weight:700;">Open the community →</a></p>`);
              }
            } catch (e) { console.error('mention email failed', e.message); }
            await sendPush(sql, [uid], { title: `${user.name || 'A member'} tagged you in #${channel.slug || channel.name}`, body: text.slice(0, 140), url: `/community#ch=${encodeURIComponent(channel.slug || '')}`, tag: 'mention:' + msg.id });
          }
        }
      } catch (e) { console.error('mentions failed', e.message); }
      // @channel (Dakotah, Dec 11: "all internal team members need to be able to
      // say @channel"): only the team. It tags everyone who can see this channel,
      // the same way a name tag does: bubble, desktop notification and email, even
      // where they have muted the channel. Members typing @channel get nothing.
      try {
        if (user.role === 'admin' && /(^|\s)@(channel|everyone)\b/i.test(text)) {
          const live = await courseChannelsLive(sql);
          let onRetainer = new Set();
          try { onRetainer = new Set((await sql`SELECT user_id FROM retainers WHERE status = 'active'`).map(r => r.user_id)); } catch {}
          const everyone = await sql`SELECT id, name, email, tier, role, partner_slug FROM users WHERE membership_status = 'active'`;
          const who = everyone.filter(u => u.id !== user.id).filter(u => {
            const admin = u.role === 'admin';
            const rank = admin || onRetainer.has(u.id) ? TIER_RANK.Elite : (TIER_RANK[u.tier] ?? 0);
            return canSeeChannel(channel, { ...u, rank, courseChannelsLive: admin ? true : live });
          });
          const esc = (x) => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
          const where = channel.slug || channel.name;
          const toEmail = [];
          for (const u of who) {
            const [row] = await sql`INSERT INTO mentions (user_id, message_id, channel_id, by_user_id) VALUES (${u.id}, ${msg.id}, ${channel_id}, ${user.id || null}) ON CONFLICT DO NOTHING RETURNING id`;
            if (row && u.email) toEmail.push(u);  // already tagged by name in this post: one email is enough
          }
          for (let i = 0; i < toEmail.length; i += 10) await Promise.allSettled(toEmail.slice(i, i + 10).map(async (u) => {
            try {
              await sendEmail(u.email, `${user.name || 'The GroundUp team'} posted to everyone in #${where}`,
                `<h2 style="color:#161616;font-size:22px;margin:0 0 14px;">New in #${esc(where)}</h2>
                 <p style="color:#444444;font-size:14px;line-height:1.8;"><strong style="color:#161616;">${esc(user.name || 'The GroundUp team')}</strong> wrote to everyone in the channel:</p>
                 <p style="color:#333333;font-size:14px;line-height:1.8;background:#faf7f7;border-left:3px solid #b80101;border-radius:0 10px 10px 0;padding:14px 18px;">${esc(text.slice(0, 500))}${text.length > 500 ? '…' : ''}</p>
                 <p style="margin-top:18px;"><a href="https://community.drginamerritt.net/community#ch=${encodeURIComponent(channel.slug || '')}" style="color:#b80101;font-weight:700;">Open the community →</a></p>`);
            } catch (e) { console.error('@channel email failed', e.message); }
          }));
          if (who.length) await sendPush(sql, who.map(u => u.id), { title: `${user.name || 'The GroundUp team'} posted to everyone in #${where}`, body: text.slice(0, 140), url: `/community#ch=${encodeURIComponent(channel.slug || '')}`, tag: 'channel:' + msg.id });
        }
      } catch (e) { console.error('@channel failed', e.message); }
      // The team gets the Friday community digest, and desktop notifications
      // while the site is open. Dakotah also gets an email for every post and
      // reply that is not from Dr. Merritt and not her own (Nov 19, 2026:
      // "send me an email every time someone sends a chat that isn't Gina").
      try {
        const mine = ['dakotah@dakjencreative.com', 'djmj@nreuv.com', 'dakjenenterprises@gmail.com', 'dakotahjennifer@gmail.com'];
        if (user.badge !== 'drmerritt' && !mine.includes(String(user.email || '').toLowerCase())) {
          const esc = (x) => String(x ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
          const who = user.name || 'GroundUp Team';
          await sendEmail(CHAT_ALERT_TO, `${who} posted in #${channel.slug || channel.name}`,
            `<h2 style="color:#161616;font-size:22px;margin:0 0 14px;">New ${parent_id ? 'reply' : 'post'} in #${esc(channel.slug || channel.name)}</h2>
             <p style="color:#444444;font-size:14px;line-height:1.8;"><strong style="color:#161616;">${esc(who)}</strong>${user.email ? ` (${esc(user.email)}, ${esc(user.role === 'admin' ? 'team' : user.tier)})` : ''} wrote:</p>
             <p style="color:#333333;font-size:14px;line-height:1.8;background:#faf7f7;border-left:3px solid #b80101;border-radius:0 10px 10px 0;padding:14px 18px;white-space:pre-wrap;">${esc(text)}</p>
             <p style="margin-top:18px;"><a href="https://community.drginamerritt.net/community" style="color:#b80101;font-weight:700;">Open the community →</a></p>`);
        }
      } catch (e) { console.error('chat alert failed', e.message); }
      // Dr. Merritt hears about every post and reply in the Owner spaces (any
      // channel only Owner members can enter: Owner Lounge, Deal Questions),
      // by email and on any device she has notifications on. Since Oct 13 she
      // only got the Friday digest, so a question in the Owner Lounge on Nov
      // 14 sat unanswered for five days (Dakotah, Nov 19, 2026).
      try {
        if (channel.min_tier === 'Elite' && !channel.team_only && user.badge !== 'drmerritt') {
          const [gina] = await sql`SELECT id, email FROM users WHERE badge = 'drmerritt' LIMIT 1`;
          if (gina?.email) {
            const esc = (x) => String(x ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
            const who = user.name || 'GroundUp Team';
            const where = channel.name || channel.slug;
            await sendEmail(gina.email, `${who} posted in ${where}`,
              `<h2 style="color:#161616;font-size:22px;margin:0 0 14px;">New ${parent_id ? 'reply' : 'post'} in ${esc(where)}</h2>
               <p style="color:#444444;font-size:14px;line-height:1.8;"><strong style="color:#161616;">${esc(who)}</strong> wrote:</p>
               <p style="color:#333333;font-size:14px;line-height:1.8;background:#faf7f7;border-left:3px solid #b80101;border-radius:0 10px 10px 0;padding:14px 18px;white-space:pre-wrap;">${esc(text)}</p>
               <p style="margin-top:18px;"><a href="https://community.drginamerritt.net/community#ch=${encodeURIComponent(channel.slug || '')}" style="color:#b80101;font-weight:700;">Open ${esc(where)} to reply →</a></p>`);
            await sendPush(sql, [gina.id], { title: `${who} posted in ${where}`, body: text.slice(0, 140), url: `/community#ch=${encodeURIComponent(channel.slug || '')}`, tag: 'owner:' + msg.id });
          }
        }
      } catch (e) { console.error('owner space alert failed', e.message); }
      return res.status(201).json({ message: { ...msg, author_name: user.role === 'admin' ? (user.name || 'GroundUp Team') : user.name, author_tier: user.tier, author_badge: user.badge || null, author_badges: user.badges || [], reply_count: 0 } });
    }

    // DELETE { id } — author or admin soft-deletes a message
    if (req.method === 'DELETE') {
      const { id } = req.body;
      if (!id) return res.status(400).json({ error: 'id required' });
      const [msg] = await sql`SELECT * FROM messages WHERE id = ${id}`;
      if (!msg) return res.status(404).json({ error: 'Not found' });
      const _adm = getAdmin(req);
      const isAdmin = !!_adm && !(_adm.viewer && req.method !== 'GET');
      if (!isAdmin && msg.user_id !== user.id) return res.status(403).json({ error: 'Not your message' });
      await sql`UPDATE messages SET deleted = TRUE WHERE id = ${id}`;
      return res.json({ success: true });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'Server error' });
  }
}
