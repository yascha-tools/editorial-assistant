// Spending limits for AI calls.
//
// - Daily limit (default in models.config.json, editable on /admin). Web
//   research — the fact-checker and its second opinion — stops once today's
//   spend reaches it. Everything else (headlines, copy-edit, social...) keeps
//   working up to twice the limit, so a busy news day can't lock the team out
//   of cheap tools, but nothing can run away.
// - Per-run caps for a single fact-check / second opinion (see server.js).
// - An email to the admin when today's spend passes 80% and 100% of the limit
//   (if email is configured; otherwise a banner on /admin).
//
// Costs are estimates at list prices from models.config.json, recorded per
// call in ai_usage_daily. Days are UTC, matching the Anthropic Console.

const storage = require('./storage');
const { config, BudgetError } = require('./claude');
const { notifyAdmin, appUrl } = require('./notify');

const DEFAULTS = {
  dailyUSD: 50, factCheckRunUSD: 10, secondOpinionRunUSD: 10, alertAtFraction: 0.8,
  ...Object.fromEntries(Object.entries(config.budget || {}).filter(([k]) => !k.startsWith('_'))),
};
const HEAVY_TASK = /^fact-/;
const MAX_USD = 1000;

function utcDay() { return new Date().toISOString().slice(0, 10); }

function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

async function getLimits() {
  const saved = (await storage.getSetting('budget', {})) || {};
  return {
    dailyUSD: num(saved.dailyUSD, DEFAULTS.dailyUSD),
    factCheckRunUSD: num(saved.factCheckRunUSD, DEFAULTS.factCheckRunUSD),
    secondOpinionRunUSD: num(saved.secondOpinionRunUSD, DEFAULTS.secondOpinionRunUSD),
    alertAtFraction: DEFAULTS.alertAtFraction,
  };
}

async function setLimits(patch = {}) {
  const current = await getLimits();
  const next = { ...current };
  for (const key of ['dailyUSD', 'factCheckRunUSD', 'secondOpinionRunUSD']) {
    if (patch[key] === undefined || patch[key] === '') continue;
    const n = Number(patch[key]);
    if (!Number.isFinite(n) || n <= 0 || n > MAX_USD) throw new Error(`Limits must be between $0 and $${MAX_USD}.`);
    next[key] = Math.round(n * 100) / 100;
  }
  await storage.setSetting('budget', { dailyUSD: next.dailyUSD, factCheckRunUSD: next.factCheckRunUSD, secondOpinionRunUSD: next.secondOpinionRunUSD });
  return next;
}

async function spentToday() {
  const store = storage.getStore();
  if (!store) return 0;
  const row = await store.get(`SELECT SUM(cost) AS cost FROM ai_usage_daily WHERE day = ?`, [utcDay()]);
  return Number(row?.cost || 0);
}

// Called by lib/claude.js before every model call.
async function guard({ task }) {
  let limits, spent;
  try {
    [limits, spent] = await Promise.all([getLimits(), spentToday()]);
  } catch (e) {
    console.error('[budget] could not read spend; allowing call:', e.message);
    return;
  }
  const heavy = HEAVY_TASK.test(task);
  const limit = heavy ? limits.dailyUSD : limits.dailyUSD * 2;
  if (spent >= limit) {
    throw new BudgetError(heavy
      ? `Today's AI spending limit ($${limits.dailyUSD}) has been reached, so fact-checking is paused until tomorrow (UTC). An admin can raise the limit on the /admin page.`
      : `Today's AI spending has reached twice the daily limit ($${limits.dailyUSD}), so the tools are paused until tomorrow (UTC). An admin can raise the limit on the /admin page.`);
  }
}

// Called after each call is logged: alert the admin once per level per day.
async function checkAlerts() {
  try {
    const [limits, spent] = await Promise.all([getLimits(), spentToday()]);
    const day = utcDay();
    const level = spent >= limits.dailyUSD ? 'over' : spent >= limits.dailyUSD * limits.alertAtFraction ? 'near' : null;
    if (!level) return;
    const key = `budget_alert_${day}`;
    const sent = await storage.getSetting(key, null);
    if (sent === level || sent === 'over') return;
    await storage.setSetting(key, level);
    const subject = level === 'over'
      ? `Editorial tool: daily AI limit reached ($${spent.toFixed(2)} of $${limits.dailyUSD})`
      : `Editorial tool: ${Math.round(limits.alertAtFraction * 100)}% of today's AI limit used ($${spent.toFixed(2)} of $${limits.dailyUSD})`;
    const text = `${subject}.\n\n${level === 'over' ? 'Fact-checks are paused until tomorrow (UTC); other tools keep working up to twice the limit.' : 'Fact-checks will pause if spending reaches the limit.'}\n\nSee what it was spent on, or change the limit: ${appUrl('/admin')}`;
    await notifyAdmin(subject, text);
  } catch (e) {
    console.error('[budget] alert check failed:', e.message);
  }
}

async function status() {
  const [limits, spent] = await Promise.all([getLimits(), spentToday()]);
  return { ...limits, spentToday: spent, day: utcDay(), defaults: { dailyUSD: DEFAULTS.dailyUSD, factCheckRunUSD: DEFAULTS.factCheckRunUSD, secondOpinionRunUSD: DEFAULTS.secondOpinionRunUSD } };
}

module.exports = { getLimits, setLimits, spentToday, guard, checkAlerts, status, BudgetError };
