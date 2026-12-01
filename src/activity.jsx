// Activity (team portal). When members sign in, come back, open pages and
// lessons, and how long they read (Dakotah, Dec 1, 2026: "so we can see when
// people use, read, sign in"). Team accounts are never logged.
import { useEffect, useMemo, useState } from "react";
import COURSE_CATALOG from "./courseCatalog.js";

const font = "'DM Sans', sans-serif";
const serif = "'Cormorant Garamond', serif";
const TIER_NAME = { Free: "Free", Basic: "Member", Builder: "Builder", Premium: "Premium", Elite: "Owner" };
const ET = { timeZone: "America/New_York" };
const dayKey = (d) => new Date(d).toLocaleDateString("en-US", { ...ET, weekday: "long", month: "long", day: "numeric" });
const time = (d) => new Date(d).toLocaleTimeString("en-US", { ...ET, hour: "numeric", minute: "2-digit" });
const ago = (d) => {
  if (!d) return "Never";
  const m = Math.round((Date.now() - new Date(d).getTime()) / 60000);
  if (m < 2) return "Just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} hr ago`;
  const days = Math.round(h / 24);
  return days === 1 ? "Yesterday" : `${days} days ago`;
};
const mins = (s) => !s ? "" : s < 60 ? `${s} sec` : `${Math.round(s / 60)} min`;
const lessonTitle = (courseId, idx) => {
  const c = COURSE_CATALOG.find(x => x.id === courseId);
  const l = c?.lessons?.[idx];
  return c ? `${c.title.split(":")[0]} › ${l ? l.title : `Lesson ${idx + 1}`}` : `${courseId} lesson ${idx + 1}`;
};
const rsvpWhen = (k) => { const d = new Date(k); return isNaN(d) ? k : d.toLocaleDateString("en-US", { ...ET, month: "short", day: "numeric" }); };

// What each event says, and which filter it belongs to
const KIND = {
  sign_in: { group: "signin", dot: "#13703a", text: () => "signed in" },
  visit: { group: "signin", dot: "#6aa27e", text: () => "came back (already signed in)" },
  page: { group: "pages", dot: "#9a9a9a", text: (e) => `opened ${e.label || e.path}` },
  lesson_open: { group: "lessons", dot: "#b80101", text: (e) => <>opened <strong style={{ color: "#161616" }}>{e.label}</strong>{e.seconds >= 5 ? <> · read for {mins(e.seconds)}</> : null}</> },
  lesson_done: { group: "lessons", dot: "#7a0000", text: (e) => <>marked complete: <strong style={{ color: "#161616" }}>{e.label || lessonTitle(e.course_id, e.lesson_idx)}</strong></> },
  rsvp: { group: "other", dot: "#9a5b00", text: (e) => `RSVP'd to the Lunch & Learn on ${rsvpWhen(e.label)}` },
  joined: { group: "other", dot: "#161616", text: (e) => `created their account (${TIER_NAME[e.label] || e.label})` },
};
const FILTERS = [["all", "Everything"], ["signin", "Sign-ins"], ["lessons", "Lessons"], ["pages", "Pages"], ["other", "Joined & RSVPs"]];

export default function ActivityPage() {
  const [data, setData] = useState(null);
  const [err, setErr] = useState("");
  const [person, setPerson] = useState(null);
  const [filter, setFilter] = useState("all");
  const [sort, setSort] = useState("recent");

  const load = () => {
    setErr("");
    const tok = sessionStorage.getItem("adminToken") || localStorage.getItem("guToken") || "";
    fetch("/api/users?activity=1" + (person ? `&user=${person}` : ""), { headers: { Authorization: "Bearer " + tok } })
      .then(r => r.ok ? r.json() : r.json().then(j => { throw new Error(j.error || "Could not load activity"); }))
      .then(setData).catch(e => setErr(e.message));
  };
  useEffect(load, [person]);

  const members = data?.members || [];
  const byId = useMemo(() => new Map(members.map(m => [m.id, m])), [members]);
  const sorted = useMemo(() => {
    const list = [...members];
    if (sort === "recent") list.sort((a, b) => new Date(b.last_active || 0) - new Date(a.last_active || 0));
    if (sort === "reading") list.sort((a, b) => b.read_seconds - a.read_seconds || b.lessons_completed - a.lessons_completed);
    if (sort === "quiet") list.sort((a, b) => new Date(a.last_active || a.created_at) - new Date(b.last_active || b.created_at));
    return list;
  }, [members, sort]);
  const now = Date.now();
  const within = (m, days) => m.last_active && now - new Date(m.last_active).getTime() < days * 86400000;
  const activeToday = members.filter(m => within(m, 1)).length;
  const active7 = members.filter(m => within(m, 7)).length;
  const never = members.filter(m => !m.last_active).length;

  const events = (data?.events || []).filter(e => filter === "all" || KIND[e.kind]?.group === filter);
  const days = [];
  for (const e of events) {
    const k = dayKey(e.at);
    if (!days.length || days[days.length - 1].k !== k) days.push({ k, items: [] });
    days[days.length - 1].items.push(e);
  }
  const who = person ? byId.get(person) : null;
  const since = data?.tracking_since ? new Date(data.tracking_since).toLocaleDateString("en-US", { ...ET, month: "long", day: "numeric" }) : "today";

  const th = { textAlign: "left", padding: "10px 12px", fontSize: 10.5, color: "#8a8a8a", fontWeight: 700, letterSpacing: "1px", textTransform: "uppercase", fontFamily: font, borderBottom: "1px solid #e6e0d6", whiteSpace: "nowrap" };
  const td = { padding: "10px 12px", fontSize: 13, color: "#444444", fontFamily: font, borderBottom: "1px solid #f0ebe3", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" };
  const pill = (on) => ({ background: on ? "#161616" : "#ffffff", color: on ? "#ffffff" : "#444444", border: "1px solid " + (on ? "#161616" : "#e0d8cc"), borderRadius: 999, padding: "6px 12px", fontFamily: font, fontWeight: 700, fontSize: 12, cursor: "pointer" });

  return (
    <div>
      <div style={{ fontSize: 10, color: "#b80101", fontWeight: 700, letterSpacing: "2px", textTransform: "uppercase", fontFamily: font, marginBottom: 6 }}>Team</div>
      <h1 style={{ fontFamily: serif, fontWeight: 700, fontSize: "clamp(30px,4.5vw,42px)", color: "#161616", margin: "0 0 8px" }}>Activity</h1>
      <p style={{ color: "#666666", fontSize: 13.5, fontFamily: font, lineHeight: 1.7, margin: "0 0 18px", maxWidth: 680 }}>
        When members sign in, come back, open pages and lessons, and how long each lesson stayed on their screen. Team accounts are left out.
        Sign-ins, pages and reading time are recorded from {since} on; before that, only accounts created, lessons marked complete and Lunch &amp; Learn RSVPs were kept.
      </p>

      {err && <div style={{ color: "#b80101", fontSize: 13, fontFamily: font, marginBottom: 12 }}>{err} <button onClick={load} style={{ ...pill(false), marginLeft: 8 }}>Try again</button></div>}
      {data === null ? (
        !err && <div style={{ color: "#9a9a9a", fontSize: 13, fontFamily: font }}>Loading…</div>
      ) : (
        <>
          {!person && (
            <>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))", gap: 10, marginBottom: 18 }}>
                {[["Members", members.length], ["Active in the last day", activeToday], ["Active this week", active7], ["No activity since joining", never]].map(([t, n]) => (
                  <div key={t} style={{ background: "#ffffff", border: "1px solid #e6e0d6", borderRadius: 12, padding: "14px 16px" }}>
                    <div style={{ fontSize: 10.5, color: "#8a8a8a", fontWeight: 700, letterSpacing: "1px", textTransform: "uppercase", fontFamily: font, marginBottom: 6 }}>{t}</div>
                    <div style={{ fontFamily: serif, fontWeight: 700, fontSize: 28, color: "#161616", lineHeight: 1, fontVariantNumeric: "tabular-nums" }}>{n}</div>
                  </div>
                ))}
              </div>

              <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", marginBottom: 10 }}>
                <div style={{ fontFamily: serif, fontWeight: 700, fontSize: 22, color: "#161616", marginRight: "auto" }}>Members</div>
                <span style={{ fontSize: 12, color: "#8a8a8a", fontFamily: font }}>Sort:</span>
                {[["recent", "Most recent"], ["reading", "Most reading"], ["quiet", "Quietest"]].map(([k, t]) => <button key={k} onClick={() => setSort(k)} style={pill(sort === k)}>{t}</button>)}
              </div>
              <div style={{ background: "#ffffff", border: "1px solid #e6e0d6", borderRadius: 12, overflowX: "auto", marginBottom: 28 }}>
                <table style={{ borderCollapse: "collapse", width: "100%", minWidth: 760 }}>
                  <thead><tr>
                    <th style={th}>Member</th><th style={th}>Plan</th><th style={th}>Last active</th><th style={th}>Sign-ins (30 days)</th>
                    <th style={th}>Days active (30)</th><th style={th}>Lessons opened</th><th style={th}>Reading time</th><th style={th}>Completed</th>
                  </tr></thead>
                  <tbody>
                    {sorted.map(m => (
                      <tr key={m.id} onClick={() => { setPerson(m.id); setFilter("all"); window.scrollTo({ top: 0 }); }} style={{ cursor: "pointer" }} title="See everything this person did">
                        <td style={{ ...td, whiteSpace: "normal", minWidth: 180 }}>
                          <div style={{ color: "#161616", fontWeight: 800 }}>{m.name || "(no name)"}</div>
                          <div style={{ color: "#8a8a8a", fontSize: 11.5 }}>Joined {new Date(m.created_at).toLocaleDateString("en-US", { ...ET, month: "short", day: "numeric" })}</div>
                        </td>
                        <td style={td}>{TIER_NAME[m.tier] || m.tier}{m.membership_status !== "active" ? <span style={{ color: "#b80101" }}> · {m.membership_status}</span> : null}</td>
                        <td style={{ ...td, color: m.last_active ? (within(m, 7) ? "#13703a" : "#444444") : "#b80101", fontWeight: 700 }}>{ago(m.last_active)}</td>
                        <td style={td}>{m.sign_ins_30 || "—"}</td>
                        <td style={td}>{m.days_active_30 || "—"}</td>
                        <td style={td}>{m.lessons_opened || "—"}</td>
                        <td style={td}>{mins(m.read_seconds) || "—"}</td>
                        <td style={td}>{m.lessons_completed || "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}

          {who && (
            <div style={{ background: "#ffffff", border: "1px solid #b8010150", borderRadius: 12, padding: "16px 18px", marginBottom: 18 }}>
              <button onClick={() => setPerson(null)} style={{ ...pill(false), marginBottom: 12 }}>← All members</button>
              <div style={{ fontFamily: serif, fontWeight: 700, fontSize: 26, color: "#161616" }}>{who.name}</div>
              <div style={{ color: "#777777", fontSize: 12.5, fontFamily: font, marginBottom: 12, overflowWrap: "anywhere" }}>{who.email} · {TIER_NAME[who.tier] || who.tier} · last active {ago(who.last_active).toLowerCase()}</div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: "6px 22px", fontSize: 13, color: "#444444", fontFamily: font }}>
                <span><strong style={{ color: "#161616" }}>{who.sign_ins_30}</strong> sign-ins in 30 days</span>
                <span><strong style={{ color: "#161616" }}>{who.days_active_30}</strong> days active</span>
                <span><strong style={{ color: "#161616" }}>{who.lessons_opened}</strong> lessons opened</span>
                <span><strong style={{ color: "#161616" }}>{mins(who.read_seconds) || "0 min"}</strong> reading</span>
                <span><strong style={{ color: "#161616" }}>{who.lessons_completed}</strong> marked complete</span>
              </div>
            </div>
          )}

          <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", marginBottom: 12 }}>
            <div style={{ fontFamily: serif, fontWeight: 700, fontSize: 22, color: "#161616", marginRight: "auto" }}>{who ? "Everything they did" : "Latest activity"}</div>
            {FILTERS.map(([k, t]) => <button key={k} onClick={() => setFilter(k)} style={pill(filter === k)}>{t}</button>)}
            <button onClick={load} style={pill(false)}>Refresh</button>
          </div>
          {days.length === 0 ? (
            <div style={{ background: "#ffffff", border: "1px solid #e6e0d6", borderRadius: 12, padding: 32, textAlign: "center", color: "#9a9a9a", fontSize: 13, fontFamily: font }}>Nothing here yet.</div>
          ) : days.map(d => (
            <div key={d.k} style={{ marginBottom: 16 }}>
              <div style={{ fontSize: 11, color: "#8a8a8a", fontWeight: 700, letterSpacing: "1.5px", textTransform: "uppercase", fontFamily: font, margin: "0 0 6px" }}>{d.k}</div>
              <div style={{ background: "#ffffff", border: "1px solid #e6e0d6", borderRadius: 12 }}>
                {d.items.map((e, i) => {
                  const k = KIND[e.kind] || { dot: "#9a9a9a", text: () => e.kind };
                  const m = byId.get(e.user_id);
                  return (
                    <div key={i} style={{ display: "flex", gap: 12, alignItems: "baseline", padding: "9px 14px", borderTop: i ? "1px solid #f0ebe3" : "none", fontFamily: font, fontSize: 13, color: "#444444" }}>
                      <span style={{ color: "#8a8a8a", fontSize: 12, width: 64, flexShrink: 0, fontVariantNumeric: "tabular-nums" }}>{time(e.at)}</span>
                      <span style={{ width: 8, height: 8, borderRadius: 4, background: k.dot, flexShrink: 0, transform: "translateY(-1px)" }} />
                      <span style={{ minWidth: 0, overflowWrap: "anywhere", lineHeight: 1.55 }}>
                        {!who && <button onClick={() => setPerson(e.user_id)} style={{ background: "none", border: "none", padding: 0, color: "#161616", fontWeight: 800, fontFamily: font, fontSize: 13, cursor: "pointer" }}>{m?.name || "A member"}</button>}{!who && " "}
                        {who ? (() => { const t = k.text(e); return typeof t === "string" ? t[0].toUpperCase() + t.slice(1) : t; })() : k.text(e)}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </>
      )}
    </div>
  );
}
