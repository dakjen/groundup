import Stripe from 'stripe';
import crypto from 'crypto';
import { neon } from '@neondatabase/serverless';
import { hashPassword, signToken, getSession, getAdmin } from './_utils.js';
import { recordFunnelLead, FUNNEL_ITEMS } from './_funnel.js';
import { sendEmail, teamAlert, siteUrl, addLnlContact, dealSupportBlock, firstName, guestWelcomeEmail, intakeStepsEmail } from './_email.js';

export const config = { api: { bodyParser: false } };

// Stripe's Managed Payments makes Stripe the merchant of record and has it
// calculate and remit sales tax, which means it refuses any line item it can't
// classify. It is off on the live account and on by default in a new sandbox,
// so checkout worked in production and died in staging.
//
// This code is inert unless Stripe is actually calculating tax — it changes
// nothing about what anyone is charged today — but carrying it means checkout
// keeps working if that default ever reaches the live account.
//
// By default we send NO tax code and let Stripe apply the account's preset tax
// category — set once in Stripe (Tax settings → Preset tax category, currently
// "Digital products > Online courses and training"). One place to manage it, and
// the right category for GroundUp, rather than a generic code hardcoded here
// silently overriding the one that was chosen deliberately.
//
// STRIPE_TAX_CODE forces a specific code when a particular environment needs one
// — for instance a sandbox with Managed Payments left on, which refuses any line
// item it cannot classify and does not fall back to the preset.
// Managed Payments is staying ON — Stripe is merchant of record and carries the
// sales tax liability — so a code has to be sent: it refuses any line item it
// cannot classify and does not fall back to the account preset.
//
// txcd_10103001 is "Digital products > Online courses and training", matching
// the preset category set in Stripe. Set STRIPE_TAX_CODE to override without a
// deploy; the persistent Products the sync creates can also have their category
// changed directly in the Stripe dashboard, which now sticks.
const TAX_CODE = process.env.STRIPE_TAX_CODE || 'txcd_10103001';
const taxCodeField = { tax_code: TAX_CODE };

// Everything purchasable, priced in one place (cents)
const CATALOG = {
  sub_Basic:   { mode: 'subscription', name: 'GroundUp Member',            amount: 4999,  tier: 'Basic' },
  sub_Builder: { mode: 'subscription', name: 'GroundUp Builder',           amount: 14999,  tier: 'Builder' },
  sub_Premium: { mode: 'subscription', name: 'GroundUp Premium',          amount: 24999, tier: 'Premium' },
  sub_Elite:   { mode: 'subscription', name: 'GroundUp Owner',             amount: 49999, tier: 'Elite' },
  // Annual billing — one payment for the year at roughly 10% off the monthly rate
  sub_Basic_annual:   { mode: 'subscription', name: 'GroundUp Member — Annual',  amount: 59988,  tier: 'Basic',   annual: true },
  sub_Builder_annual: { mode: 'subscription', name: 'GroundUp Builder — Annual', amount: 179988, tier: 'Builder', annual: true },
  sub_Premium_annual: { mode: 'subscription', name: 'GroundUp Premium — Annual', amount: 299988, tier: 'Premium', annual: true },
  sub_Elite_annual:   { mode: 'subscription', name: 'GroundUp Owner — Annual',   amount: 599988, tier: 'Elite',   annual: true },
  pass_single: { mode: 'payment',      name: 'Single Course Pass (60 days)', amount: 10000 },
  pass_all:    { mode: 'payment',      name: 'All-Access Pass (30 days)',  amount: 27500 },
  pass_lifetime: { mode: 'payment',    name: 'GroundUp Lifetime Pass',     amount: 500000 },
  lnl:         { mode: 'payment',      name: 'Lunch & Learn — one live session', amount: 3999 },
  lnl_year:    { mode: 'subscription', name: 'Lunch & Learn — year pass', amount: 12499, annual: true },
  lnl_life:    { mode: 'payment',      name: 'Lunch & Learn — Lifetime Pass', amount: 35000 },
  // The same one-year pass at $99.99, sold ONLY from the free Lunch & Learn
  // funnel page (/go/lunch). Everywhere else the year pass is $124.99. Both renew yearly (Dakotah, Nov 22, 2026).
  lnl_year_funnel: { mode: 'subscription', name: 'Lunch & Learn — year pass (Lunch & Learn page offer)', amount: 9999, annual: true },
  session_deal:      { mode: 'payment', name: '1:1 Deal Review (45 min)',        amount: 50000 },
  session_strategy:  { mode: 'payment', name: '1:1 Strategy Session (45 min)',   amount: 42500 },
  session_capital:   { mode: 'payment', name: '1:1 Capital Stack Review (45 min)', amount: 55000 },
  session_community: { mode: 'payment', name: '1:1 Community Development (45 min)', amount: 37500 },
  session_template:  { mode: 'payment', name: '1:1 Template & Checklist Review (30 min)', amount: 25000 },
  retainer_onboarding: { mode: 'payment', name: 'Full Project Intake with Dr. Merritt', amount: 150000 },
  retainer_5:  { mode: 'subscription', name: 'Senior Advisor Retainer — 5 hrs/month',  amount: 302500, retainerHours: 5 },
  retainer_10: { mode: 'subscription', name: 'Senior Advisor Retainer — 10 hrs/month', amount: 550000, retainerHours: 10 },
  retainer_15: { mode: 'subscription', name: 'Senior Advisor Retainer — 15 hrs/month', amount: 770000, retainerHours: 15 },
};

// What each product actually is, in Stripe's own catalog — shown on checkout,
// on the receipt, and in Stripe's product reporting.
const DESCRIPTIONS = {
  sub_Basic: 'Every GroundUp course and written lesson, free invites to every live Lunch & Learn, and read access to the community.',
  sub_Builder: 'Everything in Member, plus posting in the community, the Lunch & Learn recording library, and view-only access to every guide and template.',
  sub_Premium: 'Everything in Builder, plus the full guide and template library to read, the Opportunity Board, group office hours with Dr. Merritt, and 10% off 1:1 sessions.',
  sub_Elite: 'Everything in Premium, plus deal support in your advisory calls, 3 one-on-one calls a year with Dr. Merritt, direct messages, 3 downloads a month (after 4 months), and 30% off 1:1 sessions.',
  pass_single: 'Sixty days of access to one GroundUp course — written lessons and lesson videos.',
  pass_all: 'Thirty days of access to every GroundUp course — written lessons and lesson videos.',
  pass_lifetime: 'Every GroundUp course in perpetuity, one year of Builder membership, group office hours for five years, and every Lunch & Learn — live and recorded — for life.',
  lnl: 'A seat at the next live Lunch & Learn with Dr. Merritt, recording included.',
  lnl_year: 'Every live Lunch & Learn and recording for twelve months.',
  lnl_year_funnel: 'Every live Lunch & Learn and recording for twelve months.',
  lnl_life: 'Every Lunch & Learn session and recording, forever.',
  session_deal: 'A 45-minute one-to-one deal review with Dr. Gina Merritt.',
  session_strategy: 'A 45-minute one-to-one strategy session with Dr. Gina Merritt.',
  session_capital: 'A 45-minute one-to-one capital stack review with Dr. Gina Merritt.',
  session_community: 'A 45-minute one-to-one community development session with Dr. Gina Merritt.',
  retainer_onboarding: 'A full project intake with Dr. Merritt, credited against your first retainer month.',
  retainer_5: 'Dr. Merritt advising and working with you on your project — five hours a month.',
  retainer_10: 'Dr. Merritt advising and working with you on your project — ten hours a month.',
  retainer_15: 'Dr. Merritt advising and working with you on your project — fifteen hours a month.',
};
const describe = (item) => DESCRIPTIONS[item] || DESCRIPTIONS[item.replace(/_annual$/, '')] || null;

// Create each catalog item once in Stripe and remember its Price, instead of
// inventing a throwaway product per checkout. Idempotent: an item already synced
// at the same amount is left alone. Stripe Prices are immutable, so a changed
// amount means a NEW Price — the old one keeps serving existing subscriptions,
// which is exactly what you want.
export async function syncStripeCatalog(stripe, sql, onlyItem = null) {
  const existing = await sql`SELECT item, product_id, price_id, amount_cents, interval FROM stripe_prices`;
  const have = Object.fromEntries(existing.map(r => [r.item, r]));
  const created = [], updated = [], unchanged = [];
  let last = {};
  const entries = onlyItem ? (CATALOG[onlyItem] ? [[onlyItem, CATALOG[onlyItem]]] : []) : Object.entries(CATALOG);
  for (const [item, spec] of entries) {
    const interval = spec.mode === 'subscription' ? (spec.annual ? 'year' : 'month') : null;
    const row = have[item];
    if (row && row.amount_cents === spec.amount && (row.interval || null) === interval) { unchanged.push(item); continue; }
    let productId = row?.product_id;
    if (productId) {
      // Keep the name, description and tax code current on the existing product.
      try { await stripe.products.update(productId, { name: spec.name, description: describe(item) || undefined, ...taxCodeField }); }
      catch { productId = null; }
    }
    if (!productId) {
      const p = await stripe.products.create({ name: spec.name, description: describe(item) || undefined, ...taxCodeField, metadata: { item } });
      productId = p.id;
    }
    const price = await stripe.prices.create({
      product: productId, currency: 'usd', unit_amount: spec.amount,
      ...(interval ? { recurring: { interval } } : {}), metadata: { item },
    });
    await sql`INSERT INTO stripe_prices (item, product_id, price_id, amount_cents, interval, livemode, synced_at)
      VALUES (${item}, ${productId}, ${price.id}, ${spec.amount}, ${interval}, ${!!price.livemode}, NOW())
      ON CONFLICT (item) DO UPDATE SET product_id = ${productId}, price_id = ${price.id},
        amount_cents = ${spec.amount}, interval = ${interval}, livemode = ${!!price.livemode}, synced_at = NOW()`;
    last = { item, product_id: productId, price_id: price.id };
    (row ? updated : created).push(item);
  }
  return { created, updated, unchanged, ...last };
}

// The stored Price for an item, but ONLY when the amount matches the sticker.
// Anything discounted server-side (member session rates) still needs a one-off
// amount, so it keeps the inline path rather than charging the wrong price.
// Creates the Product and Price on first use if they don't exist yet, so the
// catalog fills itself in as things are bought rather than depending on someone
// remembering to run a sync. Only the first purchase of an item pays the extra
// round trip. Any failure falls back to the old inline path, so a checkout is
// never blocked by this.
async function storedPrice(sql, stripe, item, unitAmount) {
  const spec = CATALOG[item];
  try {
    const [row] = await sql`SELECT price_id, amount_cents, interval FROM stripe_prices WHERE item = ${item}`;
    // A stored price is reused only if it bills the same way (one-time vs yearly)
    const wantInterval = spec?.mode === 'subscription' ? (spec.annual ? 'year' : 'month') : null;
    if (row && row.amount_cents === unitAmount && (row.interval || null) === wantInterval) return row.price_id;
    // Only self-create at the sticker price. A server-discounted amount is
    // specific to this person and must never become the catalog's price.
    if (!spec || spec.amount !== unitAmount) return null;
    const one = await syncStripeCatalog(stripe, sql, item);
    return one.price_id || null;
  } catch (e) {
    console.error('storedPrice failed, using inline price', e.message);
    return null;
  }
}

// NREUV's share of net revenue, per product. Everything not listed uses DEFAULT.
// 1.00 = NREUV keeps all of it; 0.75 = NREUV 75% / platform 25%.
const SPLIT = {
  DEFAULT: 0.75,  // NREUV 75% / platform 25% — memberships and course passes
  lnl: 1.00, lnl_year: 1.00, lnl_year_funnel: 1.00, lnl_life: 1.00, // Lunch & Learn: 100% to NREUV, platform takes no cut
  // Dr. Merritt's own hours — 90/10
  session_deal: 0.90, session_strategy: 0.90, session_capital: 0.90,
  session_community: 0.90,
  retainer_onboarding: 0.90, retainer_5: 0.90, retainer_10: 0.90, retainer_15: 0.90,
};
const splitRate = (item) => (item && SPLIT[item] !== undefined ? SPLIT[item] : SPLIT.DEFAULT);

// Member perk: paid tiers get a standing discount on 1:1 sessions with Dr. Merritt.
// Priced off the sticker price and applied server-side — the client never sends an amount.
// The top tier is "Owner" everywhere a customer can see it; Elite is the
// internal key only. A Stripe receipt is somewhere a customer can see it.
const TIER_LABELS_SRV = { Basic: 'Member', Builder: 'Builder', Premium: 'Premium', Elite: 'Owner' };

const SESSION_DISCOUNT = { Premium: 0.10, Elite: 0.30 };
export const sessionDiscountRate = (tier) => SESSION_DISCOUNT[tier] || 0;

// What a member actually pays for a session, in cents.
// Sessions listed here never take the member discount (none currently).
const NO_MEMBER_DISCOUNT = new Set([]);

export function memberPrice(item, tier) {
  const spec = CATALOG[item];
  if (!spec) return null;
  if (!item.startsWith('session_') || NO_MEMBER_DISCOUNT.has(item)) return spec.amount;
  const rate = sessionDiscountRate(tier);
  if (!rate) return spec.amount;
  // Round DOWN to the nearest $5 — keeps prices clean ($380, not $382.50) and
  // any rounding always lands in the member's favor.
  return Math.floor((spec.amount * (1 - rate)) / 500) * 500;
}

// Elite is sold as a limited cohort. The cap is stored in `settings` so the team
// can change it without a deploy; ELITE_CAP_DEFAULT is the fallback.
const ELITE_CAP_DEFAULT = 20;

// Founding members are a RACE, not a list: the first 25 people to actually pay
// after the insider launch. A seat is taken when someone holds the founding25
// badge and is a real paying member (comped and team accounts never count).
// The cap lives in settings.founding_cap so it can move without a deploy.
export async function foundingSeats(sql) {
  let cap = 25;
  try {
    const [row] = await sql`SELECT value FROM settings WHERE key = 'founding_cap'`;
    const parsed = parseInt(row?.value, 10);
    if (Number.isFinite(parsed) && parsed >= 0) cap = parsed;
  } catch { /* default */ }
  let taken = 0;
  try {
    const [row] = await sql`SELECT COUNT(*)::int AS n FROM users
      WHERE badges @> '["founding25"]'::jsonb AND membership_status = 'active'
        AND COALESCE(role, 'member') = 'member' AND NOT COALESCE(comped, FALSE)
        AND tier IS DISTINCT FROM 'Free'`;
    taken = row?.n || 0;
  } catch { /* table shape older than the badge */ }
  // The window opens at the insider launch and stays open until the 25th seat
  // is claimed — scarcity is the cap, not a clock. Insiders get November alone
  // to claim (the signup gate keeps everyone else out until the public launch);
  // whatever they leave on the table is up for grabs when the doors open wide.
  // The team can still force an end date with settings.founding_deadline.
  let opensAt = null, closesAt = null;
  try {
    const rows = await sql`SELECT key, value FROM settings WHERE key IN ('launch_insider_at', 'founding_deadline')`;
    const ins = rows.find(r => r.key === 'launch_insider_at')?.value;
    const override = rows.find(r => r.key === 'founding_deadline')?.value;
    if (ins) opensAt = new Date(ins);
    if (override) closesAt = new Date(override);
  } catch { /* closed */ }
  const now = Date.now();
  const started = !!opensAt && now >= opensAt.getTime();
  const expired = !!closesAt && now > closesAt.getTime();
  const full = taken >= cap;
  return {
    cap, taken, remaining: Math.max(0, cap - taken), full, expired,
    open: started && !expired && !full,
    opens_at: opensAt ? opensAt.toISOString() : null,
    closes_at: closesAt ? closesAt.toISOString() : null,
    days_left: closesAt && !expired ? Math.max(0, Math.ceil((closesAt.getTime() - now) / 86400000)) : 0,
  };
}

export async function eliteSeats(sql) {
  let cap = ELITE_CAP_DEFAULT;
  try {
    const [row] = await sql`SELECT value FROM settings WHERE key = 'elite_cap'`;
    const parsed = parseInt(row?.value, 10);
    if (Number.isFinite(parsed) && parsed > 0) cap = parsed;
  } catch { /* settings table missing — fall back to the default */ }
  // Comped accounts (team comps, VIPs) don't occupy paid seats
  const [row] = await sql`
    SELECT COUNT(*)::int AS n FROM users
    WHERE tier = 'Elite' AND membership_status = 'active'
      AND COALESCE(role, 'member') = 'member' AND NOT COALESCE(comped, FALSE)`;
  const taken = row?.n || 0;
  const remaining = Math.max(0, cap - taken);
  return { cap, taken, remaining, full: remaining === 0 };
}

// Lifetime Passes are a numbered run — the team sets the total sellable in
// settings.lifetime_cap (0 or unset = not for sale). Sold = distinct buyers
// holding the lifetime 'all' entitlement.
export async function lifetimeSeats(sql) {
  let cap = 0;
  try {
    const [row] = await sql`SELECT value FROM settings WHERE key = 'lifetime_cap'`;
    const parsed = parseInt(row?.value, 10);
    if (Number.isFinite(parsed) && parsed >= 0) cap = parsed;
  } catch { /* settings missing — treat as not for sale */ }
  const [row] = await sql`SELECT COUNT(DISTINCT user_id)::int AS n FROM entitlements WHERE course_id = 'all' AND source IN ('lifetime', 'lifetime_admin')`;
  const sold = row?.n || 0;
  return { cap, sold, remaining: Math.max(0, cap - sold), forSale: cap > 0 && sold < cap };
}

// The 15-day promise, honored: identity and community data are erased, but the
// user row survives anonymized — deleting it would cascade into bookings and
// destroy financial records we must keep for tax purposes.
async function purgeCancelled(sql) {
  try {
    const stale = await sql`
      SELECT id FROM users
      WHERE cancelled_at IS NOT NULL AND cancelled_at < NOW() - interval '15 days'
        AND COALESCE(role, 'member') = 'member'`;
    for (const { id } of stale) {
      await sql`DELETE FROM dms WHERE user_id = ${id}`;
      await sql`DELETE FROM messages WHERE user_id = ${id}`;
      await sql`DELETE FROM entitlements WHERE user_id = ${id}`;
      await sql`DELETE FROM lnl_rsvps WHERE user_id = ${id}`;
      await sql`DELETE FROM session_requests WHERE user_id = ${id}`;
      await sql`UPDATE users SET
        name = 'Former Member', email = ${'deleted-' + id + '@removed.groundup'},
        password_hash = NULL, badge = NULL, free_lesson_key = NULL,
        cancelled_at = NULL, membership_status = 'purged'
        WHERE id = ${id}`;
    }
    return stale.length;
  } catch (e) { console.error('purge failed', e.message); return 0; }
}

async function readRawBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
}

// Stretch offer: 10% off for the first 12 months, granted by the waitlist
// recommendation engine to people whose needs outgrow their stated budget
async function ensureStretchCoupon(stripe, pct) {
  const id = `STRETCH${pct}`;
  try { return (await stripe.coupons.retrieve(id)).id; }
  catch {
    const c = await stripe.coupons.create({ id, percent_off: pct, duration: 'repeating', duration_in_months: 12, name: `Waitlist stretch offer — ${pct}% off first year` });
    return c.id;
  }
}

async function ensureLnlCoupon(stripe) {
  try { return (await stripe.coupons.retrieve('LNL25')).id; }
  catch {
    const c = await stripe.coupons.create({ id: 'LNL25', percent_off: 25, duration: 'once', name: 'Lunch & Learn — 25% off first month' });
    return c.id;
  }
}

// Revenue split — per the services agreement, Stripe's fee comes off each payment
// before the split, so NREUV's share is a % of net and both parties bear the fee
// in proportion to their shares.
//
// HOLD UNTIL THE 5TH: every payment stays whole in the platform balance until
// the 5th of the following month, because a monthly member can cancel for a
// refund until the 5th. On the 6th the settlement (api/broadcast.js) releases every
// payment from before the 1st, oldest first, sending NREUV its share of each —
// but never below the reserve ($1,000 per ten paying members, or settings.reserve_floor_cents), which stays in
// the balance permanently as the refund buffer. A cancellation before the 5th
// consumes its own payment's slice, so the refund comes out of money that never
// left. Nothing is transferred at purchase.
// POT_PCT is only used to describe payments that went out under the old
// immediate-split rule (before Nov 4, 2026) when reconcile finds one.
const POT_PCT = 0.20;
// The pot's ceiling grows with the membership: $1,000 for every ten paying
// members (rounded up), never less than $1,000. Twenty members → $2,000;
// twenty-one → $3,000. The settings key refund_pot_per_10_cents overrides the step.
// Per the services agreement the maximum is measured on the first of the month
// and applies for that month, so the first computation each month is kept.
export async function potCapCents(sql) {
  const et = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit' }).formatToParts(new Date());
  const key = `pot_cap_${et.find(p => p.type === 'year').value}-${et.find(p => p.type === 'month').value}`;
  try { const [r] = await sql`SELECT value FROM settings WHERE key = ${key}`; const v = parseInt(r?.value, 10); if (Number.isFinite(v) && v > 0) return v; } catch {}
  // A fixed floor set by the team wins over the per-ten-members step.
  try { const [r] = await sql`SELECT value FROM settings WHERE key = 'reserve_floor_cents'`; const v = parseInt(r?.value, 10); if (Number.isFinite(v) && v >= 0) { try { await sql`INSERT INTO settings (key, value) VALUES (${key}, ${String(v)}) ON CONFLICT (key) DO NOTHING`; } catch {} return v; } } catch {}
  let per = 100000;
  try { const [r] = await sql`SELECT value FROM settings WHERE key = 'refund_pot_per_10_cents'`; const v = parseInt(r?.value, 10); if (Number.isFinite(v) && v > 0) per = v; } catch {}
  let paying = 0;
  try { const [r] = await sql`SELECT COUNT(*)::int AS n FROM users WHERE membership_status = 'active' AND tier IN ('Basic','Builder','Premium','Elite') AND COALESCE(comped, FALSE) = FALSE AND COALESCE(role, 'member') = 'member'`; paying = r?.n || 0; } catch {}
  const cap = per * Math.max(1, Math.ceil(paying / 10));
  try { await sql`INSERT INTO settings (key, value) VALUES (${key}, ${String(cap)}) ON CONFLICT (key) DO NOTHING`; } catch {}
  return cap;
}
function potWindowDays() { return 45; } // informational only — the 5th-of-the-month sweep decides releases

// Revenue category per the services agreement, from the item's split rate.
export const categoryOf = (item) => { const r = splitRate(item); return r >= 1 ? 'lunch_learn' : r >= 0.9 ? 'advisory' : 'course_membership'; };

// Stripe's 2025+ API versions moved the charge off the invoice (it now sits under
// invoice.payments) and the subscription metadata under invoice.parent. The
// webhook reads both shapes, so a subscription payment splits and lands in the
// revenue ledger whichever version the account is on.
const invoiceMeta = (inv) => inv?.parent?.subscription_details?.metadata || inv?.subscription_details?.metadata || inv?.lines?.data?.[0]?.metadata || {};
const idOf = (x) => (typeof x === 'string' ? x : x?.id || null);
async function invoiceChargeId(stripe, inv) {
  if (!inv) return null;
  if (idOf(inv.charge)) return idOf(inv.charge);
  try {
    const full = await stripe.invoices.retrieve(inv.id, { expand: ['payments'] });
    if (idOf(full.charge)) return idOf(full.charge);
    const payments = full.payments?.data || [];
    const paid = payments.find(p => p.status === 'paid') || payments[0];
    const pay = paid?.payment || {};
    if (idOf(pay.charge)) return idOf(pay.charge);
    const piId = idOf(pay.payment_intent);
    if (piId) { const pi = await stripe.paymentIntents.retrieve(piId); return idOf(pi.latest_charge); }
  } catch (e) { console.error('invoice charge lookup failed', inv.id, e.message); }
  return null;
}

async function splitCharge(stripe, chargeId, item, sql, opts = {}) {
  const dest = process.env.NREUV_CONNECT_ACCOUNT;
  if (!dest || !chargeId) return;
  const rate = splitRate(item);
  try {
    const charge = await stripe.charges.retrieve(chargeId, { expand: ['balance_transaction'] });
    const bt = charge.balance_transaction;
    if (!bt || charge.currency !== 'usd') return;
    const gross = charge.amount;      // what the customer paid
    const fee = bt.fee || 0;          // Stripe's processing fee
    const net = bt.net;               // what landed after the fee
    // NOTHING MOVES AT PURCHASE. The whole net payment stays in the platform
    // balance until the 5th of the following month — refunds can come in until
    // then. On the 6th the settlement (api/broadcast.js) sends NREUV its share of
    // everything above the reserve, oldest payments first; the reserve itself
    // ($1,000 per ten paying members) stays put.
    //
    // skipTransfer: reconcile found a transfer that already went out under the
    // old immediate-split rule; only the ledger row is missing, so record it
    // as paid rather than holding it.
    const legacyShare = opts.skipTransfer ? Math.max(0, Math.min(Math.floor(net * (1 - POT_PCT) * rate), net)) : 0;
    const held = opts.skipTransfer ? Math.floor(net * POT_PCT) : net;
    if (sql) {
      if (held > 0) {
        await sql`INSERT INTO held_transfers (charge_id, customer_id, item, gross_cents, held_cents, rate_pct, release_after, status, created_at)
          VALUES (${chargeId}, ${charge.customer || null}, ${item || null}, ${gross}, ${held}, ${Math.round(rate * 100)}, NOW() + interval '45 days', 'held', to_timestamp(${charge.created}))
          ON CONFLICT (charge_id) DO NOTHING`;
      }
      try {
        await sql`INSERT INTO revenue_ledger (charge_id, customer_id, item, category, rate_pct, gross_cents, fee_cents, net_cents, held_cents, nreuv_cents, status, created_at)
          VALUES (${chargeId}, ${charge.customer || null}, ${item || null}, ${categoryOf(item)}, ${Math.round(rate * 100)}, ${gross}, ${fee}, ${net}, ${held}, ${legacyShare}, 'paid', to_timestamp(${charge.created}))
          ON CONFLICT (charge_id) DO NOTHING`;
      } catch (e) { console.error('ledger write failed', e.message); }
    }
  } catch (e) { console.error('split failed', chargeId, e.message); }
}

// RSVP someone to the next Lunch & Learn that hasn't happened yet (year pass buyers)
async function rsvpNextLnl(sql, userId) {
  const [row] = await sql`SELECT value FROM settings WHERE key = 'lnl_events'`;
  const events = row?.value ? JSON.parse(row.value) : [];
  const next = events.filter(e => e && e.date && (e.kind || 'lnl') === 'lnl' && new Date(e.date).getTime() > Date.now())
    .sort((a, b) => a.date.localeCompare(b.date))[0];
  if (!next) return null;
  await sql`INSERT INTO lnl_rsvps (user_id, event_key, created_at) VALUES (${userId}, ${next.date}, NOW()) ON CONFLICT (user_id, event_key) DO NOTHING`;
  return next;
}

async function fulfill(sql, session) {
  const md = session.metadata || {};
  const userId = Number(md.user_id);
  const item = md.item;
  if (!userId || !item) return;

  if (item === 'retainer_onboarding') {
    // The intake stands alone: she takes the WHOLE deal in, finds the thing they
    // missed, and the $1,500 credits against the first retainer month if they continue.
    await sql`INSERT INTO entitlements (user_id, course_id, source, expires_at, created_at)
      VALUES (${userId}, 'intake', 'intake_paid', NULL, NOW())`;
    // Paying the intake opens the advisory workspace right away (status
    // 'offered'): the client sees the hour blocks, both sides settle scope on
    // the call, and checkout on a block starts the auto-billing subscription
    // with the \$1,500 credited.
    const [existing] = await sql`SELECT id FROM retainers WHERE user_id = ${userId} AND status IN ('active','offered') LIMIT 1`;
    if (!existing) await sql`INSERT INTO retainers (user_id, hours_per_month, monthly_amount, status, notes, started_at, created_at)
      VALUES (${userId}, 10, 5500, 'offered', 'Your intake is paid — book the call below. On it, you and Dr. Merritt will settle the scope and the monthly block that fits; start it here after and your \$1,500 credits against the first month.', NOW(), NOW())`;
    // The call itself is a booking like any paid session: it is scheduled
    // through our own calendar (api/schedule.js) against this paid row, so
    // only the person who paid can take Dr. Merritt's time.
    const [openBooking] = await sql`SELECT id FROM bookings WHERE user_id = ${userId} AND item = 'retainer_onboarding'
      AND COALESCE(status, '') NOT IN ('refunded', 'cancelled', 'void') LIMIT 1`;
    if (!openBooking) await sql`INSERT INTO bookings (user_id, item, label, amount, status, charge_id, created_at)
      VALUES (${userId}, 'retainer_onboarding', 'Full Project Intake', ${(session.amount_total ?? 150000) / 100}, 'awaiting_booking', ${session.payment_intent || null}, NOW())`;
    try {
      const [u] = await sql`SELECT name, email FROM users WHERE id = ${userId}`;
      if (u) {
        const steps = intakeStepsEmail(u.name);
        await sendEmail(u.email, steps.subject, steps.html);
        await teamAlert(`INTAKE PAID: ${u.name} — \$1,500 Full Project Intake`,
          `<h2 style="color:#161616;font-size:22px;margin:0 0 14px;">New project intake</h2>
           <p style="color:#444444;font-size:14px;line-height:1.8;"><strong style="color:#161616;">${u.name}</strong> (${u.email}) paid for the Full Project Intake. When they book, ask for the full deal package up front. If they continue to a retainer, their first month checkout auto-credits the \$1,500.</p>`);
      }
    } catch (e) { console.error('intake email failed', e.message); }
  } else if (item.startsWith('retainer_')) {
    const spec = CATALOG[item];
    const [offered] = await sql`SELECT id FROM retainers WHERE user_id = ${userId} AND status = 'offered' ORDER BY created_at DESC LIMIT 1`;
    if (offered) {
      await sql`UPDATE retainers SET hours_per_month = ${spec.retainerHours}, monthly_amount = ${spec.amount / 100}, status = 'active', started_at = NOW() WHERE id = ${offered.id}`;
    } else {
      await sql`INSERT INTO retainers (user_id, hours_per_month, monthly_amount, status, started_at, created_at)
        VALUES (${userId}, ${spec.retainerHours}, ${spec.amount / 100}, 'active', NOW(), NOW())`;
    }
    // A Senior Advisor client gets everything an Owner gets: put the account on the Owner tier.
    await sql`UPDATE users SET tier = 'Elite', tier_since = COALESCE(tier_since, NOW()) WHERE id = ${userId} AND tier IS DISTINCT FROM 'Elite'`;
    if (md.intake_credit === '1') {
      await sql`UPDATE entitlements SET source = 'intake_credited' WHERE user_id = ${userId} AND course_id = 'intake' AND source = 'intake_paid'`;
    }
    await sql`UPDATE users SET stripe_customer_id = ${session.customer || null} WHERE id = ${userId}`;
    const [c] = await sql`SELECT name, email FROM users WHERE id = ${userId}`;
    await teamAlert(`NEW RETAINER CLIENT: ${c?.name} — ${spec.retainerHours} hrs/mo`,
      `<h2 style="color:#161616;font-size:22px;margin:0 0 14px;">New Senior Advisor retainer</h2>
       <p style="color:#444444;font-size:14px;line-height:1.8;"><strong style="color:#161616;">${c?.name}</strong> (${c?.email}) started a <strong style="color:#161616;">${spec.retainerHours} hours/month</strong> retainer at $${(spec.amount / 100).toLocaleString()}/mo. They're on the Retainer Clients roster now.</p>`);
  } else if (item.startsWith('sub_')) {
    const tier = CATALOG[item]?.tier;
    // Claim a founding seat: paying is what earns it, so the grant happens here
    // and not at signup. First 25 after the insider launch, once each.
    let foundingNote = '', foundingLeft = null, foundingOpen = false, foundingCap = 25;
    if (tier && tier !== 'Free') {
      try {
        const seats = await foundingSeats(sql);
        const [u] = await sql`SELECT badges, comped, role FROM users WHERE id = ${userId}`;
        const has = (Array.isArray(u?.badges) ? u.badges : []).includes('founding25');
        foundingOpen = seats.open; foundingCap = seats.cap;
        const eligible = seats.open && !has && !u?.comped && (u?.role || 'member') === 'member';
        if (eligible) {
          foundingNote = ` · founding seat ${seats.taken + 1} of ${seats.cap}`;
          foundingLeft = Math.max(0, seats.remaining - 1);
          await sql`UPDATE users SET badges = COALESCE(badges, '[]'::jsonb) || '["founding25"]'::jsonb WHERE id = ${userId}`;
          // ...and their personal referral link (see _referral.js)
          try { const { assignReferralCode } = await import('./_referral.js'); await assignReferralCode(sql, userId); } catch (e) { console.error('referral code grant failed', e.message); }
          // Founding members get their first year of LIVE Lunch & Learns free
          await sql`INSERT INTO entitlements (user_id, course_id, source, expires_at, created_at)
            VALUES (${userId}, 'lunchlearn', 'founding25', NOW() + interval '1 year', NOW())`;
          // (The launch party invite that went out here is off: the party is postponed, Dakotah, Nov 30, 2026.)
        }
      } catch (e) { console.error('founding seat grant failed', e.message); }
      // Tell the team who just paid — every paid plan, seat or no seat.
      try {
        const [nu] = await sql`SELECT name, email, comped FROM users WHERE id = ${userId}`;
        const spec = CATALOG[item] || {};
        const paid = (session.amount_total ?? spec.amount ?? 0) / 100;
        const plan = (spec.name || tier).replace(/^GroundUp /, '') + (item.endsWith('_annual') ? ' (annual)' : '');
        await teamAlert(`NEW MEMBER: ${nu?.name || 'member'} — ${plan}, $${paid.toLocaleString('en-US', { minimumFractionDigits: 2 })}${foundingNote}`,
          `<h2 style="color:#161616;font-size:22px;margin:0 0 14px;">New paid membership</h2>
           <p style="color:#444444;font-size:14px;line-height:1.9;">
             <strong style="color:#161616;">${nu?.name || 'Member'}</strong> — ${nu?.email || ''}<br/>
             Plan: <strong style="color:#161616;">${plan}</strong> · Paid: <strong style="color:#161616;">$${paid.toLocaleString('en-US', { minimumFractionDigits: 2 })}</strong>${md.gift ? ' · gift month applied' : ''}${nu?.comped ? ' · comped account' : ''}<br/>
             ${foundingNote ? `Founding seat earned — <strong style="color:#161616;">${foundingLeft} of ${foundingCap} remain.</strong>` : (foundingOpen ? 'No founding seat (already held, comped, or team).' : 'Founding window closed.')}
           </p>
           <a href="${siteUrl()}/admin" style="display:inline-block;background:#b80101;color:#fff;border-radius:8px;padding:12px 26px;font-weight:bold;font-size:14px;text-decoration:none;margin-top:8px;">Open Admin</a>`);
      } catch (e) { console.error('new member alert failed', e.message); }
    }
    if (tier) {
      // cancelled_at = NULL stops the 15-day deletion clock for members who rejoin
      await sql`UPDATE users SET tier_since = CASE WHEN tier IS DISTINCT FROM ${tier} THEN NOW() ELSE tier_since END, tier = ${tier}, membership_status = 'active', cancelled_at = NULL, stripe_customer_id = ${session.customer || null} WHERE id = ${userId}`;
      // If a founding member referred them, this payment is what makes the
      // referral count (and may cross one of the referrer's milestones).
      try { const { recordReferralPaid } = await import('./_referral.js'); await recordReferralPaid(sql, userId); } catch (e) { console.error('referral count failed', e.message); }
    }
    if (md.gift) {
      await sql`UPDATE referrals SET used = TRUE, used_at = NOW(), status = 'used' WHERE code = ${md.gift} AND kind = 'month_free'`;
    }
    // The cap is checked before checkout, but two people can clear that check at
    // the same time. They've paid, so honor the seat — and tell the team it happened.
    if (item === 'sub_Elite' || item === 'sub_Elite_annual') {
      const seats = await eliteSeats(sql);
      if (seats.taken > seats.cap) {
        const [u] = await sql`SELECT name, email FROM users WHERE id = ${userId}`;
        await teamAlert(`OWNER OVER CAP: ${seats.taken} of ${seats.cap} seats`,
          `<h2 style="color:#161616;font-size:22px;margin:0 0 14px;">Owner went over cap</h2>
           <p style="color:#444444;font-size:14px;line-height:1.8;"><strong style="color:#161616;">${u?.name}</strong> (${u?.email}) completed Owner checkout at the same moment as someone else, putting Owner at <strong style="color:#161616;">${seats.taken} of ${seats.cap}</strong>. Their payment went through and their access is live. Either raise the cap in Admin, or reach out to arrange a refund.</p>`);
      }
    }
  } else if (item === 'product') {
    const pid = Number(md.product_id);
    if (pid) {
      // Ownership lives in entitlements ('prod:<id>', never expires) — the shop
      // and their account page both read it to show the download
      await sql`INSERT INTO entitlements (user_id, course_id, source, expires_at, created_at)
        VALUES (${userId}, ${'prod:' + pid}, 'stripe_product', NULL, NOW())`;
      // A bundle: the buyer also owns every document in it, individually, so
      // each one downloads and shows in their account like any other purchase.
      try {
        const [bp] = await sql`SELECT bundle_items FROM products WHERE id = ${pid}`;
        const items = Array.isArray(bp?.bundle_items) ? bp.bundle_items.map(Number).filter(n => n && n !== pid) : [];
        for (const iid of items) {
          const [has] = await sql`SELECT id FROM entitlements WHERE user_id = ${userId} AND course_id = ${'prod:' + iid} LIMIT 1`;
          if (!has) await sql`INSERT INTO entitlements (user_id, course_id, source, expires_at, created_at)
            VALUES (${userId}, ${'prod:' + iid}, 'stripe_bundle', NULL, NOW())`;
        }
      } catch (e) { console.error('bundle grant failed', pid, e.message); }
      try {
        const [u] = await sql`SELECT name, email FROM users WHERE id = ${userId}`;
        const [p] = await sql`SELECT title FROM products WHERE id = ${pid}`;
        if (u) await sendEmail(u.email, `Your download is ready: ${p?.title || 'your purchase'}`,
          `<h2 style="color:#161616;font-size:22px;margin:0 0 14px;">It's yours, ${firstName(u.name)}.</h2>
           <p style="color:#444444;font-size:14px;line-height:1.8;">Your purchase of <strong style="color:#161616;">${p?.title || 'your document'}</strong> is complete. It now lives in your account permanently — download it any time from the shop or your member page.</p>
           <div style="background:#faf7f4;border:1px solid #e8e0d8;border-radius:10px;padding:16px 18px;margin:16px 0;">
             <div style="font-size:10px;color:#b80101;letter-spacing:2px;text-transform:uppercase;font-weight:bold;margin-bottom:8px;">Your license</div>
             <p style="color:#444444;font-size:12.5px;line-height:1.7;margin:0 0 8px;">This document is the exclusive intellectual property of Dr. Gina Merritt and NREUV. Your purchase gives you a <strong style="color:#161616;">personal, non-transferable license</strong> to use it in your own work. You may not share, forward or post it; sell, resell or otherwise commercialize it; <strong style="color:#161616;">upload it to any AI tool or use it to train an AI system</strong>; or copy it into your own materials.</p>
             <p style="color:#666666;font-size:11.5px;line-height:1.7;margin:0;">Your copy may be watermarked and traceable to your account. Breaking these terms ends your access without refund.</p>
           </div>
           <a href="${siteUrl()}/shop" style="display:inline-block;background:#b80101;color:#fff;border-radius:8px;padding:12px 26px;font-weight:bold;font-size:14px;text-decoration:none;margin-top:8px;">Open Your Downloads</a>${dealSupportBlock()}`);
      } catch (e) { console.error('product email failed', e.message); }
    }
  } else if (item === 'pass_single') {
    const courseId = /^mc\d+$/.test(md.course_id || '') ? md.course_id : 'all';
    await sql`INSERT INTO entitlements (user_id, course_id, source, expires_at, created_at) VALUES (${userId}, ${courseId}, 'stripe_onetime', NOW() + interval '60 days', NOW())`;
  } else if (item === 'pass_all') {
    await sql`INSERT INTO entitlements (user_id, course_id, source, expires_at, created_at) VALUES (${userId}, 'all', 'stripe_onetime', NOW() + interval '30 days', NOW())`;
  } else if (item === 'lnl') {
    // Per-session pricing (~one session per quarter): the purchase buys a seat
    // at the NEXT upcoming live session — access (incl. its recording) runs
    // through the day after it. No session scheduled yet? 120 days covers the
    // next quarterly one.
    let lnlUntil = null;
    try {
      const [evRow] = await sql`SELECT value FROM settings WHERE key = 'lnl_events'`;
      const events = evRow?.value ? JSON.parse(evRow.value) : [];
      const next = events.filter(e => (e.kind || 'lnl') !== 'office' && new Date(e.date) > new Date())
        .sort((a, b) => new Date(a.date) - new Date(b.date))[0];
      if (next) lnlUntil = new Date(new Date(next.date).getTime() + 24 * 3600 * 1000).toISOString();
    } catch { /* fall through to the 120-day default */ }
    if (lnlUntil) {
      await sql`INSERT INTO entitlements (user_id, course_id, source, expires_at, created_at) VALUES (${userId}, 'lunchlearn', 'stripe_onetime', ${lnlUntil}, NOW())`;
    } else {
      await sql`INSERT INTO entitlements (user_id, course_id, source, expires_at, created_at) VALUES (${userId}, 'lunchlearn', 'stripe_onetime', NOW() + interval '120 days', NOW())`;
    }
    await sql`UPDATE users SET lnl_discount_until = NOW() + interval '2 months' WHERE id = ${userId} AND (lnl_discount_until IS NULL OR lnl_discount_until < NOW() + interval '2 months')`;
    // Buyers join the L&L email list just like code redeemers
    try {
      const [u] = await sql`SELECT name, email FROM users WHERE id = ${userId}`;
      if (u) await addLnlContact(u.email, u.name);
    } catch (e) { console.error('lnl contact failed', e.message); }
  } else if (item === 'pass_lifetime') {
    // The Lifetime Pass: every course in perpetuity, one year of Builder on the
    // house, office hours for the first FIVE years (Premium allowance), and
    // Lunch & Learns — live + recordings — for life. The ceiling is Builder:
    // no downloads, Opportunity Board, or anything above it.
    await sql`INSERT INTO entitlements (user_id, course_id, source, expires_at, created_at) VALUES (${userId}, 'all', 'lifetime', NULL, NOW())`;
    await sql`INSERT INTO entitlements (user_id, course_id, source, expires_at, created_at) VALUES (${userId}, 'builder_year', 'lifetime', NOW() + interval '1 year', NOW())`;
    await sql`INSERT INTO entitlements (user_id, course_id, source, expires_at, created_at) VALUES (${userId}, 'officehours', 'lifetime', NOW() + interval '5 years', NOW())`;
    await sql`INSERT INTO entitlements (user_id, course_id, source, expires_at, created_at) VALUES (${userId}, 'lunchlearn', 'lifetime', NULL, NOW())`;
    // Grant the Builder year — never downgrade someone already at Builder or above
    await sql`UPDATE users SET tier = 'Builder', tier_since = COALESCE(tier_since, NOW()), membership_status = 'active'
      WHERE id = ${userId} AND (tier IS NULL OR tier IN ('Free', 'Basic'))`;
    try {
      const [u] = await sql`SELECT name, email FROM users WHERE id = ${userId}`;
      if (u) {
        await sendEmail(u.email, 'Welcome to GroundUp, for life',
          `<h2 style="color:#161616;font-size:24px;margin:0 0 16px;">You're in for good, ${firstName(u.name)}.</h2>
           <p style="color:#444444;font-size:14px;line-height:1.8;">Your Lifetime Pass is active: <strong style="color:#161616;">every course, forever</strong> — including each new one we add — plus <strong style="color:#161616;">a full year of Builder membership on us</strong>, <strong style="color:#161616;">office hours with Dr. Merritt through your first five years</strong>, and <strong style="color:#161616;">every Lunch & Learn — live and recorded — for life</strong>.</p>
           <p style="color:#7a5050;font-size:12px;line-height:1.7;">When your Builder year ends, your courses and Lunch & Learns continue forever and office hours run through year five; community access continues with any membership.</p>
           <a href="${siteUrl()}/courses" style="display:inline-block;background:#b80101;color:#fff;border-radius:8px;padding:12px 26px;font-weight:bold;font-size:14px;text-decoration:none;margin-top:8px;">Start Learning</a>`);
        await teamAlert(`LIFETIME PASS: ${u.name} — \$5,000`,
          `<h2 style="color:#161616;font-size:22px;margin:0 0 14px;">Lifetime Pass sold</h2>
           <p style="color:#444444;font-size:14px;line-height:1.8;"><strong style="color:#161616;">${u.name}</strong> (${u.email}) bought the \$5,000 Lifetime Pass — courses in perpetuity, Builder free for a year (auto-reverts after), office hours for 5 years at the Premium allowance, Lunch & Learns for life.</p>`);
      }
    } catch (e) { console.error('lifetime email failed', e.message); }
  } else if (item === 'lnl_life') {
    // The Lifetime Pass: every live session and recording, forever.
    await sql`INSERT INTO entitlements (user_id, course_id, source, expires_at, created_at) VALUES (${userId}, 'lunchlearn', 'stripe_onetime', NULL, NOW())`;
    await sql`UPDATE users SET lnl_discount_until = NOW() + interval '2 months' WHERE id = ${userId} AND (lnl_discount_until IS NULL OR lnl_discount_until < NOW() + interval '2 months')`;
    try {
      const [u] = await sql`SELECT name, email FROM users WHERE id = ${userId}`;
      if (u) await addLnlContact(u.email, u.name);
    } catch (e) { console.error('lnl contact failed', e.message); }
  } else if (item === 'lnl_year' || item === 'lnl_year_funnel') {
    // The year pass: every live session for 12 months, recordings included. It
    // renews every year (Dakotah, Nov 22, 2026: $124.99, or $99.99 from the
    // Lunch & Learn page); each renewal extends this (see invoice.payment_succeeded).
    await sql`INSERT INTO entitlements (user_id, course_id, source, expires_at, created_at) VALUES (${userId}, 'lunchlearn', 'lnl_year', NOW() + interval '1 year 3 days', NOW())`;
    // ...and they are RSVPed to the next session right away
    try { await rsvpNextLnl(sql, userId); } catch (e) { console.error('pass rsvp failed', e.message); }
    await sql`UPDATE users SET lnl_discount_until = NOW() + interval '2 months' WHERE id = ${userId} AND (lnl_discount_until IS NULL OR lnl_discount_until < NOW() + interval '2 months')`;
    try {
      const [u] = await sql`SELECT name, email FROM users WHERE id = ${userId}`;
      if (u) await addLnlContact(u.email, u.name);
    } catch (e) { console.error('lnl contact failed', e.message); }
  } else if (item.startsWith('session_')) {
    const spec = CATALOG[item];
    // Record what they actually paid — member session discounts mean this is
    // often below the sticker price in CATALOG.
    const paid = (session.amount_total ?? spec?.amount ?? 0) / 100;
    await sql`INSERT INTO bookings (user_id, item, label, amount, status, charge_id, created_at)
      VALUES (${userId}, ${item}, ${spec?.name || item}, ${paid}, 'awaiting_booking', ${session.payment_intent || null}, NOW())`;
    const [u] = await sql`SELECT name, email FROM users WHERE id = ${userId}`;
    await teamAlert(`PAID: ${CATALOG[item]?.name || item} — ${u?.name || 'member'}`,
      `<h2 style="color:#161616;font-size:22px;margin:0 0 14px;">New paid session</h2>
       <p style="color:#444444;font-size:14px;line-height:1.8;"><strong style="color:#161616;">${u?.name}</strong> (${u?.email}) paid for <strong style="color:#161616;">${CATALOG[item]?.name}</strong>. Reach out to schedule, then send the meeting email from the back office.</p>`
    );
  }

  // Receipt-ish confirmation to the member
  const [linkRow] = await sql`SELECT value FROM settings WHERE key = 'advisor_call_link'`;
  const bookingLink = linkRow?.value || '';
  const [u] = await sql`SELECT name, email FROM users WHERE id = ${userId}`;
  if (u) {
    const isSession = item.startsWith('session_');
    const label = CATALOG[item]?.name || 'your purchase';
    const btn = (href, text, primary) => `<a href="${href}" style="display:inline-block;background:${primary ? '#b80101' : '#ffffff'};color:${primary ? '#ffffff' : '#b80101'};border:1px solid #b80101;border-radius:8px;padding:12px 26px;font-weight:bold;font-size:14px;text-decoration:none;margin:0 8px 10px 0;">${text}</a>`;
    // A session isn't finished at payment, so this email is the thing that has
    // to get someone booked — and it's the only place to turn if the calendar
    // doesn't have a slot that works. A membership just needs a way in.
    await sendEmail(u.email, isSession ? `Your ${label} — book your time` : 'GroundUp — payment received',
      isSession ? `
       <h2 style="color:#161616;font-size:23px;margin:0 0 14px;">Thanks, ${firstName(u.name)} — now let's get it in the diary.</h2>
       <p style="color:#444444;font-size:14px;line-height:1.8;margin:0 0 18px;">Your payment for <strong style="color:#161616;">${label}</strong> went through. Two things left, and the first one is booking your time.</p>
       ${bookingLink ? btn(bookingLink, 'Pick your time →', true) : ''}
       ${btn(siteUrl() + '/membership#meetings', 'Your meetings', false)}
       <p style="color:#444444;font-size:14px;line-height:1.8;margin:22px 0 0;"><strong style="color:#161616;">Nothing on the calendar work for you?</strong> Just reply to this email and we'll find a time that does.</p>
       <div style="border-top:1px solid #eeeeee;margin:22px 0 0;padding-top:18px;">
         <p style="color:#444444;font-size:14px;line-height:1.8;margin:0 0 8px;"><strong style="color:#161616;">Then tell her what you're working on.</strong> Under <em>Your meetings</em> you can write a brief and attach documents or links — your pro forma, a term sheet, a site plan, whatever she should see.</p>
         <p style="color:#666666;font-size:13px;line-height:1.7;margin:0;">Dr. Merritt reads it before you meet. Forty-five minutes goes a lot further when she arrives knowing your deal.</p>
       </div>` : `
       <h2 style="color:#161616;font-size:23px;margin:0 0 14px;">You're all set, ${firstName(u.name)}.</h2>
       <p style="color:#444444;font-size:14px;line-height:1.8;margin:0 0 18px;">Your payment for <strong style="color:#161616;">${label}</strong> went through and your access is live.</p>
       ${btn(siteUrl(), 'Open GroundUp →', true)}
       <p style="color:#666666;font-size:13px;line-height:1.7;margin:18px 0 0;">Start anywhere — the curriculum runs in order, but most people begin with whatever is in front of them right now.</p>`);
  }
}

export default async function handler(req, res) {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) return res.status(503).json({ error: 'Payments are not configured yet' });
  const stripe = new Stripe(key);
  const sql = neon(process.env.DATABASE_URL);

  try {
    // ── Admin: define every catalog item in Stripe as a real Product ──
    // Run once per environment (and again after a price change). Idempotent.
    if (req.query.sync_catalog === '1') {
      const admin = getAdmin(req);
      if (!admin || admin.viewer) return res.status(403).json({ error: 'Admin only' });
      const out = await syncStripeCatalog(stripe, sql);
      return res.json({ success: true, ...out });
    }

    // ── Admin: reconcile the revenue ledger against Stripe ──
    // Lists every paid invoice from the last 30 days and reports which ones are
    // missing from the ledger. Dry by default (reports only); dry=0 records them:
    // a charge whose NREUV transfer already exists gets its ledger row only, a
    // charge that never split gets the transfer and the row.
    // Runs every hour from the Vercel cron (authed by CRON_SECRET), recording
    // anything the webhook missed, so the ledger rolls up on its own; the Admin
    // → Revenue button is the same check on demand.
    if (req.query.reconcile === '1') {
      const cron = !!process.env.CRON_SECRET && req.headers.authorization === `Bearer ${process.env.CRON_SECRET}`;
      const admin = cron ? null : getAdmin(req);
      if (!cron && (!admin || admin.viewer)) return res.status(403).json({ error: 'Admin only' });
      const dry = cron ? false : req.query.dry !== '0';
      const since = Math.floor(Date.now() / 1000) - 30 * 86400;
      const dest = process.env.NREUV_CONNECT_ACCOUNT || null;
      const transferred = new Set();
      if (dest) {
        try {
          const tr = await stripe.transfers.list({ destination: dest, limit: 100, created: { gte: since } });
          for (const t of tr.data) if (t.source_transaction) transferred.add(idOf(t.source_transaction));
        } catch (e) { console.error('transfer list failed', e.message); }
      }
      const invoices = await stripe.invoices.list({ status: 'paid', limit: 100, created: { gte: since } });
      const out = [];
      for (const inv of invoices.data) {
        if (!inv.amount_paid) continue;
        const meta = invoiceMeta(inv);
        const chargeId = await invoiceChargeId(stripe, inv);
        const [have] = chargeId ? await sql`SELECT 1 FROM revenue_ledger WHERE charge_id = ${chargeId}` : [];
        const alreadyMoved = chargeId ? transferred.has(chargeId) : false;
        let status = !chargeId ? 'no charge found' : have ? 'in ledger' : dry ? (alreadyMoved ? 'would record (transfer exists)' : 'would split and record') : null;
        if (chargeId && !have && !dry) {
          await splitCharge(stripe, chargeId, meta.item, sql, { skipTransfer: alreadyMoved });
          const [now] = await sql`SELECT 1 FROM revenue_ledger WHERE charge_id = ${chargeId}`;
          status = now ? (alreadyMoved ? 'recorded (transfer existed)' : 'split and recorded') : 'failed — see logs';
        }
        out.push({ invoice: inv.id, paid_at: new Date(inv.created * 1000).toISOString(), customer_email: inv.customer_email || null, amount_cents: inv.amount_paid, item: meta.item || null, charge: chargeId, status });
      }
      return res.json({ dry, invoices: out, missing: out.filter(r => r.status && r.status.startsWith('would')).length });
    }

    // ── Webhook (raw body + signature) ──
    if (req.query.webhook === '1') {
      const raw = await readRawBody(req);
      let event;
      try {
        event = stripe.webhooks.constructEvent(raw, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET);
      } catch (err) {
        return res.status(400).json({ error: `Webhook signature verification failed` });
      }
      if (event.type === 'checkout.session.completed') {
        const cs = event.data.object;
        await fulfill(sql, cs);
        // Funnel Leads: a guest purchase from a funnel page is now paid.
        if (cs.metadata?.guest === '1' && FUNNEL_ITEMS[cs.metadata?.item]) {
          try {
            const [fu] = await sql`SELECT name, email FROM users WHERE id = ${Number(cs.metadata.user_id)}`;
            if (fu) await recordFunnelLead(sql, { name: fu.name, email: fu.email, cameFor: FUNNEL_ITEMS[cs.metadata.item], status: 'paid', acquisition: cs.metadata.acquisition || null });
          } catch (e) { console.error('funnel paid mark', e.message); }
        }
        if (cs.metadata?.guest === '1') {
          // The purchase made the account; hand them the key.
          try {
            const uid = Number(cs.metadata.user_id);
            const [gu] = await sql`SELECT id, name, email FROM users WHERE id = ${uid}`;
            if (gu) {
              const token = signToken({ uid: gu.id, purpose: 'reset' }, 1000 * 60 * 60 * 24);
              const link = `${siteUrl()}/?reset=${encodeURIComponent(token)}`;
              const isIntake = cs.metadata.item === 'retainer_onboarding';
              const isPass = cs.metadata.item === 'lnl_year_funnel';
              const isSession = String(cs.metadata.item || '').startsWith('session_');
              const mail = guestWelcomeEmail(gu.name, isSession ? (CATALOG[cs.metadata.item]?.name || 'session').replace(/^1:1 /, '').replace(/ \(.*\)$/, '') : isIntake ? 'Full Project Intake' : isPass ? 'Lunch & Learn year pass' : 'Playbook', link,
                isSession ? 'Next, pick your time with Dr. Merritt: once you are signed in, open Membership, then Meetings. If you already set your password on the page after paying, you can ignore the button above.' : isPass ? 'You are already RSVPed to the next session: the Zoom link is on your Lunch & Learn page once you are in, and in your reminder email. Your pass covers every live Lunch & Learn and its recording for a year, and renews each year at $99.99 until you cancel.' : isIntake ? 'Once you are in, your intake workspace walks you through three steps: book your time with Dr. Merritt, upload your project documents, and fill out the intake form. A separate email has the details.' : 'The Playbook opens in your account under Shop → My documents. Read it there anytime; it is tied to your account and watermarked to you.');
              await sendEmail(gu.email, mail.subject, mail.html);
            }
          } catch (e) { console.error('guest welcome failed', e.message); }
        }
        if (cs.mode === 'payment' && cs.payment_intent) {
          const pi = await stripe.paymentIntents.retrieve(cs.payment_intent);
          await splitCharge(stripe, pi.latest_charge, cs.metadata?.item, sql);
        }
      } else if (event.type === 'invoice.payment_succeeded') {
        // First subscription invoice AND every monthly renewal: split + keep tier active
        const inv = event.data.object;
        const meta = invoiceMeta(inv);
        const invItem = meta.item;
        const chargeId = await invoiceChargeId(stripe, inv);
        if (chargeId) await splitCharge(stripe, chargeId, invItem, sql);
        else console.error('invoice without a charge', inv.id);
        const item = invItem;
        const uid = Number(meta.user_id);
        if (uid && item && CATALOG[item]?.tier) {
          await sql`UPDATE users SET tier = ${CATALOG[item].tier}, membership_status = 'active', stripe_customer_id = ${inv.customer} WHERE id = ${uid}`;
        }
        // Lunch & Learn year pass renewal: another year of access
        if (uid && (item === 'lnl_year' || item === 'lnl_year_funnel') && inv.billing_reason === 'subscription_cycle') {
          await sql`INSERT INTO entitlements (user_id, course_id, source, expires_at, created_at) VALUES (${uid}, 'lunchlearn', 'lnl_year', NOW() + interval '1 year 3 days', NOW())`;
        }
        if (uid && item && item.startsWith('retainer_')) {
          await sql`UPDATE retainers SET status = 'active' WHERE user_id = ${uid} AND status = 'paused'`;
        }
      } else if (event.type === 'invoice.payment_failed') {
        // Payment failed: suspend access immediately and tell everyone
        const inv = event.data.object;
        const failMeta = invoiceMeta(inv);
        const uid = Number(failMeta.user_id);
        const failItem = failMeta.item || '';
        if (uid) {
          const [cur] = await sql`SELECT name, email, tier FROM users WHERE id = ${uid}`;
          const failTier = CATALOG[failItem]?.tier;
          const [curCust] = await sql`SELECT stripe_customer_id FROM users WHERE id = ${uid}`;
          if (failTier && cur && /^sub_/.test(failItem) && cur.tier !== failTier && curCust?.stripe_customer_id && curCust.stripe_customer_id !== inv.customer) {
            // The failed invoice belongs to a membership plan they have already
            // switched away from (a second subscription left open). Their current
            // plan is fine, so their access stays on; the team is told to close it.
            await teamAlert(`Old plan still charging: ${cur.name}`,
              `<p style="color:#444444;font-size:14px;line-height:1.8;"><strong style="color:#161616;">${cur.name}</strong> (${cur.email}) is on ${cur.tier}, but a payment on their old ${failItem} subscription just failed. Their access was left on. Close the old plan with the billing clean-up tool so Stripe stops retrying it.</p>`);
            return res.json({ received: true });
          }
          if (failItem.startsWith('retainer_')) {
            await sql`UPDATE retainers SET status = 'paused' WHERE user_id = ${uid} AND status = 'active'`;
          } else {
            await sql`UPDATE users SET membership_status = 'past_due' WHERE id = ${uid}`;
          }
          const [u] = await sql`SELECT name, email FROM users WHERE id = ${uid}`;
          if (u) {
            await sendEmail(u.email, 'Action needed — your GroundUp payment didn\u2019t go through',
              `<h2 style="color:#161616;font-size:22px;margin:0 0 14px;">We couldn\u2019t process your payment</h2>
               <p style="color:#444444;font-size:14px;line-height:1.8;">Hi ${firstName(u.name)} — your card was declined, so your access is paused until it's sorted. Update your card and everything comes right back on.</p>
               <a href="${siteUrl()}/membership" style="display:inline-block;background:#b80101;color:#fff;border-radius:8px;padding:12px 26px;font-weight:bold;font-size:14px;text-decoration:none;margin-top:8px;">Fix My Payment</a>`);
            await teamAlert(`PAYMENT FAILED: ${u.name}`,
              `<h2 style="color:#161616;font-size:22px;margin:0 0 14px;">Payment failed</h2>
               <p style="color:#444444;font-size:14px;line-height:1.8;"><strong style="color:#161616;">${u.name}</strong> (${u.email}) — ${failItem || 'subscription'} declined. Access suspended automatically.</p>`);
          }
        }
      } else if (event.type === 'charge.refunded') {
        const ch = event.data.object;
        // The ledger counts refunds against the month they are issued (agreement §2, §3)
        try { await sql`UPDATE revenue_ledger SET refunded_cents = ${ch.amount_refunded || 0}, status = ${ch.refunded ? 'refunded' : 'partially_refunded'}, updated_at = NOW() WHERE charge_id = ${ch.id}`; } catch {}
        try {
          const [lg] = await sql`SELECT item, category, rate_pct, gross_cents, nreuv_cents, held_cents FROM revenue_ledger WHERE charge_id = ${ch.id}`;
          const d = (c) => '$' + ((c || 0) / 100).toFixed(2);
          const launchSplit = (lg?.nreuv_cents || 0) > 0; // launch-week payments were split at purchase
          await teamAlert(launchSplit ? `REFUND ISSUED — reverse the NREUV share: ${d(ch.amount_refunded)} on ${lg?.item || 'a payment'}` : `Refund issued: ${d(ch.amount_refunded)} on ${lg?.item || 'a payment'}`,
            `<h2 style="color:#161616;font-size:22px;margin:0 0 14px;">A refund was issued in Stripe</h2>
             <p style="color:#444444;font-size:14px;line-height:1.8;">Charge ${ch.id} — ${lg?.item || 'unknown item'} (${lg?.category || 'uncategorized'}, NREUV ${lg?.rate_pct ?? '?'}%). Refunded <strong style="color:#161616;">${d(ch.amount_refunded)}</strong> of ${d(ch.amount)}.</p>
             <p style="color:#444444;font-size:14px;line-height:1.8;">Per the services agreement a refund under the published terms reverses the split: reverse <strong style="color:#161616;">${lg ? d(Math.round((lg.nreuv_cents || 0) * Math.min(1, (ch.amount_refunded || 0) / Math.max(1, ch.amount)))) : 'the matching share'}</strong> of the NREUV transfer on this charge${lg?.held_cents ? `; the reserve was holding ${d(lg.held_cents)} of it` : ''}. A discretionary refund (an approved annual refund) comes out of NREUV's share alone — reverse the whole refunded amount from the transfer instead.</p>`.replace(/<p style="color:#444444;font-size:14px;line-height:1.8;">Per the services agreement[\s\S]*$/, launchSplit ? '$&' : `<p style="color:#444444;font-size:14px;line-height:1.8;">Nothing to reverse by hand. If this payment has not been paid out yet, only what is left of it gets split. If it was already paid out, the next payout (the 15th or the 30th) takes it back, each side giving back its own share (NREUV ${lg?.rate_pct ?? '?'}%). A discretionary refund that should come out of NREUV's share alone needs a manual adjustment.</p>`));
        } catch (e) { console.error('refund alert failed', e.message); }
        const [b] = await sql`
          UPDATE bookings SET status = 'refunded'
          WHERE charge_id = ${ch.payment_intent} AND status != 'refunded' RETURNING *`;
        if (b) {
          const [u] = await sql`SELECT name, email FROM users WHERE id = ${b.user_id}`;
          await teamAlert(`REFUNDED — remove calendar booking for ${u?.name || 'client'}`,
            `<h2 style="color:#161616;font-size:22px;margin:0 0 14px;">Payment refunded — cancel their slot</h2>
             <p style="color:#444444;font-size:14px;line-height:1.8;"><strong style="color:#161616;">${u?.name}</strong> (${u?.email}) was refunded for <strong style="color:#161616;">${b.label}</strong>. If they already booked on the calendar, remove that appointment.</p>`);
        }
      } else if (event.type === 'charge.dispute.created' || event.type === 'charge.dispute.closed') {
        // Chargebacks: the agreement says one that exceeds the reserve reduces that
        // month's Platform Revenue and is borne pro rata — nothing already paid out is clawed back.
        const dp = event.data.object;
        try { await sql`UPDATE revenue_ledger SET status = ${event.type === 'charge.dispute.closed' ? (dp.status === 'won' ? 'paid' : 'disputed_lost') : 'disputed'}, dispute_id = ${dp.id}, updated_at = NOW() WHERE charge_id = ${dp.charge}`; } catch {}
        try {
          const [lg] = await sql`SELECT item, category, rate_pct, gross_cents, nreuv_cents FROM revenue_ledger WHERE charge_id = ${dp.charge}`;
          const [pot] = await sql`SELECT COALESCE(SUM(held_cents), 0)::int AS total FROM held_transfers WHERE status = 'held'`;
          const d = (c) => '$' + ((c || 0) / 100).toFixed(2);
          await teamAlert(event.type === 'charge.dispute.created' ? `CHARGEBACK — ${d(dp.amount)} disputed on ${lg?.item || 'a payment'}` : `Chargeback ${dp.status} — ${d(dp.amount)} on ${lg?.item || 'a payment'}`,
            `<h2 style="color:#161616;font-size:22px;margin:0 0 14px;">${event.type === 'charge.dispute.created' ? 'A bank dispute landed' : `Dispute ${dp.status}`}</h2>
             <p style="color:#444444;font-size:14px;line-height:1.8;">Charge ${dp.charge} — ${lg?.item || 'unknown item'} (${lg?.category || 'uncategorized'}). Amount <strong style="color:#161616;">${d(dp.amount)}</strong>, reason: ${dp.reason || 'not given'}. Respond in Stripe → Disputes${dp.evidence_details?.due_by ? ` by ${new Date(dp.evidence_details.due_by * 1000).toLocaleDateString('en-US')}` : ''}.</p>
             <p style="color:#444444;font-size:14px;line-height:1.8;">The reserve currently holds <strong style="color:#161616;">${d(pot?.total)}</strong>. Per the agreement, a chargeback the reserve cannot cover reduces Platform Revenue for the month it is issued and is borne by both parties in proportion to their shares of the ${lg?.category || 'applicable'} category; amounts already distributed are not clawed back. It is recorded on the ledger for the monthly statement.</p>`);
        } catch (e) { console.error('dispute alert failed', e.message); }
      } else if (event.type === 'customer.subscription.deleted' && ['lnl_year', 'lnl_year_funnel'].includes(event.data.object?.metadata?.item)) {
        // A Lunch & Learn year pass ended: it simply stops renewing. Access runs
        // to the end of the year they paid for; their membership is untouched.
        const sub = event.data.object;
        const uid = Number(sub.metadata?.user_id);
        const [u] = uid ? await sql`SELECT name, email FROM users WHERE id = ${uid}` : [];
        if (u) await teamAlert(`Lunch & Learn year pass ended: ${u.name}`,
          `<p style="color:#444444;font-size:14px;line-height:1.8;"><strong style="color:#161616;">${u.name}</strong> (${u.email}) cancelled their Lunch & Learn year pass. It will not renew; their access runs to the end of the year they paid for. If they ask for a refund within 5 days of the charge, refund it in Stripe.</p>`);
      } else if (event.type === 'customer.subscription.deleted' && event.data.object?.metadata?.replaced_by) {
        // An old plan closed by the team's clean-up tool after the member moved to
        // a new one: their membership goes on, so no cancellation email, no refund
        // alert and no drop to Free.
      } else if (event.type === 'customer.subscription.deleted') {
        const sub = event.data.object;
        // Refund rules — alert-driven (the NREUV split transfer must be reversed
        // alongside any refund, so the team processes these by hand):
        //   Monthly: cancel before the 5th of the month → that month refunded.
        //   Annual:  no automatic refund. Every annual cancellation goes to the
        //            team for review; any refund is at NREUV's discretion.
        const isAnnual = (sub.items?.data?.[0]?.price?.recurring?.interval || sub.plan?.interval) === 'year';
        const daysIn = sub.start_date ? (Date.now() / 1000 - sub.start_date) / 86400 : 14999;
        const monthsIn = daysIn / 30.44;
        const refundEligible = isAnnual ? false : new Date().getDate() < 5;
        if (isAnnual) {
          try {
            const [ru] = await sql`SELECT name, email, tier FROM users WHERE stripe_customer_id = ${sub.customer}`;
            let paid = 0, held = 0;
            try {
              const inv = sub.latest_invoice ? await stripe.invoices.retrieve(sub.latest_invoice) : null;
              paid = inv?.amount_paid || 0;
              const invCharge = await invoiceChargeId(stripe, inv);
              if (invCharge) { const [row] = await sql`SELECT held_cents FROM held_transfers WHERE charge_id = ${invCharge} AND status = 'held'`; held = row?.held_cents || 0; }
            } catch {}
            const d = (c) => '$' + (c / 100).toFixed(2);
            if (ru) await teamAlert(`ANNUAL CANCELLATION — refund subject to your approval: ${ru.name}`,
              `<h2 style="color:#161616;font-size:22px;margin:0 0 14px;">An annual member cancelled</h2>
               <p style="color:#444444;font-size:14px;line-height:1.8;"><strong style="color:#161616;">${ru.name}</strong> (${ru.email}, ${ru.tier}) cancelled an ANNUAL membership about ${monthsIn.toFixed(1)} months in. They paid <strong style="color:#161616;">${d(paid)}</strong>. Annual plans carry no automatic refund — any refund is at your discretion, and they have been told the team will review and reply.</p>
               <p style="color:#444444;font-size:14px;line-height:1.8;">If you approve a refund, it comes out of NREUV's share alone — process it on their annual invoice in Stripe and reverse the matching NREUV transfer; the platform fee stays as it was. The reserve is not used for annual refunds.</p>`);
          } catch (e) { console.error('annual cancel alert failed', e.message); }
        }
        if (refundEligible) {
          try {
            const [ru] = await sql`SELECT name, email, tier FROM users WHERE stripe_customer_id = ${sub.customer}`;
            // Find the payment being refunded and its pot slice, then do the math
            // for the team: refund amount, what the pot covers, what to reverse.
            let money = '';
            try {
              const inv = sub.latest_invoice ? await stripe.invoices.retrieve(sub.latest_invoice) : null;
              const paid = inv?.amount_paid || 0;
              const chargeId = inv?.charge || null;
              const refund = isAnnual ? Math.round(paid / 2) : paid;
              let held = 0, rate = 75;
              if (chargeId) {
                const [row] = await sql`UPDATE held_transfers SET status = 'consumed', released_at = NOW()
                  WHERE charge_id = ${chargeId} AND status = 'held' RETURNING held_cents, rate_pct`;
                if (row) { held = row.held_cents; rate = row.rate_pct; }
              }
              // A payment still held had not been settled, so nothing was transferred
              // and there is nothing to reverse; the refund comes out of the held money.
              const reverse = held > 0 ? 0 : Math.max(0, Math.round(refund * (rate / 100)));
              const d = (c) => '$' + (c / 100).toFixed(2);
              money = `<p style="color:#444444;font-size:14px;line-height:1.8;">The math, done for you:</p>
               <ul style="color:#444444;font-size:14px;line-height:1.9;">
                 <li>They paid <strong style="color:#161616;">${d(paid)}</strong> — refund them <strong style="color:#161616;">${d(refund)}</strong>${isAnnual ? ' (half the annual payment)' : ''}.</li>
                 <li>${held > 0 ? `This payment had not settled yet — <strong style="color:#161616;">${d(held)}</strong> of it was still held in the balance and has been kept back from the settlement, so the refund comes out of held money and nothing was ever transferred to NREUV.` : 'This payment had already settled, so NREUV received its share and DakJen was paid out.'}</li>
                 ${reverse > 0 ? `<li>Reverse <strong style="color:#161616;">${d(reverse)}</strong> of the NREUV transfer on this payment (their ${rate}% share of the refund).</li>` : '<li>Nothing to reverse.</li>'}
               </ul>`;
            } catch (e) { console.error('refund math failed', e.message); }
            if (ru) await teamAlert(isAnnual ? `REFUND DUE: ${ru.name} cancelled an annual plan inside 6 months` : `REFUND DUE: ${ru.name} cancelled before the 5th`,
              `<h2 style="color:#161616;font-size:22px;margin:0 0 14px;">Refund to process</h2>
               <p style="color:#444444;font-size:14px;line-height:1.8;"><strong style="color:#161616;">${ru.name}</strong> (${ru.email}, ${ru.tier}) ${isAnnual ? `cancelled an ANNUAL membership about ${monthsIn.toFixed(1)} months in — inside the 6-month window (10-day grace included), so HALF the annual payment (6 months) is refundable per the Terms.` : 'cancelled before the 5th of the month, so this month\'s payment is refundable per the Terms.'} In Stripe: process the ${isAnnual ? 'partial (50%) refund on their annual invoice payment' : 'refund on their latest subscription invoice payment'} AND <strong style="color:#161616;">reverse the stated share of the NREUV transfer</strong> so the split doesn't come out of the platform's pocket.</p>${money}`);
          } catch (e) { console.error('refund alert failed', e.message); }
        }
        // Stamp when the membership ended — the 15-day data-retention clock runs from here
        await sql`UPDATE users SET tier = 'Free', cancelled_at = NOW() WHERE stripe_customer_id = ${sub.customer}`;
        await sql`UPDATE retainers SET status = 'ended' WHERE user_id IN (SELECT id FROM users WHERE stripe_customer_id = ${sub.customer}) AND status IN ('active','paused')`;
        const [u] = await sql`SELECT name, email FROM users WHERE stripe_customer_id = ${sub.customer}`;
        if (u) {
          const refundNote = isAnnual
            ? ' Annual plans are not automatically refunded. Your cancellation has gone to the team for review; any refund is at our discretion, and we will reply within five business days. Your access continues through the end of the year you paid for.'
            : (refundEligible ? ' Because you cancelled before the 5th, this month\'s payment will be refunded to your card.' : ' Cancellations on or after the 5th aren\'t refunded for the current month, so your access continues through the period you paid for.');
          await sendEmail(u.email, 'Your GroundUp membership is cancelled',
            `<h2 style="color:#161616;font-size:22px;margin:0 0 14px;">You're all set, ${firstName(u.name)}.</h2>
             <p style="color:#444444;font-size:14px;line-height:1.8;">Your membership is cancelled and you won't be charged again.${refundNote} <strong style="color:#161616;">Your account data — community posts, messages, and progress — will be permanently removed after 15 days.</strong> Rejoin before then and everything picks up right where you left it.</p>
             <a href="${siteUrl()}/pricing" style="display:inline-block;background:#b80101;color:#fff;border-radius:8px;padding:12px 26px;font-weight:bold;font-size:14px;text-decoration:none;margin-top:8px;">Rejoin GroundUp</a>`);
        }
      }
      // No cron needed — Stripe events arrive steadily, so the retention
      // sweep rides along with every webhook delivery.
      await purgeCancelled(sql);
      return res.json({ received: true });
    }

    // ── Live pricing: Elite seats remaining + this member's session rate ──
    // Public so the pricing page can show scarcity to signed-out visitors.
    if (req.method === 'GET') {
      const seats = await eliteSeats(sql);
      const session = getSession(req);
      let tier = 'Free';
      if (session?.uid) {
        const [u] = await sql`SELECT tier FROM users WHERE id = ${session.uid} AND membership_status = 'active'`;
        if (u?.tier) tier = u.tier;
      }
      const rate = sessionDiscountRate(tier);
      const sessions = {};
      for (const k of Object.keys(CATALOG)) {
        if (!k.startsWith('session_')) continue;
        sessions[k] = { list: CATALOG[k].amount, price: memberPrice(k, tier) };
      }
      const lifetime = await lifetimeSeats(sql);
      return res.json({ elite: seats, lifetime, tier, session_discount: rate, sessions });
    }

    // ── Create a Checkout Session ──
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    const raw = await readRawBody(req);
    const body = JSON.parse(raw.toString() || '{}');
    const session = getSession(req);
    // ── After a pay-first meeting purchase: set the new account's password ──
    // The paid Checkout Session (its id is only in the buyer's return link) proves
    // who they are. Only an account that this very checkout created can be claimed,
    // only once, and only within 3 days, so typing someone else's email at checkout
    // can never take over their existing account.
    if (body.action === 'claim_guest') {
      const csId = String(body.cs || '');
      if (!/^cs_[A-Za-z0-9_]+$/.test(csId)) return res.status(400).json({ error: 'That link is not valid.' });
      let cs;
      try { cs = await stripe.checkout.sessions.retrieve(csId); } catch { return res.status(400).json({ error: 'That link is not valid.' }); }
      const uid = Number(cs.metadata?.user_id);
      const [gu] = uid ? await sql`SELECT id, name, email, tier, role FROM users WHERE id = ${uid}` : [];
      if (!gu || cs.metadata?.guest !== '1' || cs.payment_status !== 'paid') return res.status(400).json({ error: 'We could not find that payment. Email admin@nreuv.com and we will sort it out.' });
      const [used] = await sql`SELECT 1 FROM settings WHERE key = ${'claimed:' + csId}`;
      const fresh = cs.metadata?.new_account === '1' && !used && (Date.now() / 1000 - cs.created) < 3 * 86400;
      if (!body.password) return res.json({ email: gu.email, can_set_password: fresh, item: cs.metadata?.item || null });
      if (!fresh) return res.status(409).json({ error: used ? 'Your password is already set. Sign in with your email.' : 'You already have a GroundUp account. Sign in with your email and password (or use Forgot password).', sign_in: true });
      const pw = String(body.password);
      if (pw.length < 8) return res.status(400).json({ error: 'Use at least 8 characters.' });
      const [claimed] = await sql`INSERT INTO settings (key, value) VALUES (${'claimed:' + csId}, ${new Date().toISOString()}) ON CONFLICT (key) DO NOTHING RETURNING key`;
      if (!claimed) return res.status(409).json({ error: 'Your password is already set. Sign in with your email.', sign_in: true });
      await sql`UPDATE users SET password_hash = ${hashPassword(pw)} WHERE id = ${gu.id}`;
      return res.json({ success: true, token: signToken({ uid: gu.id, role: 'member' }), user: { id: gu.id, name: gu.name, email: gu.email, tier: gu.tier, role: gu.role || 'member' } });
    }
    // ── Team tool: clean up a member who ended up with two membership plans ──
    // Until plan switching exists, a member who changes plans pays through a new
    // checkout, which opens a second subscription (often under a second Stripe
    // customer) and leaves the old one running and retrying (Tiffany Harris,
    // Builder -> Member, Dec 2026). Dakotah, Dec 8, 2026: "fix it immediately and
    // give her the founding discount". For one member this:
    //   - keeps the membership subscription that matches their current plan
    //   - cancels every other membership subscription right away, no refund, and
    //     voids its unpaid invoices so Stripe stops retrying them (nothing is charged)
    //   - puts the founding 25% discount on the kept plan if they hold a founding
    //     seat and it isn't already there
    //   - sets their account back to active
    // Dry run by default: send confirm:true to make the changes.
    if (body.action === 'admin_fix_plans') {
      const admin = getAdmin(req);
      if (!admin || admin.viewer) return res.status(403).json({ error: 'Admin only' });
      const uid = Number(body.user_id);
      const [m] = uid ? await sql`SELECT id, name, email, tier, badges, stripe_customer_id, membership_status FROM users WHERE id = ${uid}` : [];
      if (!m) return res.status(404).json({ error: 'No such member' });
      const MEMBERSHIP = /^sub_(Basic|Builder|Premium|Elite)(_annual)?$/;
      const LIVE = ['active', 'trialing', 'past_due', 'unpaid', 'incomplete'];
      const customers = new Set([m.stripe_customer_id].filter(Boolean));
      try { for (const c of (await stripe.customers.list({ email: m.email, limit: 20 })).data) customers.add(c.id); } catch (e) { console.error('customer lookup', e.message); }
      const subs = [];
      for (const cid of customers) {
        for (const s of (await stripe.subscriptions.list({ customer: cid, status: 'all', limit: 50 })).data) {
          if (LIVE.includes(s.status) && MEMBERSHIP.test(s.metadata?.item || '')) subs.push(s);
        }
      }
      const tierOf = (s) => CATALOG[s.metadata.item]?.tier;
      const keep = subs.filter(s => tierOf(s) === m.tier && ['active', 'trialing'].includes(s.status)).sort((a, b) => b.created - a.created)[0];
      if (!keep) return res.status(409).json({ error: `No paid ${m.tier} subscription found for ${m.email}. Nothing changed.`, subscriptions: subs.map(s => ({ id: s.id, item: s.metadata.item, status: s.status })) });
      const drop = subs.filter(s => s.id !== keep.id);
      const founding = (Array.isArray(m.badges) ? m.badges : []).includes('founding25');
      const hasDiscount = (keep.discounts || []).length > 0 || !!keep.discount;
      const coupon = /_annual$/.test(keep.metadata.item) ? 'FOUNDING25PCTA' : 'FOUNDING25PCT';
      const addDiscount = founding && !hasDiscount;
      const plan = {
        member: { id: m.id, name: m.name, tier: m.tier, status: m.membership_status },
        keep: { id: keep.id, item: keep.metadata.item, status: keep.status, customer: keep.customer, discount_already: hasDiscount },
        cancel: [],
        add_founding_discount: addDiscount ? coupon : null,
      };
      for (const s of drop) {
        const open = (await stripe.invoices.list({ subscription: s.id, status: 'open', limit: 20 })).data;
        plan.cancel.push({ id: s.id, item: s.metadata.item, status: s.status, customer: s.customer, open_invoices: open.map(i => ({ id: i.id, amount_due: i.amount_due })) });
      }
      if (!body.confirm) return res.json({ dry: true, ...plan });
      for (const c of plan.cancel) {
        // Marked first, so the cancellation webhook knows this is a replaced plan,
        // not the member leaving: no "you're cancelled" email, no drop to Free.
        await stripe.subscriptions.update(c.id, { metadata: { replaced_by: keep.id } });
        await stripe.subscriptions.cancel(c.id, { invoice_now: false, prorate: false });
        for (const i of c.open_invoices) {
          try { await stripe.invoices.voidInvoice(i.id); } catch (e) { console.error('void failed', i.id, e.message); }
        }
      }
      if (addDiscount) await stripe.subscriptions.update(keep.id, { discounts: [{ coupon }] });
      await sql`UPDATE users SET membership_status = 'active', stripe_customer_id = ${keep.customer} WHERE id = ${m.id}`;
      try {
        await teamAlert(`Billing cleaned up: ${m.name}`, `<p style="color:#444444;font-size:14px;line-height:1.8;"><strong style="color:#161616;">${m.name}</strong> (${m.email}) kept ${CATALOG[keep.metadata.item]?.name || keep.metadata.item}. Cancelled with no refund: ${plan.cancel.map(c => `${CATALOG[c.item]?.name || c.item}${c.open_invoices.length ? ` (voided ${c.open_invoices.length} unpaid invoice${c.open_invoices.length === 1 ? '' : 's'})` : ''}`).join(', ') || 'nothing'}.${addDiscount ? ' Founding 25% discount added to the kept plan.' : ''} Account set to active.</p>`);
      } catch {}
      return res.json({ done: true, ...plan });
    }

    let user;
    if (body.action === 'guest_checkout') {
      // Ad funnels: buy first, account second. The email is the account; the
      // purchase makes it if it does not exist, and the welcome email sets the password.
      const email = String(body.email || '').trim().toLowerCase().slice(0, 200);
      const name = String(body.name || '').trim().slice(0, 120) || email.split('@')[0];
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'That email doesn\'t look right' });
      const ALLOWED = { playbook: true, retainer_onboarding: true, lnl_year_funnel: true };
      // Meetings with Dr. Merritt: pay first, make the account right after (Dakotah, Dec 8, 2026)
      if (!ALLOWED[body.item] && !(String(body.item || '').startsWith('session_') && CATALOG[body.item])) return res.status(400).json({ error: 'Not available this way' });
      const acq = String(body.acquisition || '').slice(0, 120) || null;
      [user] = await sql`SELECT id, name, email, tier, lnl_discount_until, referred_by, referred_code FROM users WHERE email = ${email}`;
      if (!user) {
        body.new_account = true;
        try { await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS acquisition TEXT`; } catch {}
        [user] = await sql`INSERT INTO users (name, email, tier, password_hash, role, ip_agreed_at, acquisition, created_at)
          VALUES (${name}, ${email}, 'Free', ${hashPassword(crypto.randomBytes(24).toString('hex'))}, 'member', NOW(), ${acq}, NOW())
          ON CONFLICT (email) DO UPDATE SET email = EXCLUDED.email
          RETURNING id, name, email, tier, lnl_discount_until, referred_by, referred_code`;
      }
      body.guest = true; body.agreed_ip = true;
      if (FUNNEL_ITEMS[body.item]) await recordFunnelLead(sql, { name, email, cameFor: FUNNEL_ITEMS[body.item], page: body.item === 'lnl_year_funnel' ? 'lunch' : body.item === 'retainer_onboarding' ? 'intake' : 'playbook', status: 'started_payment', acquisition: acq });
      if (body.item === 'playbook') {
        const [pb] = await sql`SELECT id FROM products WHERE is_playbook AND active ORDER BY id DESC LIMIT 1`;
        if (!pb) return res.status(409).json({ error: 'The Playbook isn\'t on sale yet — leave your email and we\'ll tell you the day it is.' });
        body.item = 'product'; body.product_id = pb.id;
      }
    } else {
      if (!session?.uid) return res.status(401).json({ error: 'Sign in to purchase' });
      [user] = await sql`SELECT id, name, email, tier, lnl_discount_until, referred_by, referred_code, stripe_customer_id, membership_status FROM users WHERE id = ${session.uid}`;
      if (!user) return res.status(401).json({ error: 'Account not found' });
    }

    // ── Self-service billing portal: manage payment method or cancel ──
    // Cancelling must be as easy as joining — one click, no emailing the team.
    if (body.action === 'portal') {
      if (!user.stripe_customer_id) return res.status(400).json({ error: 'No billing on file for this account' });
      const portal = await stripe.billingPortal.sessions.create({
        customer: user.stripe_customer_id,
        return_url: `${siteUrl()}/member`,
      });
      return res.json({ url: portal.url });
    }

    // ── Billing day: a member moves their monthly charge to a day of their choice ──
    // The rule Dakotah approved (Dec 2, 2026):
    //   - any day 1-28, so it exists in every month; changeable anytime
    //   - monthly membership plans only (annual plans and the year pass keep their date)
    //   - a past-due member settles the failed payment first
    //   - the change starts after the time they have already paid for: no refunds,
    //     no lost days. The extra days between the end of what they paid for and the
    //     new day are charged with the next payment, at their own daily rate
    //     (their monthly price after discounts x 12 / 365).
    //   - their price and any founding discount stay the same
    // Stripe has no "change billing day" call; the documented way is a no-charge
    // period (trial_end) up to the new day, plus the extra days as a one-time
    // line on that first new-day invoice.
    if (body.action === 'billing_day') {
      const fail = (msg, code = 400) => res.status(code).json({ error: msg });
      const nth = (d) => d + (['th', 'st', 'nd', 'rd'][(d % 100 > 10 && d % 100 < 14) || d % 10 > 3 ? 0 : d % 10]);
      if (!user.stripe_customer_id) return fail('No billing on file for this account.');
      if (user.membership_status !== 'active') return fail('Your last payment did not go through. Update your card under Manage Billing first, then you can change your billing date.');
      const subs = await stripe.subscriptions.list({ customer: user.stripe_customer_id, status: 'all', limit: 20 });
      const sub = subs.data.find(s => ['active', 'trialing'].includes(s.status)
        && /^sub_(Basic|Builder|Premium|Elite)$/.test(s.metadata?.item || '')
        && s.items?.data?.[0]?.price?.recurring?.interval === 'month');
      if (!sub) return fail('Changing the billing date is for monthly membership plans. Yours renews on a different schedule.');
      if (sub.cancel_at_period_end || sub.cancel_at) return fail('Your membership is set to end, so there is no next payment to move.');
      // When what they have paid for runs out (a moved date is held as trial_end)
      const item0 = sub.items.data[0];
      const paidThrough = sub.status === 'trialing' && sub.trial_end ? sub.trial_end : (item0.current_period_end || sub.current_period_end);
      if (!paidThrough) return fail('Could not read your billing period. Email admin@nreuv.com and we will move it for you.');
      // Their monthly price after discounts, from what the next invoice would be
      let monthly = null;
      try {
        const preview = await stripe.invoices.createPreview({ customer: user.stripe_customer_id, subscription: sub.id });
        const subLines = (preview.lines?.data || []).filter(l => l.amount > 0 && !(l.metadata && l.metadata.kind === 'billing_day_move') && !/extra day/.test(l.description || ''));
        const base = subLines.reduce((a, l) => a + l.amount, 0);
        const discounts = (preview.total_discount_amounts || []).reduce((a, d) => a + d.amount, 0);
        if (base > 0) monthly = Math.max(0, base - discounts);
      } catch (e) { console.error('billing_day preview failed', e.message); }
      if (monthly === null) monthly = (item0.price?.unit_amount || 0) * (item0.quantity || 1);
      const ET = 'America/New_York';
      const etParts = (sec) => Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: ET, year: 'numeric', month: 'numeric', day: 'numeric' }).formatToParts(new Date(sec * 1000)).filter(p => p.type !== 'literal').map(p => [p.type, Number(p.value)]));
      const fmt = (sec) => new Date(sec * 1000).toLocaleDateString('en-US', { timeZone: ET, weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
      const cur = etParts(paidThrough);
      const info = { current_day: cur.day, next_charge: fmt(paidThrough), monthly_cents: monthly };
      if (body.day === undefined || body.day === null || body.day === '') return res.json(info);
      const day = Number(body.day);
      if (!Number.isInteger(day) || day < 1 || day > 28) return fail('Pick a day from 1 to 28.');
      if (day === cur.day) return fail(`Your payment is already on the ${nth(day)} of the month.`);
      // The first time that day comes around after what they have paid for, at noon Eastern
      let target = Math.floor(Date.UTC(cur.year, cur.month - 1, day, 17) / 1000);
      if (target <= paidThrough) target = Math.floor(Date.UTC(cur.year, cur.month, day, 17) / 1000);
      const extraSec = target - paidThrough;
      const extraDays = Math.round(extraSec / 86400);
      const extraCents = Math.round(monthly * 12 / 365 * extraSec / 86400);
      const plan = { ...info, new_day: day, new_next_charge: fmt(target), extra_days: extraDays, extra_cents: extraCents, first_charge_cents: monthly + (extraCents >= 50 ? extraCents : 0) };
      if (!body.confirm) return res.json(plan);
      if (extraCents >= 50) {
        await stripe.invoiceItems.create({
          customer: user.stripe_customer_id, subscription: sub.id, currency: 'usd', amount: extraCents, discountable: false,
          description: `${extraDays} extra day${extraDays === 1 ? '' : 's'} from moving your billing date to the ${nth(day)}`,
          metadata: { user_id: String(user.id), kind: 'billing_day_move' },
        });
      }
      await stripe.subscriptions.update(sub.id, { trial_end: target, proration_behavior: 'none', metadata: { ...sub.metadata, billing_day: String(day) } });
      try {
        await teamAlert(`Billing date moved: ${user.name}`, `<h2 style="color:#161616;font-size:22px;margin:0 0 14px;">Billing date moved</h2>
          <p style="color:#444444;font-size:14px;line-height:1.8;"><strong style="color:#161616;">${user.name}</strong> (${user.email}) moved their monthly payment to the ${nth(day)}. Next payment: ${plan.new_next_charge}, $${(plan.first_charge_cents / 100).toFixed(2)} (includes $${(extraCents / 100).toFixed(2)} for ${extraDays} extra days). After that, $${(monthly / 100).toFixed(2)} on the ${nth(day)} of each month.</p>`);
      } catch {}
      return res.json({ ...plan, done: true });
    }

    // ── Change plan: a member moves between Member, Builder, Premium and Owner ──
    // The rule Dakotah approved (Dec 8, 2026):
    //   - Upgrade: starts right away. They pay only the price difference for the
    //     rest of the current billing month, then the new price going forward.
    //   - Downgrade: starts on their next billing date, so they keep what they
    //     have paid for until then. No refund.
    //   - It changes the subscription they already have: same Stripe record, no
    //     second plan, and their discount (founding or otherwise) stays on.
    // Same billing schedule only (monthly to monthly, annual to annual).
    if (body.action === 'change_plan') {
      const fail = (msg, code = 400) => res.status(code).json({ error: msg });
      const RANK = { Basic: 1, Builder: 2, Premium: 3, Elite: 4 };
      const LABEL = { Basic: 'Member', Builder: 'Builder', Premium: 'Premium', Elite: 'Owner' };
      const fmtDay = (sec) => new Date(sec * 1000).toLocaleDateString('en-US', { timeZone: 'America/New_York', month: 'long', day: 'numeric', year: 'numeric' });
      if (!user.stripe_customer_id) return fail('No billing on file for this account. Email admin@nreuv.com and we will switch your plan for you.');
      if (user.membership_status !== 'active') return fail('Your last payment did not go through. Update your card under Manage or cancel first, then you can change your plan.');
      const subs = await stripe.subscriptions.list({ customer: user.stripe_customer_id, status: 'all', limit: 20 });
      const sub = subs.data.find(s => ['active', 'trialing'].includes(s.status) && /^sub_(Basic|Builder|Premium|Elite)(_annual)?$/.test(s.metadata?.item || ''));
      if (!sub) return fail('We could not find your membership plan. Email admin@nreuv.com and we will switch it for you.');
      if (sub.cancel_at_period_end || sub.cancel_at) return fail('Your membership is set to end. Email admin@nreuv.com if you would like to keep it on a different plan.');
      const annual = /_annual$/.test(sub.metadata.item);
      const item0 = sub.items.data[0];
      const paidThrough = sub.status === 'trialing' && sub.trial_end ? sub.trial_end : (item0.current_period_end || sub.current_period_end);
      const current = user.tier;                        // what they have access to now
      const billed = CATALOG[sub.metadata.item]?.tier;  // what Stripe will bill next (differs while a downgrade is waiting)
      // Their discount (founding, partner referral...) stays on the subscription; read it to quote real prices
      let pctOff = 0, amountOff = 0;
      for (const dRef of (sub.discounts || [])) {
        try {
          const d = typeof dRef === 'string' ? await stripe.discounts?.retrieve?.(dRef).catch(() => null) : dRef;
          const cRef = d?.coupon || d?.source?.coupon || null;
          const c = !cRef ? null : typeof cRef === 'string' ? await stripe.coupons.retrieve(cRef) : cRef;
          if (c?.percent_off) pctOff += c.percent_off;
          if (c?.amount_off) amountOff += c.amount_off;
        } catch (e) { console.error('discount read failed', e.message); }
      }
      if (!pctOff && !amountOff) {
        // Fallback: the discount Stripe applies on their next invoice
        try {
          const pv = await stripe.invoices.createPreview({ customer: user.stripe_customer_id, subscription: sub.id });
          const sub0 = (pv.lines?.data || []).filter(l => l.amount > 0).reduce((a, l) => a + l.amount, 0);
          const off = (pv.total_discount_amounts || []).reduce((a, x) => a + x.amount, 0);
          if (sub0 > 0 && off > 0) pctOff = Math.round(off / sub0 * 100);
        } catch (e) { console.error('discount preview failed', e.message); }
      }
      const net = (tier) => { const c = CATALOG[`sub_${tier}${annual ? '_annual' : ''}`].amount; return Math.max(0, Math.round(c * (100 - pctOff) / 100) - amountOff); };
      const info = {
        current: current, current_label: LABEL[current] || current,
        pending: billed && billed !== current ? { tier: billed, label: LABEL[billed], on: fmtDay(paidThrough) } : null,
        next_charge: fmtDay(paidThrough), annual,
        options: Object.keys(RANK).map(t => ({ tier: t, label: LABEL[t], price_cents: net(t) })),
      };
      const target = String(body.tier || '');
      if (!target) return res.json(info);
      if (!RANK[target]) return fail('Pick a plan.');
      const newItem = `sub_${target}${annual ? '_annual' : ''}`;
      const priceFor = async (item) => {
        const id = await storedPrice(sql, stripe, item, CATALOG[item].amount);
        if (!id) throw new Error('Could not load the plan price. Email admin@nreuv.com and we will switch it for you.');
        return id;
      };

      // Back to the plan they already have: cancels a waiting downgrade
      if (target === current) {
        if (!info.pending) return fail(`You are already on ${LABEL[target]}.`);
        const plan = { kind: 'keep', tier: target, label: LABEL[target], next_charge: info.next_charge, price_cents: net(target) };
        if (!body.confirm) return res.json({ ...info, plan });
        await stripe.subscriptions.update(sub.id, { items: [{ id: item0.id, price: await priceFor(newItem) }], proration_behavior: 'none', metadata: { ...sub.metadata, item: newItem } });
        return res.json({ ...info, plan, done: true });
      }

      if (RANK[target] < RANK[current]) {
        // Downgrade: Stripe bills the lower price from the next billing date; access
        // stays at the current plan until that payment goes through (the renewal
        // webhook sets the tier from the subscription's item).
        const plan = { kind: 'downgrade', tier: target, label: LABEL[target], starts: info.next_charge, price_cents: net(target) };
        if (!body.confirm) return res.json({ ...info, plan });
        await stripe.subscriptions.update(sub.id, { items: [{ id: item0.id, price: await priceFor(newItem) }], proration_behavior: 'none', metadata: { ...sub.metadata, item: newItem } });
        try { await teamAlert(`Plan change: ${user.name} moving to ${LABEL[target]}`, `<p style="color:#444444;font-size:14px;line-height:1.8;"><strong style="color:#161616;">${user.name}</strong> (${user.email}) is moving from ${LABEL[current]} to <strong style="color:#161616;">${LABEL[target]}</strong> on ${info.next_charge}. They keep ${LABEL[current]} until then. New price: $${(net(target) / 100).toFixed(2)}${annual ? ' a year' : ' a month'}.</p>`); } catch {}
        return res.json({ ...info, plan, done: true });
      }

      // Upgrade
      if (target === 'Elite') {
        const seats = await eliteSeats(sql);
        if (seats.full) return fail(`All ${seats.cap} Owner seats are taken. Email admin@nreuv.com to be first in line when one opens.`, 409);
      }
      const newPrice = await priceFor(newItem);
      // Price difference for the rest of this billing period, at their own discount
      let diffCents;
      if (sub.status === 'trialing') {
        // A moved billing date is held as a no-charge period, where Stripe prorates
        // nothing, so the difference is worked out here: per day, same as Stripe.
        const remaining = Math.max(0, paidThrough - Math.floor(Date.now() / 1000));
        const periodDays = annual ? 365 : 365 / 12;
        diffCents = Math.max(0, Math.round((net(target) - net(billed || current)) * (remaining / 86400) / periodDays));
      } else {
        const preview = await stripe.invoices.createPreview({
          customer: user.stripe_customer_id, subscription: sub.id,
          subscription_details: { items: [{ id: item0.id, price: newPrice }], proration_behavior: 'always_invoice', proration_date: Math.floor(Date.now() / 1000) },
        });
        diffCents = Math.max(0, preview.amount_due || 0);
      }
      const plan = { kind: 'upgrade', tier: target, label: LABEL[target], today_cents: diffCents, price_cents: net(target), next_charge: info.next_charge };
      if (!body.confirm) return res.json({ ...info, plan });
      if (sub.status === 'trialing') {
        if (diffCents >= 50) {
          await stripe.invoiceItems.create({ customer: user.stripe_customer_id, currency: 'usd', amount: diffCents, discountable: false, description: `Upgrade to ${LABEL[target]}: difference for the rest of this billing period`, metadata: { user_id: String(user.id), kind: 'plan_upgrade', item: newItem } });
          const inv = await stripe.invoices.create({ customer: user.stripe_customer_id, collection_method: 'charge_automatically', pending_invoice_items_behavior: 'include', auto_advance: false, metadata: { user_id: String(user.id), item: newItem, kind: 'plan_upgrade' } });
          try { await stripe.invoices.pay(inv.id); }
          catch (e) { try { await stripe.invoices.voidInvoice(inv.id); } catch {} return fail('Your card was declined, so your plan was not changed. Update your card under Manage or cancel and try again.', 402); }
        }
        await stripe.subscriptions.update(sub.id, { items: [{ id: item0.id, price: newPrice }], proration_behavior: 'none', metadata: { ...sub.metadata, item: newItem } });
      } else {
        try {
          await stripe.subscriptions.update(sub.id, { items: [{ id: item0.id, price: newPrice }], proration_behavior: 'always_invoice', payment_behavior: 'error_if_incomplete', metadata: { ...sub.metadata, item: newItem } });
        } catch (e) {
          console.error('upgrade failed', e.message);
          return fail('Your card was declined, so your plan was not changed. Update your card under Manage or cancel and try again.', 402);
        }
      }
      await sql`UPDATE users SET tier = ${target}, tier_since = CASE WHEN tier IS DISTINCT FROM ${target} THEN NOW() ELSE tier_since END WHERE id = ${user.id}`;
      try { await teamAlert(`Plan upgrade: ${user.name} is now ${LABEL[target]}`, `<p style="color:#444444;font-size:14px;line-height:1.8;"><strong style="color:#161616;">${user.name}</strong> (${user.email}) upgraded from ${LABEL[current]} to <strong style="color:#161616;">${LABEL[target]}</strong>. Charged today: $${(diffCents / 100).toFixed(2)}. Then $${(net(target) / 100).toFixed(2)}${annual ? ' a year' : ' a month'} from ${info.next_charge}.</p>`); } catch {}
      return res.json({ ...info, plan, done: true });
    }

    // ── Digital product purchase (priced from the DB, never the client) ──
    if (body.item === 'product') {
      if (!body.agreed_ip) return res.status(400).json({ error: 'Please agree to the content use terms first' });
      const [p] = await sql`SELECT id, title, price_cents FROM products WHERE id = ${Number(body.product_id)} AND active`;
      if (!p) return res.status(404).json({ error: 'Product not found' });
      const [already] = await sql`SELECT id FROM entitlements WHERE user_id = ${user.id} AND course_id = ${'prod:' + p.id} LIMIT 1`;
      if (already) return res.status(409).json({ error: 'You already own this — it\'s in your account' });
      const checkout = await stripe.checkout.sessions.create({
        mode: 'payment',
        customer_email: user.email,
        line_items: [{ quantity: 1, price_data: { currency: 'usd', unit_amount: p.price_cents, product_data: { name: p.title, ...taxCodeField } } }],
        metadata: { user_id: String(user.id), item: 'product', product_id: String(p.id), ...(body.guest ? { guest: '1', acquisition: String(body.acquisition || '').slice(0, 120) } : {}) },
        success_url: body.guest ? `${siteUrl()}/go/playbook?success=1` : `${siteUrl()}/shop?purchased=1`,
        cancel_url: body.guest ? `${siteUrl()}/go/playbook` : `${siteUrl()}/shop`,
      });
      return res.json({ url: checkout.url });
    }

    const item = body.item;
    const product = CATALOG[item];
    if (!product) return res.status(400).json({ error: 'Unknown item' });

    // The $99.99 year pass is sold from the free Lunch & Learn page only.
    if (item === 'lnl_year_funnel') {
      if (!body.guest) return res.status(400).json({ error: 'Not available this way' });
      const [has] = await sql`SELECT id FROM entitlements WHERE user_id = ${user.id} AND course_id = 'lunchlearn' AND (expires_at IS NULL OR expires_at > NOW() + interval '6 months') LIMIT 1`;
      if (has) return res.status(409).json({ error: 'This email already has a Lunch & Learn pass. Sign in and open Lunch & Learns to RSVP.' });
    }

    // 1:1 sessions and the Full Project Intake open with the insider launch
    // (settings.launch_insider_at). Until then nobody can buy them — the page
    // hides the buttons, and this is the backstop for a direct API call or a
    // stale tab. Admins are let through so the flow can be tested.
    if (item.startsWith('session_') || item === 'retainer_onboarding') {
      const [opens] = await sql`SELECT value FROM settings WHERE key = 'launch_insider_at'`;
      const openAt = opens?.value ? new Date(opens.value).getTime() : 0;
      if (openAt && Date.now() < openAt) {
        const [me] = await sql`SELECT role FROM users WHERE id = ${user.id}`;
        if (me?.role !== 'admin') {
          const when = new Date(openAt).toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'America/New_York' });
          return res.status(409).json({ error: `Sessions with Dr. Merritt open ${when}. Join the waitlist and you'll hear the moment they do.`, opens_at: opens.value });
        }
      }
    }

    // Lifetime Passes are a numbered run — sold out (or cap 0) means not for sale.
    if (item === 'pass_lifetime') {
      const lt = await lifetimeSeats(sql);
      if (!lt.forSale) return res.status(409).json({ error: lt.cap > 0 ? 'The Lifetime Pass run is sold out.' : 'The Lifetime Pass isn\'t on sale right now.' });
      const [mine] = await sql`SELECT id FROM entitlements WHERE user_id = ${user.id} AND course_id = 'all' AND source = 'lifetime' LIMIT 1`;
      if (mine) return res.status(409).json({ error: 'You already own the Lifetime Pass.' });
    }

    // Someone who already has a membership switches plans instead of buying a
    // second one (a second checkout opens a second subscription that keeps billing).
    if (/^sub_(Basic|Builder|Premium|Elite)(_annual)?$/.test(item) && user.stripe_customer_id && ['active', 'past_due'].includes(user.membership_status) && ['Basic', 'Builder', 'Premium', 'Elite'].includes(user.tier)) {
      try {
        const have = await stripe.subscriptions.list({ customer: user.stripe_customer_id, status: 'all', limit: 20 });
        if (have.data.some(s => ['active', 'trialing', 'past_due'].includes(s.status) && /^sub_(Basic|Builder|Premium|Elite)(_annual)?$/.test(s.metadata?.item || ''))) {
          return res.status(409).json({ error: user.membership_status === 'past_due'
            ? 'Your last payment did not go through. On your Membership page, use "Manage or cancel" to update your card first. Then "Change my plan" switches you without starting a second membership.'
            : 'You already have a membership. To switch plans, use "Change my plan" on your Membership page. It changes the plan you have instead of starting a second one.', change_plan: true });
        }
      } catch (e) { console.error('existing plan check failed', e.message); }
    }
    // Elite is capped. Check before taking money — an over-cap buyer would otherwise
    // pay $499.99 for a seat we've publicly said doesn't exist.
    if ((item === 'sub_Elite' || item === 'sub_Elite_annual') && user.tier !== 'Elite') {
      const seats = await eliteSeats(sql);
      if (seats.full) {
        return res.status(409).json({
          error: 'Owner is full',
          elite_full: true,
          message: `All ${seats.cap} Owner seats are taken. Join the waitlist and you'll be first to know when one opens.`,
        });
      }
    }

    // Member discount on 1:1 sessions — computed here from the signed-in user's tier.
    // Label off the actual price delta, so an item excluded from the discount
    // (see NO_MEMBER_DISCOUNT) is never labeled as discounted.
    // FOUNDING PRICING: founding members (insider waitlist) get 25% off ANY
    // membership tier for their FIRST YEAR, then standard rates — done as a
    // 12-month percent coupon so Stripe checkout shows the list price with the
    // founding discount beneath it, and the subscription carries the real price.
    const FOUNDING = {
      sub_Basic:          { id: 'FOUNDING25PCT', percent_off: 25, duration: 'repeating', months: 12 },
      sub_Builder:        { id: 'FOUNDING25PCT', percent_off: 25, duration: 'repeating', months: 12 },
      sub_Premium:        { id: 'FOUNDING25PCT', percent_off: 25, duration: 'repeating', months: 12 },
      sub_Elite:          { id: 'FOUNDING25PCT', percent_off: 25, duration: 'repeating', months: 12 },
      sub_Basic_annual:   { id: 'FOUNDING25PCTA', percent_off: 25, duration: 'once' },
      sub_Builder_annual: { id: 'FOUNDING25PCTA', percent_off: 25, duration: 'once' },
      sub_Premium_annual: { id: 'FOUNDING25PCTA', percent_off: 25, duration: 'once' },
      sub_Elite_annual:   { id: 'FOUNDING25PCTA', percent_off: 25, duration: 'once' },
    };
    let foundingSpec = null;
    if (FOUNDING[item] || item.startsWith('retainer_')) {
      const seats = await foundingSeats(sql);
      const alreadyFounding = (Array.isArray(user.badges) ? user.badges : []).includes('founding25');
      // A membership earns founding status by being one of the first 25 paid
      // after the insider launch. Someone who already holds a seat keeps it.
      if (FOUNDING[item] && (seats.open || alreadyFounding)) foundingSpec = FOUNDING[item];
      // Founding members also get 15% off their first three retainer months —
      // unless an unused intake credit exists ($1,500 beats 15%).
      if (item.startsWith('retainer_') && alreadyFounding) {
        const [intake] = await sql`SELECT id FROM entitlements WHERE user_id = ${user.id} AND course_id = 'intake' AND source = 'intake_paid' LIMIT 1`;
        if (!intake) foundingSpec = { id: 'FOUNDRET15X3', percent_off: 15, duration: 'repeating', months: 3 };
      }
    }
    let unitAmount = memberPrice(item, user.tier);
    // A personal intake offer: settings "intake_offer:<email>" = percent off the
    // Full Project Intake for that one person (Keisha, 50%, Nov 9 2026). Set by
    // the team in the DB; the funnel page shows it when the link carries ?offer=.
    let intakeOffer = 0;
    if (item === 'retainer_onboarding') {
      try {
        const [io] = await sql`SELECT value FROM settings WHERE key = ${'intake_offer:' + String(user.email).toLowerCase()}`;
        const pct = parseInt(io?.value, 10);
        if (Number.isFinite(pct) && pct > 0 && pct < 100) { intakeOffer = pct; unitAmount = Math.round(product.amount * (100 - pct) / 100); }
      } catch {}
    }
    const grandfathered = !!foundingSpec;
    const saved = product.amount - unitAmount;
    const productName = grandfathered
      ? `${product.name} — Founding Member`
      : intakeOffer
        ? `${product.name} — ${intakeOffer}% off, for ${firstName(user.name)}`
      : saved > 0
        // State the advertised rate, not the effective one. Prices round DOWN to
        // the nearest $5 in the member's favour, so a 10% discount off $425 lands
        // at $380 — an effective 10.6%, which printed as "11% off" on the receipt
        // while the site promised 10%. Both were true and it read like an error.
        ? `${product.name} — ${TIER_LABELS_SRV[user.tier] || user.tier} member rate (${Math.round(sessionDiscountRate(user.tier) * 100)}% off)`
        : product.name;

    const base = siteUrl();
    // Charge the Product defined once in Stripe wherever one exists at this
    // amount. Stripe then reports real products instead of a new throwaway per
    // sale, and the product's own description and tax code come with it. Only a
    // server-discounted amount (member session rates) still needs a one-off
    // price, and that keeps the inline path rather than charging the wrong one.
    const priceId = await storedPrice(sql, stripe, item, unitAmount);
    const params = {
      mode: product.mode,
      customer_email: user.email,
      line_items: [priceId ? { quantity: 1, price: priceId } : {
        quantity: 1,
        price_data: {
          currency: 'usd',
          unit_amount: unitAmount,
          product_data: { name: productName, ...taxCodeField },
          ...(product.mode === 'subscription' ? { recurring: { interval: product.annual ? 'year' : 'month' } } : {}),
        },
      }],
      metadata: { user_id: String(user.id), item, course_id: body.course_id || '', ...(body.guest ? { guest: '1', acquisition: String(body.acquisition || '').slice(0, 120), ...(body.new_account ? { new_account: '1' } : {}) } : {}) },
      ...(product.mode === 'subscription' ? { subscription_data: { metadata: { user_id: String(user.id), item } } } : {}),
      // A session purchase isn't finished at payment — they still have to pick a
      // time. Send them back to the booking page rather than the homepage, so the
      // next step is in front of them instead of in an email.
      // A session isn't finished at payment — there's a time to pick, a brief to
      // write and documents to attach, and all of that now lives on the member
      // page. Land them on it, in the meetings section.
      success_url: body.guest && item === 'retainer_onboarding'
        ? `${base}/go/intake?success=1`
        : item === 'lnl_year_funnel'
        ? `${base}/go/lunch?pass=1`
        : item.startsWith('session_') && body.guest
        ? `${base}/contact?checkout=success&item=${encodeURIComponent(item)}&claim={CHECKOUT_SESSION_ID}`
        : item.startsWith('session_')
        ? `${base}/membership?checkout=success&item=${encodeURIComponent(item)}#meetings`
        : item === 'retainer_onboarding'
          // The intake is paid — the next thing they must do is book the call.
          ? `${base}/membership?checkout=success&item=retainer_onboarding#gu-advisory`
          : `${base}/?checkout=success&item=${encodeURIComponent(item)}`,
      cancel_url: item === 'lnl_year_funnel' ? `${base}/go/lunch` : item.startsWith('session_') ? `${base}/contact?book=${encodeURIComponent(item.replace(/^session_/, ''))}` : `${base}/?checkout=cancelled`,
    };

    // Month-free gift link: locked to the recipient's email, single use — a
    // forwarded link applies to nobody else. Wins over every other discount.
    let discounted = false;
    // Founding 25: launch pricing for the first year, applied as a visible coupon
    if (foundingSpec && product.mode === 'subscription') {
      let coupon;
      try { coupon = (await stripe.coupons.retrieve(foundingSpec.id)).id; }
      catch {
        coupon = (await stripe.coupons.create({
          id: foundingSpec.id,
          ...(foundingSpec.percent_off ? { percent_off: foundingSpec.percent_off, name: 'Founding Member — 25% off, first year' } : { amount_off: foundingSpec.amount_off, currency: 'usd' }),
          duration: foundingSpec.duration, ...(foundingSpec.months ? { duration_in_months: foundingSpec.months } : {}),
        })).id;
      }
      params.discounts = [{ coupon }];
      discounted = true;
    }
    if (body.gift && product.mode === 'subscription') {
      const [gift] = await sql`SELECT id FROM referrals WHERE code = ${String(body.gift).trim().toUpperCase()}
        AND kind = 'month_free' AND used = FALSE AND expires_at > NOW() AND email = ${user.email}`;
      if (gift) {
        let coupon;
        try { coupon = (await stripe.coupons.retrieve('MONTHFREE')).id; }
        catch { coupon = (await stripe.coupons.create({ id: 'MONTHFREE', percent_off: 100, duration: 'once', name: 'Gift — first month free' })).id; }
        params.discounts = [{ coupon }];
        params.metadata.gift = String(body.gift).trim().toUpperCase();
        discounted = true;
      }
    }
    // Paid intake credits against the first retainer month — automatically
    if (!discounted && item.startsWith('retainer_') && product.mode === 'subscription') {
      const [intake] = await sql`SELECT id FROM entitlements WHERE user_id = ${user.id} AND course_id = 'intake' AND source = 'intake_paid' LIMIT 1`;
      if (intake) {
        let coupon;
        try { coupon = (await stripe.coupons.retrieve('INTAKE1500')).id; }
        catch { coupon = (await stripe.coupons.create({ id: 'INTAKE1500', amount_off: 150000, currency: 'usd', duration: 'once', name: 'Intake credit — first month' })).id; }
        params.discounts = [{ coupon }];
        params.metadata.intake_credit = '1';
        discounted = true;
      }
    }
    // Stretch offer: 10% off first year — only if the recommendation engine
    // actually granted it to this email for this exact tier (URL params alone
    // can't unlock it). Takes precedence over the one-month L&L perk.
    if (!discounted && String(body.promo || '').startsWith('stretch') && product.mode === 'subscription' && product.tier) {
      const [wl] = await sql`SELECT stretch_offer FROM waitlist WHERE email = ${user.email}`;
      const [offerTier, offerPct] = String(wl?.stretch_offer || '').split('|');
      const pct = [10, 15].includes(Number(offerPct)) ? Number(offerPct) : null;
      if (offerTier === product.tier && pct) {
        params.discounts = [{ coupon: await ensureStretchCoupon(stripe, pct) }];
        discounted = true;
      }
    }
    // Pass-alum perk: a course pass that ended within the last 7 days earns 15%
    // off when they commit to a full year of membership — applied automatically.
    if (!discounted && product.mode === 'subscription' && product.tier && product.annual) {
      const [pass] = await sql`SELECT id FROM entitlements WHERE user_id = ${user.id}
        AND source IN ('stripe_onetime', 'stripe_onetime_nudged') AND course_id != 'lunchlearn'
        AND expires_at IS NOT NULL AND expires_at < NOW() AND expires_at > NOW() - interval '7 days' LIMIT 1`;
      if (pass) {
        let coupon;
        try { coupon = (await stripe.coupons.retrieve('PASSJOIN15')).id; }
        catch { coupon = (await stripe.coupons.create({ id: 'PASSJOIN15', percent_off: 15, duration: 'once', name: 'Pass alum — 15% off first year' })).id; }
        params.discounts = [{ coupon }];
        discounted = true;
      }
    }
    // Annual billing: 10% off, shown as a visible discount on the checkout page.
    // The pass-alum 15% (above) supersedes it — they never stack.
    if (!discounted && product.mode === 'subscription' && product.annual) {
      let coupon;
      try { coupon = (await stripe.coupons.retrieve('ANNUAL10')).id; }
      catch { coupon = (await stripe.coupons.create({ id: 'ANNUAL10', percent_off: 10, duration: 'forever', name: 'Annual billing — 10% off' })).id; }
      params.discounts = [{ coupon }];
      discounted = true;
    }
    // Referred member: 10% off the first 12 months, capped at \$150 for the
    // year — Member gets a clean 10%, higher tiers get \$12.50/mo off (the cap
    // spread evenly). Server-validated against the partner_codes table; annual
    // checkouts already carry ANNUAL10, and discounts never stack.
    // Fixed dollars for 24 months, stepped by tier (the referral memo's final
    // structure): Member \$5 · Builder \$15 · Premium \$20 · Owner \$25 off per
    // month, rolling to list price at month 25. Dollars, not a percentage, so
    // the exposure stays capped at the top of the ladder.
    const REF_OFF = { sub_Basic: 500, sub_Builder: 1500, sub_Premium: 2000, sub_Elite: 2500 };
    if (!discounted && product.mode === 'subscription' && REF_OFF[item] && !product.annual && user.referred_code) {
      const [pc] = await sql`SELECT code FROM partner_codes WHERE code = ${user.referred_code}`;
      if (pc) {
        const off = REF_OFF[item];
        const id = 'REF2Y' + off;
        let coupon;
        try { coupon = (await stripe.coupons.retrieve(id)).id; }
        catch { coupon = (await stripe.coupons.create({ id, amount_off: off, currency: 'usd', duration: 'repeating', duration_in_months: 24, name: `Referred by a GroundUp partner — \$${(off / 100).toFixed(0)} off/mo for 2 years` })).id; }
        params.discounts = [{ coupon }];
        discounted = true;
      }
    }
    // Lunch & Learn perk: 25% off the first month of any membership, automatically
    if (!discounted && product.mode === 'subscription' && user.lnl_discount_until && new Date(user.lnl_discount_until) > new Date()) {
      params.discounts = [{ coupon: await ensureLnlCoupon(stripe) }];
    }

    // Meetings with Dr. Merritt take a promotion code at checkout (Dakotah, Dec 8,
    // 2026: MEETGINA20, 20% off one meeting, on top of any member price). Only
    // meeting checkouts show the code box, so a code can't be used on anything else.
    if (item.startsWith('session_') && !params.discounts) params.allow_promotion_codes = true;
    const checkout = await stripe.checkout.sessions.create(params);
    return res.json({ url: checkout.url });
  } catch (err) {
    console.error('stripe error', err);
    return res.status(500).json({ error: err.message || 'Payment error' });
  }
}
