// Rough cost estimates shown to the team before they run something.
//
// Starts from defaults worked out from past usage, then learns from what runs
// actually cost: each finished fact-check and second opinion updates a running
// average of cost per claim (and words per claim); the smaller tasks use their
// average cost per call over the last 30 days. Estimates are deliberately
// rough — they're there so people know roughly what a click costs.

const storage = require('./storage');

const DEFAULTS = {
  wordsPerClaim: 100,      // a typical piece has about one checkable claim per 100 words
  factCheckPerClaim: 0.20, // Opus, including claim extraction and the final review
  secondOpinionPerClaim: 0.45, // Fable
  headlines: 0.15,
  social: 0.50,            // four platforms plus Instagram cards
  copyEdit: 0.25,
};
const ALPHA = 0.3; // weight of the newest run in the running averages

async function learned() {
  return (await storage.getSetting('cost_model', {})) || {};
}

function ema(prev, value, n) {
  if (!Number.isFinite(value) || value <= 0) return prev;
  return n > 0 && Number.isFinite(prev) ? prev * (1 - ALPHA) + value * ALPHA : value;
}

// Record a finished run. kind: 'factCheck' | 'secondOpinion'.
async function recordRun({ kind, claims, words, cost }) {
  try {
    if (!claims || !cost) return;
    const m = await learned();
    if (kind === 'factCheck') {
      const n = m.factCheckRuns || 0;
      m.factCheckPerClaim = ema(m.factCheckPerClaim, cost / claims, n);
      // (clamped so one unusual piece can't skew the estimate much)
      if (words) m.wordsPerClaim = ema(m.wordsPerClaim, Math.min(400, Math.max(30, words / claims)), n);
      m.factCheckRuns = n + 1;
    } else if (kind === 'secondOpinion') {
      const n = m.secondOpinionRuns || 0;
      m.secondOpinionPerClaim = ema(m.secondOpinionPerClaim, cost / claims, n);
      m.secondOpinionRuns = n + 1;
    }
    await storage.setSetting('cost_model', m);
  } catch (e) {
    console.error('[estimates] could not record run:', e.message);
  }
}

async function avgPerCall(where, args) {
  const store = storage.getStore();
  if (!store) return null;
  const since = new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10);
  const row = await store.get(`SELECT SUM(cost) AS cost, SUM(calls) AS calls FROM ai_usage_daily WHERE day >= ? AND ${where}`, [since, ...args]);
  const calls = Number(row?.calls || 0);
  return calls >= 3 ? Number(row.cost || 0) / calls : null;
}

async function current() {
  const m = await learned();
  let headlines = DEFAULTS.headlines, social = DEFAULTS.social, copyEdit = DEFAULTS.copyEdit;
  try {
    const h = await avgPerCall(`task = ?`, ['headlines']);
    if (h != null) headlines = h;
    const s = await avgPerCall(`task LIKE ? AND task NOT LIKE ?`, ['social-%', '%-shorten']);
    const ig = await avgPerCall(`task = ?`, ['ig-cards']);
    if (s != null) social = s * 4 + (ig != null ? ig : 0.1);
    const c = await avgPerCall(`task = ?`, ['copy-edit']);
    if (c != null) copyEdit = c;
  } catch (e) {
    console.error('[estimates] usage lookup failed:', e.message);
  }
  return {
    wordsPerClaim: m.wordsPerClaim || DEFAULTS.wordsPerClaim,
    factCheckPerClaim: m.factCheckPerClaim || DEFAULTS.factCheckPerClaim,
    secondOpinionPerClaim: m.secondOpinionPerClaim || DEFAULTS.secondOpinionPerClaim,
    headlines, social, copyEdit,
    learnedFrom: { factChecks: m.factCheckRuns || 0, secondOpinions: m.secondOpinionRuns || 0 },
  };
}

module.exports = { recordRun, current, DEFAULTS };
