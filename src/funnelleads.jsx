// Funnel Leads (team portal). Everyone who came in through a funnel page: the
// free Lunch & Learn seat, the year pass, the scoping call, the Full Project
// Intake, the Playbook, and the Get Started quiz. What they came for, how far
// they got, and what they have done since (Dakotah, Nov 20, 2026).
import { useEffect, useState } from "react";

const font = "'DM Sans', sans-serif";
const serif = "'Cormorant Garamond', serif";

export const CAME_FOR = {
  free_seat: { label: "Free Lunch & Learn seat", short: "Free seat", price: "Free" },
  year_pass: { label: "Lunch & Learn year pass", short: "Year pass", price: "$99.99" },
  scoping_call: { label: "Free scoping call", short: "Scoping call", price: "Free" },
  intake: { label: "Full Project Intake", short: "Intake", price: "$1,500" },
  playbook: { label: "The Playbook", short: "Playbook", price: "" },
  quiz: { label: "Get Started quiz", short: "Quiz", price: "Free" },
};
const STATUS = {
  signed_up: { label: "Signed up", color: "#555555", bg: "#efefef" },
  started_payment: { label: "Started payment, didn't finish", color: "#9a5b00", bg: "#fff3dc" },
  paid: { label: "Paid", color: "#13703a", bg: "#e3f6e9" },
};
const TIER_NAME = { Basic: "Member", Builder: "Builder", Premium: "Premium", Elite: "Owner", Partner: "Partner" };
const when = (d) => d ? new Date(d).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }) : "";
// "ad:direct:lunch" / "fb:spring:lunch" → where they came from, in words
// In plain words (Dakotah, Nov 30, 2026: "it's hard to know who came from where")
const FUNNEL_PAGE = { call: "the free call page (/go/call)", lunch: "the Lunch & Learn page (/go/lunch)", intake: "the intake page (/go/intake)", playbook: "the Playbook page (/go/playbook)", advisory: "the advisory page (/go/intake)", "get-started": "the Get Started quiz", "scoping-call": "the free call page (/go/call)" };
const fromWhere = (acq) => {
  if (!acq) return "Not recorded";
  const parts = String(acq).split(":").filter(Boolean);
  const page = FUNNEL_PAGE[parts[parts.length - 1]] || parts[parts.length - 1];
  if (parts.length === 1) return `Through ${page}`;
  if (parts[0] === "direct") return `Straight to ${page} (plain link, no tag)`;
  return `${page[0].toUpperCase() + page.slice(1)}, from a tagged link: ${parts.slice(0, -1).join(" · ")}`;
};
// Quiz outcome -> the plan it recommends (same map as api/_quiz_email.js)
const QUIZ_PLAN = { learn: "the Member plan", room: "the Builder plan", premium: "the Premium plan", owner: "the Owner plan", advisory: "the Full Project Intake", org: "an organization partnership", notyet: "a free Lunch & Learn seat" };
const STAGE_KEYS = [["phone", "Phone"], ["stage", "Where they are"], ["budget", "Estimated project budget"], ["about", "What they told us"]];

// listsMode (admin Lists page, Dakotah, Dec 1): each person sits on one list,
// and the Members list is the final destination, so anyone with an account is
// left off here. "Became members" still counts them, to show what converted.
function mergePeople(leads) {
  const by = new Map();
  for (const l of leads) {   // newest first from the API
    const k = String(l.email || "").toLowerCase();
    const p = by.get(k);
    if (!p) { by.set(k, { ...l, came_fors: [l.came_for], details: { ...(l.details || {}) } }); continue; }
    if (!p.came_fors.includes(l.came_for)) p.came_fors.push(l.came_for);
    for (const [dk, dv] of Object.entries(l.details || {})) if (p.details[dk] === undefined || p.details[dk] === "") p.details[dk] = dv;
    if (l.status === "started_payment") p.status = "started_payment";
    if (new Date(l.created_at) < new Date(p.first_at || p.created_at)) p.first_at = l.created_at;
  }
  return [...by.values()];
}

export default function FunnelLeadsPage({ listsMode = false }) {
  const [leads, setLeads] = useState(null);
  const [err, setErr] = useState(null);
  const [filter, setFilter] = useState("all");
  const [open, setOpen] = useState(null);
  useEffect(() => {
    fetch("/api/lunchlearn?funnel=1", { headers: { Authorization: "Bearer " + (sessionStorage.getItem("adminToken") || localStorage.getItem("guToken") || "") } })
      .then(r => r.ok ? r.json() : Promise.reject(new Error("Couldn't load funnel leads")))
      .then(d => setLeads(d.leads || []))
      .catch(e => { setErr(e.message); setLeads([]); });
  }, []);

  // One card per person (Dakotah, Dec 1: "this still isn't adding up"). Someone
  // who took the quiz and asked for a call was two cards; now their sign-ups
  // merge into one card with a badge for each, and every count is people.
  const everyone = mergePeople(leads || []);
  const all = listsMode ? everyone.filter(l => !l.user_id) : everyone;
  const counts = all.reduce((m, l) => { for (const c of l.came_fors) m[c] = (m[c] || 0) + 1; return m; }, {});
  const shown = filter === "all" ? all : filter === "unpaid" ? all.filter(l => l.status === "started_payment") : all.filter(l => l.came_fors.includes(filter));
  const people = all.length;
  const becameMembers = new Set(everyone.filter(l => l.tier && l.tier !== "Free" && l.membership_status === "active").map(l => l.email)).size;

  const csv = () => {
    const rows = shown.map(l => [l.name, l.email, l.came_fors.map(c => (CAME_FOR[c] || {}).label || c).join(" + "), (STATUS[l.status] || {}).label || l.status, when(l.created_at), fromWhere(l.acquisition),
      l.details?.phone || "", l.details?.stage || "", l.details?.budget || "", l.details?.about || "", l.details?.read || "",
      l.user_id ? "Yes" : "No", l.tier && l.tier !== "Free" ? (TIER_NAME[l.tier] || l.tier) : "", l.rsvps || 0]);
    const out = [["Name", "Email", "Came for", "Status", "Date (ET)", "Came from", "Phone", "Where they are", "Estimated budget", "What they told us", "Quiz read", "Has account", "Member plan", "Lunch & Learn RSVPs"], ...rows]
      .map(r => r.map(c => `"${String(c ?? "").replace(/"/g, '""')}"`).join(",")).join("\n");
    const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([out], { type: "text/csv" })); a.download = "funnel-leads.csv"; a.click();
  };

  const chip = (key, label, n) => (
    <button key={key} onClick={() => setFilter(key)} style={{ background: filter === key ? "#b80101" : "#ffffff", color: filter === key ? "#ffffff" : "#444444", border: "1px solid " + (filter === key ? "#b80101" : "#e0d8cc"), borderRadius: 99, padding: "7px 14px", fontFamily: font, fontWeight: 700, fontSize: 12.5, cursor: "pointer" }}>
      {label}{n !== undefined ? ` · ${n}` : ""}
    </button>
  );

  return (
    <div>
      <div style={{ fontSize: 10, color: "#b80101", fontWeight: 700, letterSpacing: "2px", textTransform: "uppercase", fontFamily: font, marginBottom: 6 }}>Team</div>
      <h1 style={{ fontFamily: serif, fontWeight: 700, fontSize: "clamp(30px,4.5vw,42px)", color: "#161616", margin: "0 0 8px" }}>{listsMode ? "Funnel list" : "Funnel Leads"}</h1>
      <p style={{ color: "#666666", fontSize: 13.5, fontFamily: font, lineHeight: 1.7, margin: "0 0 18px", maxWidth: 640 }}>
        {listsMode
          ? "Everyone who came in through a funnel page and hasn't made an account yet. Once they make one, they move to the Members list."
          : <>Everyone who came in through a funnel page (the free Lunch &amp; Learn seat, the year pass, the scoping call, the Full Project Intake, the Playbook, or the Get Started quiz). What they came for, how far they got, and whether they have made an account, RSVPed, or become a member since.</>}
      </p>

      {leads === null ? (
        <div style={{ color: "#9a9a9a", fontSize: 13, fontFamily: font }}>Loading…</div>
      ) : (
        <>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))", gap: 10, marginBottom: 16 }}>
            {[["People", people], ["Free seats", counts.free_seat || 0], ["Started payment, didn't finish", all.filter(l => l.status === "started_payment").length], [listsMode ? "Moved to Members (not in these counts)" : "Became members", becameMembers]].map(([t, n]) => (
              <div key={t} style={{ background: "#ffffff", border: "1px solid #e6e0d6", borderRadius: 12, padding: "14px 16px" }}>
                <div style={{ fontSize: 10.5, color: "#8a8a8a", fontWeight: 700, letterSpacing: "1px", textTransform: "uppercase", fontFamily: font, marginBottom: 6 }}>{t}</div>
                <div style={{ fontFamily: serif, fontWeight: 700, fontSize: 28, color: "#161616", lineHeight: 1, fontVariantNumeric: "tabular-nums" }}>{n}</div>
              </div>
            ))}
          </div>

          <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 14, alignItems: "center" }}>
            {chip("all", "Everyone", all.length)}
            {Object.keys(CAME_FOR).filter(k => counts[k]).map(k => chip(k, CAME_FOR[k].short, counts[k]))}
            {all.some(l => l.status === "started_payment") && chip("unpaid", "Didn't finish paying", all.filter(l => l.status === "started_payment").length)}
            {shown.length > 0 && <button onClick={csv} style={{ marginLeft: "auto", background: "none", border: "1px solid #e0d8cc", color: "#444444", borderRadius: 8, padding: "7px 12px", fontFamily: font, fontWeight: 700, fontSize: 12, cursor: "pointer" }}>Download CSV</button>}
          </div>

          {err && <div style={{ color: "#b80101", fontSize: 13, fontFamily: font, marginBottom: 12 }}>{err}</div>}
          {shown.length === 0 ? (
            <div style={{ background: "#ffffff", border: "1px solid #e6e0d6", borderRadius: 12, padding: 32, textAlign: "center", color: "#9a9a9a", fontSize: 13, fontFamily: font }}>No funnel leads here yet.</div>
          ) : shown.map(l => {
            const st = STATUS[l.status] || STATUS.signed_up;
            const member = l.tier && l.tier !== "Free" && l.membership_status === "active";
            const isOpen = open === l.id;
            const extra = STAGE_KEYS.filter(([k]) => l.details?.[k]);
            const answers = Array.isArray(l.details?.answers) ? l.details.answers : [];
            return (
              <div key={l.email || l.id} style={{ background: "#ffffff", border: "1px solid " + (isOpen ? "#b8010150" : "#e6e0d6"), borderRadius: 12, padding: "14px 16px", marginBottom: 8 }}>
                <div onClick={() => setOpen(isOpen ? null : l.id)} style={{ display: "flex", flexWrap: "wrap", alignItems: "flex-start", gap: "8px 14px", cursor: "pointer" }}>
                  <div style={{ flex: "1 1 200px", minWidth: 0 }}>
                    <div style={{ color: "#161616", fontSize: 15, fontWeight: 800, fontFamily: font }}>{l.name || "(no name)"} <span style={{ color: "#9a9a9a", fontSize: 11, display: "inline-block", transform: isOpen ? "rotate(180deg)" : "none" }}>▾</span></div>
                    <div style={{ color: "#777777", fontSize: 12.5, fontFamily: font, overflowWrap: "anywhere" }}>{l.email}</div>
                  </div>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
                    {l.came_fors.map(c => { const b = CAME_FOR[c] || { label: c }; return <span key={c} style={{ background: "#fbeaea", color: "#8a0000", fontSize: 11.5, fontWeight: 800, fontFamily: font, borderRadius: 99, padding: "4px 10px" }}>{b.label}{b.price ? ` · ${b.price}` : ""}</span>; })}
                    <span style={{ background: st.bg, color: st.color, fontSize: 11.5, fontWeight: 800, fontFamily: font, borderRadius: 99, padding: "4px 10px" }}>{st.label}</span>
                  </div>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "4px 16px", marginTop: 8, color: "#666666", fontSize: 12, fontFamily: font }}>
                  <span>{l.first_at ? `First came in ${when(l.first_at)} · latest ${when(l.created_at)}` : when(l.created_at)}</span>
                  <span>From: {fromWhere(l.acquisition)}</span>
                  <span>{member ? <strong style={{ color: "#13703a" }}>Member · {TIER_NAME[l.tier] || l.tier}</strong> : l.user_id ? "Has an account, no plan" : "No account"}</span>
                  {l.rsvps > 0 && <span>RSVPed to {l.rsvps} Lunch &amp; Learn{l.rsvps === 1 ? "" : "s"}</span>}
                </div>
                {/* Quiz result on the card itself (Dakotah, Dec 1: "I need to see quiz
                    responses"), with the answers one click away. */}
                {(l.details?.read || answers.length > 0) && (
                  <div style={{ marginTop: 10, background: "#faf6f0", border: "1px solid #eee7dd", borderRadius: 8, padding: "8px 12px", fontFamily: font, fontSize: 13, color: "#222222", display: "flex", flexWrap: "wrap", gap: "6px 14px", alignItems: "center" }}>
                    {l.details?.read && <span><span style={{ color: "#8a8a8a", fontWeight: 700, letterSpacing: "0.5px", textTransform: "uppercase", fontSize: 10.5 }}>Quiz result</span>{" "}<strong>{l.details.read}</strong>{QUIZ_PLAN[l.details?.outcome] ? <span style={{ color: "#666666" }}> · points to {QUIZ_PLAN[l.details.outcome]}</span> : null}</span>}
                    {answers.length > 0 && <button onClick={() => setOpen(isOpen ? null : l.id)} style={{ marginLeft: "auto", background: "none", border: "1px solid #d8cfc2", color: "#8a0000", borderRadius: 7, padding: "4px 10px", fontFamily: font, fontWeight: 700, fontSize: 12, cursor: "pointer" }}>{isOpen ? "Hide their answers" : `See their quiz answers (${answers.length})`}</button>}
                  </div>
                )}
                {isOpen && (
                  <div style={{ borderTop: "1px solid #eee7dd", marginTop: 12, paddingTop: 12, display: "grid", gap: 8 }}>
                    {extra.length === 0 && answers.length === 0 && <div style={{ color: "#9a9a9a", fontSize: 12.5, fontFamily: font }}>This page only asked for their name and email.</div>}
                    {extra.map(([k, t]) => (
                      <div key={k} style={{ fontSize: 13, fontFamily: font, lineHeight: 1.6 }}><span style={{ color: "#8a8a8a", fontWeight: 700, letterSpacing: "0.5px", textTransform: "uppercase", fontSize: 10.5 }}>{t}</span><br /><span style={{ color: "#222222", whiteSpace: "pre-wrap" }}>{l.details[k]}</span></div>
                    ))}
                    {answers.map((a, i) => (
                      <div key={i} style={{ fontSize: 12.5, fontFamily: font, lineHeight: 1.6 }}><span style={{ color: "#8a8a8a" }}>{a.q}</span><br /><strong style={{ color: "#222222" }}>{a.a}</strong></div>
                    ))}
                    {l.status === "started_payment" && <div style={{ color: "#9a5b00", fontSize: 12.5, fontFamily: font }}>They opened the payment page on {when(l.updated_at)} and did not finish.</div>}
                  </div>
                )}
              </div>
            );
          })}
        </>
      )}
    </div>
  );
}
