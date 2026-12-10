// Persuasion Editorial Assistant — front end
const { api, stream, escapeHtml: esc, renderDoc, OptionsPanel, openRuleModal, copy } = window.Shared;
const $ = id => document.getElementById(id);

const PLATFORMS = {
  substack: { label: 'Substack Notes', limit: 1500 },
  twitter: { label: 'X', limit: 256 },
  linkedin: { label: 'LinkedIn', limit: 1300 },
  instagram: { label: 'Instagram', limit: 2200 },
};

// Cmd/Ctrl+A inside a result box selects just that box
document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'a') {
    const el = document.activeElement;
    if (el && el.classList.contains('output-box')) {
      e.preventDefault();
      const range = document.createRange();
      range.selectNodeContents(el);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    }
  }
});

// ---------------- Style guides ----------------
const guideEls = { headlines: $('headlines-guide'), socialMedia: $('social-guide'), copyEdit: $('copyedit-guide'), factCheck: $('factcheck-guide') };
const originalGuides = {};
(async function loadStyleGuides() {
  try {
    const data = await api('/api/style-guides');
    for (const k of Object.keys(guideEls)) { guideEls[k].value = data[k] || ''; originalGuides[k] = data[k] || ''; }
  } catch (err) { console.error('Failed to load style guides:', err); }
})();
// Only send a guide when the editor changed it this session
function guideOverride(key) {
  const v = guideEls[key].value;
  return v !== originalGuides[key] ? v : undefined;
}
$('toggle-style-guides').addEventListener('click', () => {
  $('style-guides-panel').classList.toggle('hidden');
  $('toggle-style-guides').classList.toggle('active');
});
$('propose-rule-link').addEventListener('click', e => { e.preventDefault(); openRuleModal({}); });

// ---------------- Article input ----------------
const articleText = $('article-text');
const titleInput = $('current-title');
const dekInput = $('current-dek');
const authorInput = $('author');
let formattingSource = 'plain';
let articleImage = ''; // lead image of a fetched Substack post / Google Doc
let titleTouched = false;
titleInput.addEventListener('input', () => { titleTouched = true; });

function hasMarkup(text) {
  return /(^|[^*\w])\*[^*\s][^*\n]*\*(?!\w)/.test(text) || /\[[^\]]+\]\(https?:\/\//.test(text);
}
function formattingFor(text) {
  return formattingSource === 'rich' || hasMarkup(text) ? 'rich' : 'plain';
}
function guessTitle(text) {
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
  if (lines.length < 3) return '';
  const first = lines[0].replace(/^#+\s*/, '').replace(/[*_]/g, '');
  return /^#\s/.test(lines[0]) || (first.split(/\s+/).length <= 20 && !/[.:;,]$/.test(first)) ? first : '';
}
function maybeFillTitle(title, dek) {
  if (!titleTouched && !titleInput.value.trim() && title) titleInput.value = title;
  if (dek && !dekInput.value.trim()) dekInput.value = dek;
}

$('fetch-doc-btn').addEventListener('click', async () => {
  const url = $('doc-url').value.trim();
  const status = $('doc-status');
  if (!url) { status.textContent = 'Please enter a URL'; status.className = 'doc-status error'; return; }
  status.textContent = 'Fetching document…';
  status.className = 'doc-status';
  $('fetch-doc-btn').disabled = true;
  try {
    const data = await api('/api/fetch-doc', { url });
    articleText.value = data.content;
    updateCostEstimate();
    formattingSource = 'rich';
    titleTouched = false;
    titleInput.value = data.title || '';
    dekInput.value = data.subtitle || '';
    if (data.author) authorInput.value = data.author;
    articleImage = data.image || '';
    status.textContent = 'Document loaded — italics and links preserved.';
    status.className = 'doc-status success';
  } catch (err) {
    status.textContent = err.message;
    status.className = 'doc-status error';
  } finally {
    $('fetch-doc-btn').disabled = false;
  }
});

// Paste: convert rich clipboard content (Google Docs, Word, web pages) so
// italics and links survive as *asterisks* and [text](url).
articleText.addEventListener('paste', async (e) => {
  const html = e.clipboardData?.getData('text/html');
  if (!html) return;
  e.preventDefault();
  const plain = e.clipboardData.getData('text/plain');
  const start = articleText.selectionStart, end = articleText.selectionEnd;
  const wasEmpty = !articleText.value.trim();
  let insert = plain;
  try {
    const data = await api('/api/convert-html', { html });
    if (data.text && data.text.trim()) {
      insert = data.text;
      formattingSource = 'rich';
      if (wasEmpty) maybeFillTitle(data.title || guessTitle(data.text));
    }
  } catch (_) { /* fall back to plain text */ }
  articleText.setRangeText(insert, start, end, 'end');
  articleText.dispatchEvent(new Event('input'));
});
// ---------------- Cost estimates ----------------
// Rough, learned from past runs (see lib/estimates.js on the server).
let costModel = null;
api('/api/cost-estimates', null, 'GET').then(m => { costModel = m; updateCostEstimate(); updateSecondOpinionButton?.(); }).catch(() => {});

function wordCount(text) {
  return (text || '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_#>]/g, ' ').split(/\s+/).filter(Boolean).length;
}

// "~$3", "~$2.50", "~$0.40", "under $0.10"
function approx(n) {
  if (!(n > 0)) return '';
  if (n < 0.1) return 'under $0.10';
  if (n < 1) return `~$${(Math.round(n * 20) / 20).toFixed(2)}`;
  if (n < 10) { const v = Math.round(n * 2) / 2; return `~$${v % 1 ? v.toFixed(2) : v}`; }
  return `~$${Math.round(n)}`;
}

function factCheckEstimate(words) {
  if (!costModel) return 0;
  const claims = Math.max(3, Math.round(words / costModel.wordsPerClaim));
  return claims * costModel.factCheckPerClaim;
}

function updateCostEstimate() {
  const el = $('cost-estimate');
  if (!el) return;
  const words = wordCount(articleText.value);
  if (!costModel || words < 50) { el.textContent = ''; return; }
  const parts = [];
  if ($('task-headlines').checked) parts.push(['headlines', costModel.headlines]);
  if ($('task-social').checked) parts.push(['social', costModel.social]);
  if ($('task-copyedit').checked) parts.push(['copy-edit', costModel.copyEdit * Math.max(1, words / 2000)]);
  if ($('task-factcheck').checked) parts.push(['fact-check', factCheckEstimate(words)]);
  if (!parts.length) { el.textContent = ''; return; }
  const total = parts.reduce((s, p) => s + p[1], 0);
  el.innerHTML = `Estimated cost: <strong>${approx(total)}</strong>${parts.length > 1 ? ` <span class="muted">(${parts.map(([k, v]) => `${k} ${approx(v)}`).join(' · ')})</span>` : ''}`;
}
['task-headlines', 'task-social', 'task-copyedit', 'task-factcheck'].forEach(id => $(id).addEventListener('change', updateCostEstimate));

articleText.addEventListener('input', () => {
  updateCostEstimate();
  if (!articleText.value.trim()) { formattingSource = 'plain'; return; }
  maybeFillTitle(guessTitle(articleText.value));
});

function basePayload() {
  return {
    article: articleText.value.trim(),
    currentTitle: titleInput.value.trim(),
    currentDek: dekInput.value.trim(),
    author: authorInput.value.trim(),
    guidance: $('guidance').value.trim(),
  };
}

// Copy the article as formatted text (italics, links, headings) — no asterisks or brackets.
$('copy-article-btn').addEventListener('click', e => {
  if (!articleText.value.trim()) return;
  window.Shared.copyMarkdownRich(articleText.value, e.currentTarget);
});

// ---------------- Headlines ----------------
const headlinesPanel = new OptionsPanel({
  root: $('headlines-panel'),
  endpoint: '/api/headlines',
  scope: 'headlines',
  payload: () => ({ ...basePayload(), styleGuide: guideOverride('headlines') }),
  renderOption: o => `<span class="headline-style">${esc(o.style)}</span><h3>${esc(o.headline)}</h3><p>${esc(o.dek)}</p>`,
  copyItems: o => [{ label: 'Copy headline', text: o.headline }, { label: 'Copy dek', text: o.dek }, { label: 'Copy both', text: `${o.headline}\n\n${o.dek}` }],
  describe: o => `${o.headline} — ${o.dek}`,
});

// ---------------- Social ----------------
const socialPanels = {};
let currentPlatform = 'substack';
$('social-tabs').innerHTML = Object.entries(PLATFORMS).map(([k, p]) =>
  `<button class="tab-btn ${k === currentPlatform ? 'active' : ''}" data-platform="${k}">${esc(p.label)}</button>`).join('')
  + `<button class="tab-btn" data-platform="igcards">IG Cards</button>`;
$('social-panels').innerHTML = Object.keys(PLATFORMS).map(k =>
  `<div class="social-panel ${k === currentPlatform ? '' : 'hidden'}" id="social-panel-${k}"></div>`).join('')
  + `<div class="social-panel hidden" id="social-panel-igcards"></div>`;
for (const [k, p] of Object.entries(PLATFORMS)) {
  socialPanels[k] = new OptionsPanel({
    root: $(`social-panel-${k}`),
    endpoint: '/api/social',
    scope: 'social',
    extra: { platform: k },
    payload: () => ({ ...basePayload(), styleGuide: guideOverride('socialMedia') }),
    renderOption: o => `<p class="social-text">${esc(o.text).replace(/\n/g, '<br>')}</p><div class="char-count ${o.text.length > p.limit ? 'over' : ''}">${o.text.length} / ${p.limit} characters${k === 'twitter' ? ' (leaves room for the link)' : ''}</div>`,
    copyItems: o => [{ label: 'Copy', text: o.text }],
    describe: o => o.text,
  });
}
const igPanel = new window.IGPanel({
  root: $('social-panel-igcards'),
  payload: () => basePayload(),
  articleImage: () => articleImage,
});

$('social-tabs').addEventListener('click', e => {
  const btn = e.target.closest('.tab-btn');
  if (!btn) return;
  currentPlatform = btn.dataset.platform;
  document.querySelectorAll('#social-tabs .tab-btn').forEach(b => b.classList.toggle('active', b === btn));
  document.querySelectorAll('.social-panel').forEach(el => el.classList.toggle('hidden', el.id !== `social-panel-${currentPlatform}`));
});

// ---------------- Copy-edit ----------------
// Results are notes on the original text. Errors are applied by default and
// suggestions on request; "Edited version" shows the text with those changes,
// and both versions can be copied with formatting for Google Docs / Substack.
let copyEdit = null; // { doc, issues, view }

const canApply = i => i.start != null && !i.approximate;
const willApply = i => canApply(i) && (i.severity === 'error' ? !i.dismissed : !!i.accepted);

function editedVersion() {
  const edits = copyEdit.issues.filter(willApply).map(i => ({ id: i.id, start: i.start, end: i.end, replacement: i.replacement }));
  return window.LiteDoc.applyEdits(copyEdit.doc, edits);
}

function renderCopyEdit() {
  const { doc, issues, view } = copyEdit;
  const edited = editedVersion();
  document.querySelectorAll('#copyedit-toolbar .seg-btn').forEach(b => b.classList.toggle('active', b.dataset.view === view));
  if (view === 'edited') {
    const byId = new Map(issues.map(i => [i.id, i]));
    $('copyedit-doc').innerHTML = renderDoc(edited.doc, edited.ranges.map(r => {
      const i = byId.get(r.id);
      return { start: r.start, end: r.end, id: `ce${r.id}`, label: r.id, cls: 'ce-applied', title: `${r.id}. was “${i.quote}”\n${i.explanation}` };
    }));
  } else {
    const highlights = issues.filter(i => i.start != null && !(i.severity === 'error' && i.dismissed)).map(i => ({
      start: i.start, end: i.end, id: `ce${i.id}`, label: i.id,
      cls: i.severity === 'error' ? 'ce-error' : `ce-suggestion${i.accepted ? ' ce-accepted' : ''}`,
      title: `${i.id}. “${i.quote}” → “${i.replacement}”\n${i.explanation}`,
    }));
    $('copyedit-doc').innerHTML = renderDoc(doc, highlights);
  }
  const item = i => {
    const applying = willApply(i);
    const faded = i.severity === 'error' && i.dismissed;
    const toggle = canApply(i)
      ? `<button class="mini-btn ${applying ? 'on' : ''}" data-act="toggle">${applying ? '✓ In edited version' : 'Apply'}</button>`
      : '';
    const note = i.start == null ? '<span class="cat warn">not found in text</span>' : (i.approximate ? '<span class="cat warn">location uncertain — fix by hand</span>' : '');
    return `<li class="issue-item ${faded ? 'dismissed' : ''} ${i.severity !== 'error' && i.accepted ? 'accepted' : ''}" id="ce-item-${i.id}" data-id="${i.id}">
      <div class="issue-head"><span class="num">${i.id}</span><span class="cat">${esc(i.category.replace('_', ' '))}</span>${note}</div>
      <div class="issue-change"><span class="q">${esc(i.quote)}</span> → <span class="fix">${esc(i.replacement) || '<em>(delete)</em>'}</span></div>
      <div class="expl">${esc(i.explanation)}</div>
      <div class="item-actions">
        ${toggle}
        <button class="mini-btn" data-act="copyfix">Copy fix</button>
        <button class="mini-btn" data-act="rule">Don't flag this again…</button>
      </div></li>`;
  };
  const errors = issues.filter(i => i.severity === 'error');
  const suggestions = issues.filter(i => i.severity !== 'error');
  $('copyedit-errors').innerHTML = errors.map(item).join('') || '<li class="muted">No errors found.</li>';
  $('copyedit-suggestions').innerHTML = suggestions.map(item).join('') || '<li class="muted">None.</li>';
  $('copyedit-suggestion-count').textContent = `(${suggestions.length})`;
  const nErr = errors.filter(i => !i.dismissed).length;
  const nApplied = edited.ranges.length;
  let summary = `${nErr} error${nErr === 1 ? '' : 's'} and ${suggestions.length} suggestion${suggestions.length === 1 ? '' : 's'}. The edited version includes ${nApplied} change${nApplied === 1 ? '' : 's'} — errors are in unless you turn them off; suggestions only if you click Apply.`;
  if (edited.skipped.length) summary += ` (${edited.skipped.length} overlapping change${edited.skipped.length === 1 ? ' was' : 's were'} left out: ${edited.skipped.join(', ')}.)`;
  $('copyedit-summary').textContent = summary;
}

async function runCopyEdit() {
  $('copyedit-section').classList.remove('hidden');
  $('copyedit-body').classList.add('hidden');
  $('copyedit-toolbar').classList.add('hidden');
  $('copyedit-status').innerHTML = '<span class="spin-inline"></span> Copy-editing…';
  try {
    const p = basePayload();
    const data = await api('/api/copy-edit', { article: p.article, guidance: p.guidance, formatting: formattingFor(p.article), styleGuide: guideOverride('copyEdit') });
    copyEdit = { doc: data.doc, issues: data.issues.map(i => ({ ...i, dismissed: false, accepted: false })), view: 'marked' };
    $('copyedit-status').textContent = formattingFor(p.article) === 'plain' ? 'Note: this text was pasted without formatting, so italics weren’t checked.' : '';
    $('copyedit-body').classList.remove('hidden');
    $('copyedit-toolbar').classList.remove('hidden');
    renderCopyEdit();
  } catch (e) {
    $('copyedit-status').innerHTML = `<span class="inline-error">Copy-edit failed: ${esc(e.message)}</span>`;
  }
}

$('copyedit-toolbar').addEventListener('click', e => {
  if (!copyEdit) return;
  const seg = e.target.closest('.seg-btn');
  if (seg) { copyEdit.view = seg.dataset.view; renderCopyEdit(); return; }
  if (e.target.id === 'copy-original-btn') {
    window.Shared.copyRich(window.LiteDoc.toHtml(copyEdit.doc), copyEdit.doc.text, e.target);
  }
  if (e.target.id === 'copy-edited-btn') {
    const ed = editedVersion().doc;
    window.Shared.copyRich(window.LiteDoc.toHtml(ed), ed.text, e.target);
  }
});

$('copyedit-section').addEventListener('click', e => {
  const mark = e.target.closest('mark.hl, sup.hl-num');
  if (mark) {
    const id = mark.dataset.ids.split(' ')[0].replace('ce', '');
    const li = $(`ce-item-${id}`);
    if (li) { li.closest('details')?.setAttribute('open', ''); li.scrollIntoView({ behavior: 'smooth', block: 'center' }); li.classList.add('flash'); setTimeout(() => li.classList.remove('flash'), 1200); }
    return;
  }
  const btn = e.target.closest('[data-act]');
  const li = e.target.closest('.issue-item');
  if (!btn || !li || !copyEdit) return;
  const issue = copyEdit.issues.find(i => i.id === Number(li.dataset.id));
  if (btn.dataset.act === 'copyfix') copy(issue.replacement, btn);
  if (btn.dataset.act === 'toggle') {
    if (issue.severity === 'error') issue.dismissed = !issue.dismissed;
    else issue.accepted = !issue.accepted;
    renderCopyEdit();
  }
  if (btn.dataset.act === 'rule') {
    openRuleModal({
      scope: 'copyEdit',
      text: `Don't flag ${issue.category.replace('_', ' ')} issues like “${issue.quote}” → “${issue.replacement}”: `,
      context: `Flag the editor disagreed with: “${issue.quote}” → “${issue.replacement}” (${issue.explanation})`,
    });
  }
});
$('show-suggestions').addEventListener('change', e => $('copyedit-section').classList.toggle('hide-suggestions', !e.target.checked));

// ---------------- Fact-check ----------------
let fc = null; // { doc, claims: Map, results: Map, final, filter }
const SEVERITY = { incorrect: 0, imprecise: 1, unsupported: 2 };
const VERDICT_LABEL = { incorrect: 'Incorrect', imprecise: 'Imprecise', unsupported: 'Unsupported', correct: 'Correct', opinion: 'Opinion' };

function fcItem(c, r, { compact = false } = {}) {
  const verdict = r && !r.unchecked ? r.verdict : 'pending';
  const legal = (r && r.legal_sensitivity) || c.legal_sensitivity;
  const sources = r && r.sources && r.sources.length
    ? `<div class="sources">${r.sources.map(s => `<a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.title || s.url)}</a>`).join(' · ')}</div>` : '';
  return `<li class="issue-item fc-item" id="fc-item-${c.id}" data-id="${c.id}">
    <div class="issue-head"><span class="badge v-${verdict}">${esc(r && r.unchecked ? 'Not checked' : VERDICT_LABEL[verdict] || 'Checking…')}</span>${legal ? '<span class="badge legal">Legal</span>' : ''}${c.start == null ? '<span class="cat warn">not found in text</span>' : ''}</div>
    <div class="claim-quote">“${esc(c.quote)}”</div>
    ${compact ? '' : `<div class="claim-restated">${esc(c.claim)}</div>`}
    ${r && r.secondOpinion ? `<div class="second-note">Second opinion${r.changed && r.priorVerdict ? ` — first check said <em>${esc(VERDICT_LABEL[r.priorVerdict] || r.priorVerdict)}</em>` : r.unchecked ? '' : ' — agrees with the first check'}</div>` : ''}
    ${r ? `<div class="expl">${esc(r.explanation)}</div>` : ''}
    ${r && r.correction ? `<div class="correction"><strong>Accurate version:</strong> ${esc(r.correction)}</div>` : ''}
    ${sources}
    ${!compact && r && !r.unchecked && SEVERITY[verdict] != null ? `<div class="item-actions"><button class="mini-btn" data-act="fc-rule">Don't flag this kind of thing again…</button></div>` : ''}
  </li>`;
}

const FILTER_LABEL = { incorrect: 'Incorrect', imprecise: 'Imprecise', unsupported: 'Unsupported', correct: 'Checked and fine', pending: 'Being checked', legal: 'Legally sensitive', opinion: 'Opinion (not checkable)' };

function claimMatches(c, filter) {
  const r = fc.results.get(c.id);
  if (filter === 'pending') return !r || !!r.unchecked;
  if (filter === 'legal') return !!((r && r.legal_sensitivity) || c.legal_sensitivity);
  return !!r && !r.unchecked && r.verdict === filter;
}

function renderFactCheck() {
  const claims = [...fc.claims.values()];
  // Legend chips double as filters, with counts
  document.querySelectorAll('#fc-legend [data-filter]').forEach(b => {
    const f = b.dataset.filter;
    if (f === 'pending' && b.firstChild) b.firstChild.textContent = fc.final ? 'Not checked ' : 'Being checked ';
    if (!f) { b.classList.toggle('hidden', !fc.filter); return; }
    const n = claims.filter(c => claimMatches(c, f)).length;
    b.querySelector('.n').textContent = n;
    b.disabled = n === 0;
    b.classList.toggle('active', fc.filter === f);
    b.classList.toggle('hidden', f === 'opinion' && n === 0);
  });
  $('factcheck-doc').dataset.filter = fc.filter || '';
  $('fc-default').classList.toggle('hidden', !!fc.filter);
  $('fc-filtered').classList.toggle('hidden', !fc.filter);
  if (fc.filter) {
    const list = claims.filter(c => claimMatches(c, fc.filter)).sort((a, b) => (a.start ?? 1e9) - (b.start ?? 1e9));
    $('fc-filtered-title').innerHTML = `${esc(fc.filter === 'pending' && fc.final ? 'Not checked' : FILTER_LABEL[fc.filter])} (${list.length}) <button class="link-btn" data-filter-reset>Show all</button>`;
    $('fc-filtered-list').innerHTML = list.map(c => fcItem(c, fc.results.get(c.id))).join('') || '<li class="muted">None.</li>';
  }
  const highlights = [];
  for (const c of claims) {
    if (c.start == null) continue;
    const r = fc.results.get(c.id);
    if (r && r.verdict === 'opinion') continue;
    const legal = (r && r.legal_sensitivity) || c.legal_sensitivity;
    highlights.push({
      start: c.start, end: c.end, id: `fc${c.id}`,
      cls: `v-${r && !r.unchecked ? r.verdict : 'pending'}${legal ? ' legal' : ''}`,
      label: r && !r.unchecked && SEVERITY[r.verdict] != null ? '!' : null,
      // (dimmed by CSS when a different category is selected)
      title: r ? (r.unchecked ? r.explanation : `${VERDICT_LABEL[r.verdict]}: ${r.explanation}`) : 'Being checked…',
    });
  }
  $('factcheck-doc').innerHTML = renderDoc(fc.doc, highlights);

  const rank = c => { const r = fc.results.get(c.id); return r.unchecked ? 9 : SEVERITY[r.verdict]; };
  const attention = claims.filter(c => SEVERITY[fc.results.get(c.id)?.verdict] != null)
    .sort((a, b) => rank(a) - rank(b) || (a.start ?? 1e9) - (b.start ?? 1e9));
  const legal = claims.filter(c => fc.results.get(c.id)?.legal_sensitivity || c.legal_sensitivity);
  const fine = claims.filter(c => fc.results.get(c.id)?.verdict === 'correct');
  const pending = claims.filter(c => !fc.results.has(c.id));

  $('fc-attention').innerHTML = attention.map(c => fcItem(c, fc.results.get(c.id))).join('')
    || `<li class="muted">${pending.length ? 'Nothing flagged yet.' : 'Nothing flagged.'}</li>`;
  $('fc-attn-count').textContent = `(${attention.length})`;
  $('fc-legal').innerHTML = legal.map(c => fcItem(c, fc.results.get(c.id), { compact: true })).join('') || '<li class="muted">None.</li>';
  $('fc-legal-count').textContent = `(${legal.length})`;
  $('fc-legal-wrap').open = legal.length > 0 && legal.length <= 6;
  $('fc-fine').innerHTML = fine.map(c => fcItem(c, fc.results.get(c.id), { compact: true })).join('') || '<li class="muted">None yet.</li>';
  $('fc-fine-count').textContent = `(${fine.length})`;
}

async function runFactCheck() {
  $('factcheck-section').classList.remove('hidden');
  $('factcheck-body').classList.add('hidden');
  const status = $('factcheck-status');
  status.innerHTML = '<span class="spin-inline"></span> Starting fact-check…';
  const p = basePayload();
  fc = { doc: null, claims: new Map(), results: new Map(), final: false, filter: '', article: p.article, styleGuide: guideOverride('factCheck'), cost: 0 };
  $('fc-second-btn').classList.add('hidden');
  $('fc-second-status').classList.add('hidden');
  let failed = false;
  try {
    await stream('/api/fact-check', { article: p.article, guidance: p.guidance, styleGuide: fc.styleGuide }, ev => {
      if (ev.type === 'progress') status.innerHTML = `<span class="spin-inline"></span> ${esc(ev.message)}`;
      if (ev.type === 'claims') {
        fc.doc = ev.doc;
        ev.claims.forEach(c => fc.claims.set(c.id, c));
        $('factcheck-body').classList.remove('hidden');
        renderFactCheck();
      }
      if (ev.type === 'verdicts') { ev.results.forEach(r => fc.results.set(r.id, r)); renderFactCheck(); }
      if (ev.type === 'final') { fc.results = new Map(ev.results.map(r => [r.id, r])); fc.final = true; fc.cost = ev.cost || 0; fc.capped = ev.capped; fc.limit = ev.limit; renderFactCheck(); }
      if (ev.type === 'error') { failed = true; status.innerHTML = `<span class="inline-error">Fact-check failed: ${esc(ev.error)}</span>`; }
    });
    if (!failed) {
      const flagged = [...fc.results.values()].filter(r => SEVERITY[r.verdict] != null && !r.unchecked).length;
      const unchecked = [...fc.results.values()].filter(r => r.unchecked).length;
      const why = fc.capped ? `this fact-check reached its $${esc(String(fc.limit))} spending cap` : 'see the notes on each';
      status.innerHTML = fc.claims.size
        ? `Done — checked ${fc.claims.size - unchecked} claims; ${flagged} need${flagged === 1 ? 's' : ''} attention.${unchecked ? ` <span class="inline-error">${unchecked} not checked (${why}).</span>` : ''} <span class="cost-note">Estimated cost: ${money(fc.cost)}</span>`
        : `No checkable factual claims found. <span class="cost-note">Estimated cost: ${money(fc.cost)}</span>`;
      updateSecondOpinionButton();
    }
  } catch (e) {
    status.innerHTML = `<span class="inline-error">Fact-check failed: ${esc(e.message)}</span>`;
  }
}

function money(n) { return `$${(Number(n) || 0).toFixed(2)}`; }

// Claims worth a second opinion: everything flagged, plus legally sensitive ones.
function secondOpinionCandidates() {
  if (!fc || !fc.final) return [];
  return [...fc.claims.values()].filter(c => {
    const r = fc.results.get(c.id);
    if (!r || r.unchecked || r.secondOpinion) return false;
    return SEVERITY[r.verdict] != null || r.legal_sensitivity || c.legal_sensitivity;
  }).sort((a, b) => (SEVERITY[fc.results.get(a.id).verdict] ?? 9) - (SEVERITY[fc.results.get(b.id).verdict] ?? 9));
}

function updateSecondOpinionButton() {
  const n = secondOpinionCandidates().length;
  const btn = $('fc-second-btn');
  btn.classList.toggle('hidden', n === 0);
  btn.disabled = false;
  const k = Math.min(n, costModel?.maxSecondOpinion || 25);
  const est = costModel ? approx(k * costModel.secondOpinionPerClaim) : '';
  btn.textContent = `Get a second opinion on ${k} claim${k === 1 ? '' : 's'}${est ? ` (${est})` : ''}`;
  btn.title = `Re-checks the flagged and legally sensitive claims with our most capable, most expensive model (Fable).${est ? ` Estimated cost: ${est}.` : ''}`;
}

$('fc-second-btn').addEventListener('click', async () => {
  const list = secondOpinionCandidates();
  if (!list.length) return;
  const btn = $('fc-second-btn');
  const st = $('fc-second-status');
  btn.disabled = true;
  st.classList.remove('hidden');
  st.innerHTML = '<span class="spin-inline"></span> Starting second opinion…';
  const payload = list.map(c => {
    const r = fc.results.get(c.id);
    return { id: c.id, claim: c.claim, quote: c.quote, linked_url: c.linked_url, legal_sensitivity: c.legal_sensitivity, prior: { verdict: r.verdict, explanation: r.explanation, correction: r.correction, sources: r.sources } };
  });
  let failed = false, cost = 0, changed = 0, done = 0, capped = false;
  try {
    await stream('/api/fact-check/second-opinion', { article: fc.article, styleGuide: fc.styleGuide, claims: payload }, ev => {
      if (ev.type === 'progress') st.innerHTML = `<span class="spin-inline"></span> ${esc(ev.message)}`;
      if (ev.type === 'final') {
        for (const r of ev.results) { if (!r.unchecked) { fc.results.set(r.id, r); done++; if (r.changed) changed++; } }
        cost = ev.cost || 0; capped = ev.capped;
        renderFactCheck();
      }
      if (ev.type === 'error') { failed = true; st.innerHTML = `<span class="inline-error">Second opinion failed: ${esc(ev.error)}</span>`; }
    });
    if (!failed) {
      st.innerHTML = `Second opinion done on ${done} claim${done === 1 ? '' : 's'}: ${changed ? `${changed} verdict${changed === 1 ? '' : 's'} changed` : 'no verdicts changed'}.${capped ? ' <span class="inline-error">Stopped early at the spending cap.</span>' : ''} <span class="cost-note">Estimated cost: ${money(cost)}</span>`;
    }
  } catch (e) {
    st.innerHTML = `<span class="inline-error">Second opinion failed: ${esc(e.message)}</span>`;
  }
  updateSecondOpinionButton();
});

$('factcheck-section').addEventListener('click', e => {
  const chip = e.target.closest('#fc-legend [data-filter], [data-filter-reset]');
  if (chip && fc) {
    const f = chip.hasAttribute('data-filter-reset') ? '' : chip.dataset.filter;
    fc.filter = fc.filter === f ? '' : f;
    renderFactCheck();
    return;
  }
  const mark = e.target.closest('mark.hl, sup.hl-num');
  if (mark) {
    const id = mark.dataset.ids.split(' ')[0].replace('fc', '');
    const visibleList = fc.filter ? '#fc-filtered-list' : '#fc-attention';
    let li = document.querySelector(`${visibleList} #fc-item-${id}`);
    if (!li && fc.filter) { fc.filter = ''; renderFactCheck(); }
    li = li || document.querySelector(`#fc-attention #fc-item-${id}`) || document.querySelector(`#fc-default #fc-item-${id}`);
    if (li) {
      li.closest('details')?.setAttribute('open', '');
      li.scrollIntoView({ behavior: 'smooth', block: 'center' });
      li.classList.add('flash');
      setTimeout(() => li.classList.remove('flash'), 1200);
    }
    return;
  }
  const btn = e.target.closest('[data-act="fc-rule"]');
  if (!btn) return;
  const id = Number(btn.closest('.issue-item').dataset.id);
  const c = fc.claims.get(id);
  const r = fc.results.get(id);
  openRuleModal({
    scope: 'factCheck',
    text: '',
    context: `Flag the editor disagreed with: "${c.quote}" — ${r.verdict}: ${r.explanation}`,
  });
});

// ---------------- Run ----------------
$('process-btn').addEventListener('click', async () => {
  const article = articleText.value.trim();
  const error = $('error');
  if (!article) { error.textContent = 'Please enter article text'; error.classList.remove('hidden'); return; }
  const tasks = {
    headlines: $('task-headlines').checked,
    social: $('task-social').checked,
    copyEdit: $('task-copyedit').checked,
    factCheck: $('task-factcheck').checked,
  };
  if (!Object.values(tasks).some(Boolean)) { error.textContent = 'Please select at least one task'; error.classList.remove('hidden'); return; }
  error.classList.add('hidden');

  ['headlines-section', 'social-section', 'copyedit-section', 'factcheck-section'].forEach(id => $(id).classList.add('hidden'));
  const btn = $('process-btn');
  btn.disabled = true;
  btn.textContent = 'Working…';
  const jobs = [];
  if (tasks.headlines) {
    $('headlines-section').classList.remove('hidden');
    headlinesPanel.reset();
    jobs.push(headlinesPanel.generate());
  }
  if (tasks.social) {
    $('social-section').classList.remove('hidden');
    for (const panel of Object.values(socialPanels)) { panel.reset(); jobs.push(panel.generate()); }
    jobs.push(igPanel.generate({ fresh: true }));
  }
  if (tasks.copyEdit) jobs.push(runCopyEdit());
  if (tasks.factCheck) jobs.push(runFactCheck());
  await Promise.allSettled(jobs);
  btn.disabled = false;
  btn.textContent = 'Process Article';
});

window.Shared.loadFooter($('footer'));
