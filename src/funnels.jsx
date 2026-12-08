// Ad funnels: one page, one offer, one button. No nav, no footer, nothing to
// wander off to. Built phone-first — the button rides along at the bottom of
// the screen — and each page sells something real: the Playbook (read in the
// portal), a free seat at the next live Lunch & Learn, or the Full Project
// Intake. Buying needs only an email; the purchase makes the account.
import React, { useEffect, useMemo, useState } from "react";
import { getMember, getMemberToken } from "./member.jsx";

const font = "'DM Sans', sans-serif";
const serif = "'Cormorant Garamond', serif";
const RED = "#b80101";

// Everything we know about where this visitor came from, kept for the whole visit
export function acquisitionTag(page) {
  try {
    const q = new URLSearchParams(window.location.search);
    const parts = [q.get("utm_source"), q.get("utm_campaign") || q.get("utm_content")].filter(Boolean);
    const key = "guAcq:" + page;
    if (parts.length) sessionStorage.setItem(key, parts.join(":").slice(0, 80));
    const saved = sessionStorage.getItem(key);
    return (saved ? saved + ":" : "direct:") + page;
  } catch { return "direct:" + page; }
}
const pixel = (event, data) => { try { if (typeof window.fbq === "function") window.fbq("track", event, data || {}); } catch {} };

const OFFERS = {
  playbook: {
    page: "playbook", eyebrow: "The Developer's Playbook",
    headline: ["Everything you need to get your deal done,", "in one place, in your hands."],
    sub: "Thirty years and $2B of deals worked on, written down so you never have to guess again. What has to be true at construction closing, which draws the lender inspects, how the equity pay-in meets the construction loan, what cost certification needs, the conditions to conversion. The judgment that is not in any QAP or textbook, organized so you open the phase you are in and know exactly what to do next. Experienced developers keep this to themselves. We are putting it in your hands.",
    image: "/opt/nannie-helen.webp", imageAlt: "Nannie Helen at 4800, Washington, DC",
    proof: [["$6B+", "underwritten"], ["8,000+", "units built"], ["30+", "years in the work"]],
    bullets: [
      "Organized to be looked up, not read once: nine phases in execution order, so you always know your next move, from site control through year fifteen",
      "The pre-closing, pre-construction and pre-conversion checklists, exactly as run on 9410 Hough (fourteen sources) and the Beacon Center (three closings, one building), so you walk into every milestone prepared",
      "The judgment nobody teaches: what goes hard and when, how far to carry drawings before the stack is committed, what to concede to a lender and what never to. Confidence in every hard conversation",
      "Always current in your GroundUp account. When the practice changes, your Playbook changes with it. You are never working from old information",
    ],
    // Not on sale yet (no playbook product exists). "soon" mode shows a
    // coming-soon card in place of the buy form and points at the waitlist.
    cta: "Coming soon", priceNote: "Coming soon · the working reference for developers with deals in motion", mode: "soon", item: "playbook",
    faq: [
      ["Who is this for?", "Anyone building, or getting ready to build. If you have been to a closing it will sharpen you. If you have not, it shows you what the room expects before you walk in. Owner's reps, lenders and syndicators use it too."],
      ["How do I use it?", "Like a reference. You do not read it front to back; you open the phase you are in and run the checklist. Before a closing, before a draw, before conversion, before the next hard conversation."],
      ["Is it a download?", "It lives in your GroundUp account and you read it there, so it stays current. Owner members can also download it."],
      ["Do I need a membership?", "No. Once it is out you can buy it on its own. If you join later, it is already in your account."],
      ["Refunds?", "Digital products are non-refundable once access is delivered."],
    ],
    success: { title: "The Playbook is yours.", body: "Check your email: we made you a GroundUp account and sent a link to set your password. The Playbook is waiting under Shop → My documents. Open it to the phase you are in and get moving." },
  },
  lunch: {
    page: "lunch", eyebrow: "A free seat · live Lunch & Learn",
    headline: ["One hour, one topic,", "and you leave knowing exactly what to do."],
    sub: "Every live Lunch & Learn takes one thing that stands between a developer and the next closing: sizing the gap when credit pricing moves, what a lender will and will not give on a construction loan, structuring a JV so your guarantee is protected, reading a QAP for score. Dr. Gina Merritt, thirty years and $2B of deals worked on, takes it apart from buildings she has built, then takes your questions on your own situation. You walk out with the answer and the standing to act on it. Normally $39.99. Your first seat is free.",
    image: "/opt/hough-exterior-crop.webp", imageWide: true, imageAlt: "9410 Hough, Cleveland — a real deal, taken apart live",
    proof: [["$2B+", "in deals behind the advice"], ["1 hr", "one topic, live"], ["Q&A", "on your situation"]],
    bullets: [
      "One topic per session, taught from real buildings with the real numbers, by someone who has sat on every side of the table",
      "Bring your own situation. The Q&A is for your deal: your gap, your term sheet, your partner question. You will leave with an answer",
      "The recording is yours after, to come back to the day you need it",
      "Attend and get 25% off your first month if you join GroundUp. This hour is the start",
    ],
    cta: "Save my free seat →", priceNote: "Free · normally $39.99", mode: "lead", item: "lnl",
    faq: [
      ["Who is this for?", "Anyone serious about getting a deal done: developers at any stage, and the lenders, syndicators and consultants beside them. If some of the vocabulary is new, come anyway. You will pick it up fast, and the courses inside GroundUp fill in the rest."],
      ["What are the topics?", "They change each session and are posted on the Lunch & Learn page: financing, structuring, entitlements, construction, operations. The next session's topic is in its title."],
      ["Is it really free?", "Yes. You get a one-time code by email, create a free account, enter the code, and RSVP. No card."],
      ["When is it?", "Dates are on the Lunch & Learn page once you are in. Sessions run about an hour, 11 AM Eastern, on Zoom."],
      ["What if I can't make it live?", "RSVP anyway. The recording is sent to everyone who held a seat."],
    ],
    success: { title: "Your seat is saved.", body: "Your code is on its way by email, with the three steps to claim it. Check your inbox (and the promotions tab)." },
  },
  call: {
    page: "call", eyebrow: "Free scoping call · 20 minutes",
    headline: ["Your deal can get done.", "Twenty minutes shows you how."],
    sub: "Tell us what you are building, the budget you want to stay within, your timeline, and the problem in front of you. Twenty minutes with the GroundUp team and you leave knowing your next step and the right help for it: a course or membership, office hours with Dr. Merritt, a Senior Advisor retainer, or her Full Project Intake.",
    image: "/opt/beacon-center.webp", imageAlt: "The Beacon Center, Washington, DC",
    proof: [["$2B+", "in deals behind the advice"], ["20 min", "to a clear next step"], ["$0", "no card, no pitch"]],
    bullets: [
      "A short conversation about your project: what you are building, your budget, your timeline, and what is in the way",
      "A clear read on what kind of help fits: a course or membership, office hours with Dr. Merritt, a Senior Advisor retainer, or the Full Project Intake",
      "If the intake is the right next step, we tell you what to gather so her time on your project counts",
      "If it needs less than that, we say so and point you to the fastest path. Nobody gets sold what they do not need",
    ],
    cta: "Book my free call →", priceNote: "Free · 20 minutes · with the GroundUp team", mode: "call", item: "scoping",
    faq: [
      ["Who is this for?", "Anyone with a deal, a site, an idea, or a decision in front of them. Just getting started? Come anyway. We will tell you honestly where you stand and what gets you to the next milestone."],
      ["Who will I talk to?", "A member of the GroundUp team who works inside Dr. Merritt's advisory practice and knows which level of help fits the problem."],
      ["Is this a call with Dr. Merritt?", "Not this one. Her time is booked through the Full Project Intake and the Senior Advisor retainer. This call is how you get to her prepared, with the right documents and the right question, so her time on your deal counts."],
      ["What should I bring?", "The basics: what you are building and where, the budget you want to stay within, your timeline, and the problem you need solved. No documents needed. We just need to understand the problem."],
    ],
    success: { title: "You're on the list.", body: "Check your email for the booking link and pick a time that works. Come with whatever you have. By the end of the call you will know your next step." },
  },
  // /go/intake (Dakotah, Nov 30, 2026): tell them we do advisory, explain the
  // Senior Advisor retainer with its price range, and book the free scoping call.
  advisory: {
    page: "advisory", eyebrow: "Senior Advisor · Dr. Gina Merritt",
    headline: ["Dr. Merritt in your corner,", "month after month."],
    sub: "GroundUp's advisory practice puts Dr. Gina Merritt on your project as your Senior Advisor. Thirty years and $2B of deals worked on, brought to wherever you are: a live deal, one you are trying to get off the ground, or the question you need her on. She works through it with you as it moves, gets you ready for the lender and partner meetings, and is a direct line between sessions. Start with a free 20-minute scoping call with our team, and we will figure out together what you need.",
    image: "/opt/nannie-helen.webp", imageAlt: "Nannie Helen at 4800, Washington, DC",
    proof: [["$3,025–$7,700", "a month, by hours"], ["5–15 hrs", "with her each month"], ["$1,500", "intake, credited to month one"]],
    bullets: [
      "Start with a free 20-minute scoping call with the GroundUp team. We learn where you are and what you need, and tell you honestly whether advisory fits or something lighter will get you there faster",
      "If advisory fits, the Full Project Intake ($1,500) comes first: Dr. Merritt takes in your project and tells you what you missed and what to do next. The $1,500 credits in full toward your first month",
      "Then the retainer: 5 hours a month for $3,025, 10 hours for $5,500, or 15 hours for $7,700. Deal and site review as you go, capital stack and lender prep, negotiation prep before your key meetings, and a direct line between sessions",
      "Everything in the Owner membership is included: every course, the community, and the live sessions",
    ],
    cta: "Book my free scoping call →", priceNote: "Free scoping call · advisory from $3,025 to $7,700 a month", mode: "call", item: "scoping",
    faq: [
      ["Who is this for?", "Developers, owners and partners who want Dr. Merritt counseling them on a real project, whether it is a live deal, one getting off the ground, or a decision in front of them."],
      ["What does it cost?", "Advisory runs $3,025 to $7,700 a month, depending on hours: 5 hours for $3,025, 10 for $5,500, 15 for $7,700. It starts with the $1,500 Full Project Intake, which credits in full toward your first month. The scoping call is free."],
      ["Who do I talk to first?", "A member of the GroundUp team who works inside Dr. Merritt's advisory practice. The call is how we figure out what you need, so her time on your project counts."],
      ["Can I go straight to the intake?", "Yes. Book the Full Project Intake at community.drginamerritt.net/go/project-intake."],
    ],
    success: { title: "You're on the list.", body: "Check your email for the booking link and pick a time that works. Come with whatever you have. By the end of the call you will know whether advisory is the right next step." },
  },
  intake: {
    page: "intake", eyebrow: "Full Project Intake · $1,500",
    headline: ["Your whole deal, in expert hands", "before the lender ever sees it."],
    sub: "Most developers find out what the lender thinks when the lender says no. You will not. The Full Project Intake puts your entire project — pro forma, capital stack, site, timeline — in front of thirty years of experience first. You get back what you missed, what to fix, and the exact order of operations from here, so you walk into every room already knowing the answer.",
    image: "/opt/beacon-center.webp", imageAlt: "The Beacon Center, Washington, DC",
    proof: [["$47M", "9410 Hough, Cleveland"], ["$52M", "Beacon Center, DC"], ["3", "capital stacks on one deal"]],
    bullets: [
      "A working session with Dr. Merritt on your actual numbers, not a consultation about development in general",
      "A written read-back you can build from: the gaps, the risks, and the order of operations from here",
      "Your documents go through a private brief before the call, so the review arrives prepared and nothing gets missed",
      "The $1,500 credits in full against your first month if you continue on a Senior Advisor retainer. If you want her on the whole deal, this is where it starts",
    ],
    cta: "Book the intake →", priceNote: "$1,500 · one time · credits toward a retainer", mode: "buy", item: "retainer_onboarding",
    faq: [
      ["Who is this for?", "A developer with a deal in motion: a site under control, numbers on paper, a financing question in front of you. If that is you, this is the fastest way to get the whole thing right."],
      ["What happens after I pay?", "You get an account and a link to book the call, then a brief to attach your documents."],
      ["Refund?", "The intake is refundable only at NREUV's discretion. If a session happens with no real deal on the table, any refund is reduced by $550."],
    ],
    success: { title: "You're booked in.", body: "Check your email: we made you a GroundUp account and sent a link to set your password. Once you are in, the first thing you see is the link to pick a time for your intake call. Your deal just got thirty years of experience on it." },
  },
};

export function FunnelPage({ offer }) {
  const o = OFFERS[offer];
  // A personal link can carry the person's name and email, and for the intake a
  // percent off that the team has set for them on the server (?offer=50).
  const linkParams = useMemo(() => { try { const q = new URLSearchParams(window.location.search); return { name: q.get("name") || "", email: q.get("email") || "", offer: Math.max(0, Math.min(99, parseInt(q.get("offer") || "0", 10) || 0)) }; } catch { return { name: "", email: "", offer: 0 }; } }, []);
  const [form, setForm] = useState({ name: linkParams.name, email: linkParams.email, website: "", phone: "", stage: "", budget: "", about: "" });
  const offerPrice = o?.item === "retainer_onboarding" && linkParams.offer ? Math.round(1500 * (100 - linkParams.offer) / 100) : null;
  const priceNote = offerPrice ? `$${offerPrice.toLocaleString()} for you · ${linkParams.offer}% off the $1,500 intake · credits toward a retainer` : o?.priceNote;
  const [bookLink, setBookLink] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const [done, setDone] = useState(() => { try { return new URLSearchParams(window.location.search).get("success") === "1"; } catch { return false; } });
  const [sessionInfo, setSessionInfo] = useState(null);
  const [seatCode, setSeatCode] = useState(null);
  const [held, setHeld] = useState(false);
  const [nextSession, setNextSession] = useState(null);
  const [formVisible, setFormVisible] = useState(false);
  // The year pass at $99.99, offered on the free Lunch & Learn page only
  const [passDone] = useState(() => { try { return new URLSearchParams(window.location.search).get("pass") === "1"; } catch { return false; } });
  const [passBusy, setPassBusy] = useState(false);
  const [passErr, setPassErr] = useState(null);
  // The next live session, on the page before anyone fills anything in
  useEffect(() => { if (o?.page !== "lunch") return; fetch("/api/lunchlearn?next=1").then(r => r.ok ? r.json() : null).then(d => setNextSession(d?.session || null)).catch(() => {}); }, [o?.page]);
  // The sticky button steps aside while the form itself is on screen
  useEffect(() => {
    const el = document.getElementById("fn-form-mobile"); if (!el || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(([e]) => setFormVisible(e.isIntersecting), { threshold: 0.25 });
    io.observe(el); return () => io.disconnect();
  }, [done]);
  const acq = useMemo(() => acquisitionTag(o?.page || "x"), [o?.page]);
  const member = getMember();
  useEffect(() => { window.scrollTo(0, 0); pixel("ViewContent", { content_name: o?.page }); if (done) pixel(o?.mode === "buy" ? "Purchase" : "Lead", { content_name: o?.page, currency: "USD", value: o?.item === "retainer_onboarding" ? 1500 : undefined }); }, [o?.page, done]);
  useEffect(() => { if (member && !form.email) setForm(f => ({ ...f, name: member.name || "", email: member.email || "" })); }, [member?.id]);
  if (!o) return null;

  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setErr(null);
    try {
      if (o.mode === "call") {
        const r = await fetch("/api/lunchlearn", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "scoping_call", name: form.name, email: form.email, phone: form.phone, stage: form.stage, budget: form.budget, about: form.about, website: form.website, acquisition: acq }) });
        const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.error || "Something went wrong");
        setBookLink(d.link || null); setDone(true); pixel("Lead", { content_name: o.page }); pixel("Schedule", { content_name: o.page });
        try { history.replaceState(null, "", window.location.pathname + "?success=1"); } catch {}
      } else if (o.mode === "lead") {
        const r = await fetch("/api/lunchlearn", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "free_seat", name: form.name, email: form.email, website: form.website, acquisition: acq }) });
        const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.error || "Something went wrong");
        setSessionInfo(d.session || null); setSeatCode(d.code || null); setHeld(!!d.held); setDone(true); pixel("Lead", { content_name: o.page });
        try { history.replaceState(null, "", window.location.pathname + "?success=1"); } catch {}
      } else {
        pixel("InitiateCheckout", { content_name: o.page });
        const r = await fetch("/api/stripe", { method: "POST", headers: { "Content-Type": "application/json", ...(getMemberToken() ? { Authorization: "Bearer " + getMemberToken() } : {}) }, body: JSON.stringify({ action: "guest_checkout", item: o.item, name: form.name, email: form.email, acquisition: acq }) });
        const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.error || "Checkout failed");
        window.location.href = d.url;
      }
    } catch (e2) { setErr(e2.message); } finally { setBusy(false); }
  };

  const emailOk = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(form.email || "").trim());
  const buyPass = async () => {
    setPassErr(null);
    if (!String(form.name || "").trim() || !emailOk) { setPassErr(done ? "Your name and email, please." : "Add your name and email above first."); return; }
    setPassBusy(true);
    try {
      pixel("InitiateCheckout", { content_name: "lunch-year-pass", currency: "USD", value: 99.99 });
      const r = await fetch("/api/stripe", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "guest_checkout", item: "lnl_year_funnel", name: form.name, email: form.email, acquisition: acq }) });
      const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.error || "Checkout failed");
      window.location.href = d.url;
    } catch (e2) { setPassErr(e2.message); setPassBusy(false); }
  };

  const inp = { width: "100%", boxSizing: "border-box", background: "#120808", border: "1px solid #3a1a1a", borderRadius: 10, padding: "13px 14px", color: "#f5e8e8", fontFamily: font, fontSize: 15, outline: "none" };
  const btn = { width: "100%", background: RED, color: "#fff", border: "none", borderRadius: 10, padding: "15px 18px", fontFamily: font, fontWeight: 800, fontSize: 15, cursor: "pointer", letterSpacing: "0.2px" };
  const passOffer = (compact) => (o.page !== "lunch" || passDone) ? null : (
    <div style={{ marginTop: 14, background: "#120808", border: "1px solid #b8010180", borderRadius: 14, padding: compact ? "18px 16px" : "20px 22px" }}>
      <div style={{ fontSize: 9.5, color: RED, fontWeight: 800, letterSpacing: "2px", textTransform: "uppercase", fontFamily: font, marginBottom: 8 }}>Only on this page</div>
      <div style={{ fontFamily: serif, fontWeight: 700, fontSize: 22, color: "#f5e8e8", marginBottom: 6, lineHeight: 1.25 }}>1-year Lunch & Learn pass</div>
      <div style={{ display: "flex", alignItems: "baseline", gap: 12, marginBottom: 8 }}>
        <span style={{ fontFamily: font, fontWeight: 800, fontSize: 30, color: "#f5e8e8" }}>$99.99</span>
        <span style={{ fontFamily: font, fontWeight: 700, fontSize: 18, color: "#8f7070", textDecoration: "line-through" }}>$159.96</span>
      </div>
      <div style={{ color: "#c8a8a8", fontSize: 14, fontFamily: font, lineHeight: 1.7 }}>All four live sessions this year and their recordings. Renews each year at $99.99. Cancel anytime.</div>
      {done && !emailOk && (
        <div style={{ display: "grid", gap: 8, marginTop: 12 }}>
          <input style={inp} value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} placeholder="Your name" maxLength={120} autoComplete="name" />
          <input style={inp} type="email" value={form.email} onChange={e => setForm({ ...form, email: e.target.value })} placeholder="Email" maxLength={200} autoComplete="email" inputMode="email" />
        </div>
      )}
      {passErr && <div style={{ color: "#ff9a9a", fontSize: 13, fontFamily: font, marginTop: 10 }}>{passErr}</div>}
      <button type="button" onClick={buyPass} disabled={passBusy} style={{ ...btn, marginTop: 14, background: "transparent", border: "1px solid " + RED, color: "#f5e8e8", opacity: passBusy ? 0.6 : 1 }}>{passBusy ? "Opening checkout…" : "Get the year pass · $99.99 →"}</button>
    </div>
  );
  const formBlock = (compact) => passDone ? (
    <div style={{ background: "#0b0505", border: "1px solid #22c55e50", borderRadius: 14, padding: compact ? "20px 18px" : "24px 22px" }}>
      <div style={{ fontFamily: serif, fontWeight: 700, fontSize: 24, color: "#f5e8e8", marginBottom: 8 }}>Your year of Lunch & Learns is set.</div>
      <div style={{ color: "#c8a8a8", fontSize: 14.5, fontFamily: font, lineHeight: 1.7 }}>Check your email: we made you a GroundUp account and sent a link to set your password. Once you are in, open Lunch & Learns and RSVP to the next session. Your pass covers every live session and its recording for twelve months.</div>
      <a href="/" style={{ display: "inline-block", marginTop: 16, color: "#e08a8a", fontFamily: font, fontWeight: 800, fontSize: 13, textDecoration: "none" }}>See everything else inside GroundUp →</a>
    </div>
  ) : o.mode === "soon" ? (
    <div style={{ background: "#0b0505", border: "1px solid #b8010160", borderRadius: 14, padding: compact ? "20px 18px" : "24px 22px" }}>
      <div style={{ fontSize: 9.5, color: RED, fontWeight: 800, letterSpacing: "2px", textTransform: "uppercase", fontFamily: font, marginBottom: 8 }}>Coming soon</div>
      <div style={{ fontFamily: serif, fontWeight: 700, fontSize: 24, color: "#f5e8e8", marginBottom: 8 }}>The Playbook is not on sale yet.</div>
      <div style={{ color: "#c8a8a8", fontSize: 14.5, fontFamily: font, lineHeight: 1.7 }}>It is being finished for launch. Join the waitlist and you are first in line the day it is out. Until then, everything else inside GroundUp is ready for you.</div>
      <a href="/" style={{ ...btn, display: "block", textAlign: "center", textDecoration: "none", marginTop: 16, boxSizing: "border-box" }}>Join the waitlist →</a>
    </div>
  ) : done ? (
    <div style={{ background: "#0b0505", border: "1px solid #22c55e50", borderRadius: 14, padding: compact ? "20px 18px" : "24px 22px" }}>
      <div style={{ fontFamily: serif, fontWeight: 700, fontSize: 24, color: "#f5e8e8", marginBottom: 8 }}>{o.success.title}</div>
      <div style={{ color: "#c8a8a8", fontSize: 14.5, fontFamily: font, lineHeight: 1.7 }}>{held ? "You're RSVPed. Check your email: we made your free GroundUp account with that address. Choose a password from the link in the email to claim your seat, and the Zoom link will be on your Lunch & Learn page." : o.success.body}{sessionInfo?.date ? ` Next session: ${sessionInfo.title}, ${new Date(sessionInfo.date).toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" })}${sessionInfo.time ? " · " + sessionInfo.time + " ET" : ""}.` : ""}</div>
      {seatCode && (
        <div style={{ marginTop: 16, background: "#120808", border: "1px dashed #b8010180", borderRadius: 12, padding: "14px 16px" }}>
          <div style={{ fontSize: 9.5, color: RED, fontWeight: 800, letterSpacing: "2px", textTransform: "uppercase", fontFamily: font, marginBottom: 6 }}>Your seat code</div>
          <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
            <code style={{ color: "#f5e8e8", fontSize: 22, letterSpacing: "2px", fontWeight: 700 }}>{seatCode}</code>
            <button onClick={() => { try { navigator.clipboard.writeText(seatCode); } catch {} }} style={{ background: "none", border: "1px solid #3a1a1a", color: "#e0c4c4", borderRadius: 8, padding: "6px 12px", fontFamily: font, fontWeight: 700, fontSize: 12, cursor: "pointer" }}>Copy</button>
          </div>
          <ol style={{ color: "#c8a8a8", fontSize: 13.5, fontFamily: font, lineHeight: 1.7, margin: "10px 0 0", paddingLeft: 18 }}>
            <li>Create your free account at <a href="/?join=Free" style={{ color: "#e08a8a", fontWeight: 700 }}>community.drginamerritt.net</a></li>
            <li>Open Lunch & Learns and enter the code</li>
            <li>RSVP to the session. The link arrives once you hold the seat.</li>
          </ol>
        </div>
      )}
      {bookLink && <a href={bookLink} target="_blank" rel="noreferrer" style={{ ...btn, display: "block", textAlign: "center", textDecoration: "none", marginTop: 16, boxSizing: "border-box" }}>Pick a time →</a>}
      <a href="/" style={{ display: "inline-block", marginTop: 16, color: "#e08a8a", fontFamily: font, fontWeight: 800, fontSize: 13, textDecoration: "none" }}>See everything else inside GroundUp →</a>
    </div>
  ) : (
    <form onSubmit={submit} id="funnel-form" style={{ background: "#0b0505", border: "1px solid #241010", borderRadius: 14, padding: compact ? "18px 16px" : "22px", display: "grid", gap: 10 }}>
      {priceNote && <div style={{ color: offerPrice ? "#f5e8e8" : "#d9bcbc", fontSize: 12.5, fontFamily: font, fontWeight: 800, letterSpacing: "0.3px" }}>{priceNote}</div>}
      <input style={inp} value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} placeholder="Your name" required maxLength={120} autoComplete="name" />
      <input style={inp} type="email" value={form.email} onChange={e => setForm({ ...form, email: e.target.value })} placeholder="Email" required maxLength={200} autoComplete="email" inputMode="email" />
      {o.mode === "call" && (<>
        <input style={inp} type="tel" value={form.phone} onChange={e => setForm({ ...form, phone: e.target.value })} placeholder="Phone (optional)" maxLength={40} autoComplete="tel" inputMode="tel" />
        <select style={{ ...inp, cursor: "pointer" }} value={form.stage} onChange={e => setForm({ ...form, stage: e.target.value })} required>
          <option value="">Where are you right now?</option>
          <option>Just getting started — learning the business</option>
          <option>Have a site or an idea, no numbers yet</option>
          <option>Have numbers, need financing figured out</option>
          <option>Deal in motion — need an experienced read</option>
          <option>Already developing — want to go bigger</option>
        </select>
        <select style={{ ...inp, cursor: "pointer" }} value={form.budget} onChange={e => setForm({ ...form, budget: e.target.value })} required>
          <option value="">Estimated project budget</option>
          <option>Under $1M</option>
          <option>$1M – $5M</option>
          <option>$5M – $20M</option>
          <option>$20M – $50M</option>
          <option>$50M+</option>
          <option>Not sure yet</option>
        </select>
        <textarea style={{ ...inp, resize: "vertical" }} rows={3} value={form.about} onChange={e => setForm({ ...form, about: e.target.value })} placeholder="What you're building, your timeline, and what's in the way. A few sentences is fine." maxLength={2000} />
      </>)}
      <input value={form.website} onChange={e => setForm({ ...form, website: e.target.value })} tabIndex={-1} autoComplete="off" style={{ position: "absolute", left: -9999, opacity: 0, height: 0 }} aria-hidden="true" />
      {err && <div style={{ color: "#ff6b6b", fontSize: 13, fontFamily: font }}>{err}</div>}
      <button type="submit" disabled={busy} style={{ ...btn, opacity: busy ? 0.6 : 1 }}>{busy ? "One moment…" : o.cta}</button>
      <div style={{ color: "#8a7070", fontSize: 11.5, fontFamily: font, lineHeight: 1.6, textAlign: "center" }}>{o.mode === "buy" ? "Secure checkout by Stripe. Your email becomes your GroundUp account." : o.mode === "call" ? "No card. We reply within one business day." : "No card. One code, one seat, yours."}</div>
    </form>
  );

  return (
    <div style={{ position: "fixed", inset: 0, zIndex: 200, overflowY: "auto", background: "#000", color: "#f5e8e8", WebkitOverflowScrolling: "touch" }}>
      <style>{`
        .fn-wrap { max-width: 980px; margin: 0 auto; padding: 0 24px 100px; }
        .fn-top { display: flex; align-items: center; justify-content: space-between; padding: 16px 0; border-bottom: 1px solid #1c0b0b; }
        .fn-hero { display: grid; grid-template-columns: minmax(0, 1.15fr) minmax(280px, 0.85fr); gap: 44px; align-items: start; padding: 40px 0 28px; }
        .fn-img { width: 100%; aspect-ratio: 4 / 5; object-fit: cover; border-radius: 14px; display: block; border: 1px solid #241010; }
        .fn-eyebrow { font-family: ${font}; font-size: 10px; color: ${RED}; font-weight: 800; letter-spacing: 2.5px; text-transform: uppercase; }
        .fn-h1 { font-family: ${serif}; font-weight: 700; font-size: 40px; line-height: 1.1; margin: 10px 0 14px; letter-spacing: -0.2px; text-wrap: balance; max-width: 18ch; }
        .fn-sub { color: #b9a3a3; font-size: 15.5px; font-family: ${font}; line-height: 1.7; margin: 0; max-width: 56ch; }
        .fn-proof { display: flex; gap: 0; margin: 20px 0 22px; border: 1px solid #241010; border-radius: 12px; overflow: hidden; background: #0b0505; }
        .fn-proof > div { flex: 1; padding: 12px 14px; border-left: 1px solid #241010; }
        .fn-proof > div:first-child { border-left: none; }
        .fn-proof b { display: block; font-family: ${serif}; font-weight: 700; font-size: 22px; color: #f5e8e8; line-height: 1.05; }
        .fn-proof span { display: block; color: #8f7070; font-size: 10px; font-family: ${font}; font-weight: 700; letter-spacing: 1px; text-transform: uppercase; margin-top: 4px; }
        .fn-card { background: #0b0505; border: 1px solid #241010; border-radius: 14px; padding: 20px 22px; }
        .fn-label { font-family: ${font}; font-size: 10px; color: ${RED}; font-weight: 800; letter-spacing: 2px; text-transform: uppercase; margin-bottom: 10px; }
        .fn-two { display: grid; grid-template-columns: 1fr 1fr; gap: 20px; align-items: start; margin-top: 8px; }
        .fn-sticky { display: none; }
        .fn-img.fn-img-wide { aspect-ratio: 4 / 3; }
        @media (max-width: 920px) {
          .fn-img.fn-img-wide { aspect-ratio: 16 / 9; object-position: center 35%; }
          .fn-hero { grid-template-columns: 1fr; gap: 24px; padding: 28px 0 16px; }
          .fn-img { aspect-ratio: 16 / 9; }
          .fn-h1 { font-size: 34px; max-width: none; }
        }
        @media (max-width: 760px) {
          .fn-wrap { padding: 0 18px 120px; }
          .fn-hero { padding: 20px 0 8px; gap: 18px; }
          .fn-img { aspect-ratio: 4 / 3; border-radius: 12px; }
          .fn-h1 { font-size: 29px; }
          .fn-sub { font-size: 15px; }
          .fn-proof > div { padding: 10px 8px; } .fn-proof b { font-size: 19px; } .fn-proof span { font-size: 9px; letter-spacing: .8px; }
          .fn-two { grid-template-columns: 1fr; gap: 14px; }
          .fn-desktop-form { display: none; }
          .fn-byline { display: none; }
          .fn-sticky { display: block; position: fixed; left: 0; right: 0; bottom: 0; padding: 10px 16px calc(10px + env(safe-area-inset-bottom, 0px)); background: rgba(0,0,0,0.92); backdrop-filter: blur(12px); border-top: 1px solid #241010; z-index: 205; }
        }
      `}</style>
      <div className="fn-wrap">
        <div className="fn-top">
          <a href="/" style={{ display: "flex", alignItems: "center", gap: 10, textDecoration: "none" }}>
            <img src="/gu-icon-red.png" alt="" width={24} height={24} style={{ display: "block" }} />
            <span style={{ fontFamily: serif, fontWeight: 700, fontSize: 16, color: "#fff", letterSpacing: "1px" }}>GROUNDUP</span>
            <span className="fn-byline" style={{ fontFamily: font, fontWeight: 700, fontSize: 8.5, letterSpacing: "1.8px", textTransform: "uppercase", color: "#9a7e7e", whiteSpace: "nowrap" }}>by Dr. Gina Merritt</span>
          </a>
          <span style={{ color: "#7a6060", fontSize: 10, fontFamily: font, fontWeight: 700, letterSpacing: "1.5px", textTransform: "uppercase" }}>{o.mode === "buy" ? "Secure checkout" : o.mode === "call" ? "Free call" : "Free seat"}</span>
        </div>

        <div className="fn-hero">
          <div>
            <div className="fn-eyebrow">{offerPrice ? `Full Project Intake · $${offerPrice.toLocaleString()} for you` : o.eyebrow}</div>
            <h1 className="fn-h1">{o.headline[0]} <span style={{ color: "#d9bcbc", fontStyle: "italic", fontWeight: 500 }}>{o.headline[1]}</span></h1>
            <p className="fn-sub">{o.sub}</p>
            {o.page === "lunch" && nextSession?.date && (
              <div style={{ display: "inline-flex", alignItems: "center", gap: 10, marginTop: 16, background: "#120808", border: "1px solid #b8010160", borderRadius: 999, padding: "8px 14px 8px 10px" }}>
                <span style={{ width: 7, height: 7, borderRadius: 4, background: RED, display: "inline-block" }} />
                <span style={{ color: "#f0d8d8", fontSize: 13, fontFamily: font, fontWeight: 800 }}>Next session: {new Date(nextSession.date).toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" })}{nextSession.time ? ` · ${nextSession.time} ET` : ""}</span>
              </div>
            )}
            <div className="fn-proof">
              {o.proof.map(([n, l]) => (<div key={l}><b>{n}</b><span>{l}</span></div>))}
            </div>
            <div className="fn-desktop-form">{formBlock(false)}{passOffer(false)}</div>
          </div>
          <img className={"fn-img" + (o.imageWide ? " fn-img-wide" : "")} src={o.image} alt={o.imageAlt} />
        </div>

        <div className="fn-two">
          <div className="fn-card">
            <div className="fn-label">What you get</div>
            {o.bullets.map((b, i) => (
              <div key={i} style={{ display: "flex", gap: 12, padding: "9px 0", borderTop: i ? "1px solid #1a0b0b" : "none" }}>
                <span style={{ color: RED, fontWeight: 800, fontFamily: font, flexShrink: 0, fontSize: 13, lineHeight: 1.7 }}>→</span>
                <span style={{ color: "#dcc9c9", fontSize: 14, fontFamily: font, lineHeight: 1.65 }}>{b}</span>
              </div>
            ))}
          </div>
          <div style={{ display: "grid", gap: 14 }}>
            <div className="fn-card" style={{ display: "flex", gap: 14, alignItems: "center" }}>
              <img src="/GM Headshot.webp" alt="Dr. Gina Merritt" width={56} height={56} style={{ width: 56, height: 56, borderRadius: 28, objectFit: "cover", flexShrink: 0 }} />
              <div>
                <div style={{ color: "#f5e8e8", fontFamily: font, fontWeight: 800, fontSize: 13.5 }}>Built by a working developer</div>
                <div style={{ color: "#8f7070", fontFamily: font, fontSize: 12.5, lineHeight: 1.6 }}>Dr. Gina Merritt: thirty years in affordable housing, $2B of deals worked on, a $390M+ ownership pipeline across DC, Baltimore and Cleveland, $6B+ underwritten. Every lesson comes from a real building, and now that experience is working for you.</div>
              </div>
            </div>
            <div className="fn-card">
              {o.faq.map(([q, a], i) => (
                <div key={i} style={{ padding: "9px 0", borderTop: i ? "1px solid #1a0b0b" : "none" }}>
                  <div style={{ color: "#f0d8d8", fontFamily: font, fontWeight: 800, fontSize: 13.5, marginBottom: 3 }}>{q}</div>
                  <div style={{ color: "#a08585", fontFamily: font, fontSize: 13, lineHeight: 1.65 }}>{a}</div>
                </div>
              ))}
            </div>
          </div>
        </div>

        <div id="fn-form-mobile" style={{ marginTop: 20 }}>{formBlock(true)}{passOffer(true)}</div>
        <div style={{ color: "#5a4040", fontSize: 11, fontFamily: font, textAlign: "center", marginTop: 28, lineHeight: 1.7, borderTop: "1px solid #1c0b0b", paddingTop: 18 }}>© {new Date().getFullYear()} GroundUp by Dr. Gina Merritt · Northern Real Estate Urban Ventures · <a href="/terms" style={{ color: "#7a5a5a" }}>Terms</a> · <a href="/privacy" style={{ color: "#7a5a5a" }}>Privacy</a></div>
      </div>

      {!done && o.mode !== "soon" && (
        <div className="fn-sticky" style={{ display: formVisible || done ? "none" : undefined }}>
          <button onClick={() => { const el = document.getElementById("fn-form-mobile"); if (el) { el.scrollIntoView({ behavior: "smooth", block: "start" }); const i = el.querySelector("input"); if (i) setTimeout(() => i.focus(), 400); } }} style={{ ...btn, padding: "15px 20px" }}>
            {o.cta}{o.priceNote ? <span style={{ fontWeight: 600, opacity: 0.85 }}> · {o.priceNote.split(" · ")[0]}</span> : null}
          </button>
        </div>
      )}
    </div>
  );
}
