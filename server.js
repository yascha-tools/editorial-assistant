const express = require('express');
const cookieSession = require('cookie-session');
const cheerio = require('cheerio');
const path = require('path');
const fs = require('fs');
const { createClient } = require('@libsql/client/http');
require('dotenv').config();

// ==================== TURSO DATABASE SETUP ====================
let db = null;

// Initialize Turso database connection
async function initDatabase() {
  // Create Turso client
  db = createClient({
    url: process.env.TURSO_DATABASE_URL,
    authToken: process.env.TURSO_AUTH_TOKEN
  });

  // Initialize articles analytics tables
  await db.execute(`
    CREATE TABLE IF NOT EXISTS articles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      published_date TEXT NOT NULL,
      source TEXT NOT NULL,

      views INTEGER DEFAULT 0,
      open_rate REAL DEFAULT 0,
      new_paid_subs INTEGER DEFAULT 0,
      canceled_paid_subs INTEGER DEFAULT 0,
      new_free_subs INTEGER DEFAULT 0,
      estimated_revenue REAL DEFAULT 0,

      recipients INTEGER DEFAULT 0,
      engagement_rate REAL DEFAULT 0,
      click_through_rate REAL DEFAULT 0,
      shares INTEGER DEFAULT 0,

      article_type TEXT DEFAULT 'article',
      access_type TEXT DEFAULT 'free',
      author TEXT,
      list_name TEXT DEFAULT 'persuasion',
      likes INTEGER DEFAULT 0,
      comments INTEGER DEFAULT 0,
      original_source TEXT,

      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      UNIQUE(title, published_date, source)
    )
  `);

  // Add new columns if they don't exist (for existing databases)
  const alterStatements = [
    `ALTER TABLE articles ADD COLUMN list_name TEXT DEFAULT 'persuasion'`,
    `ALTER TABLE articles ADD COLUMN likes INTEGER DEFAULT 0`,
    `ALTER TABLE articles ADD COLUMN comments INTEGER DEFAULT 0`,
    `ALTER TABLE articles ADD COLUMN original_source TEXT`,
    `ALTER TABLE articles ADD COLUMN access_type TEXT DEFAULT 'free'`
  ];
  for (const stmt of alterStatements) {
    try { await db.execute(stmt); } catch (e) { /* column exists */ }
  }

  await db.execute(`CREATE INDEX IF NOT EXISTS idx_articles_date ON articles(published_date)`);
  await db.execute(`CREATE INDEX IF NOT EXISTS idx_articles_source ON articles(source)`);
  await db.execute(`CREATE INDEX IF NOT EXISTS idx_articles_type ON articles(article_type)`);
  await db.execute(`CREATE INDEX IF NOT EXISTS idx_articles_list ON articles(list_name)`);
  await db.execute(`CREATE INDEX IF NOT EXISTS idx_articles_access ON articles(access_type)`);

  // Import metadata table
  await db.execute(`
    CREATE TABLE IF NOT EXISTS article_import_metadata (
      source TEXT PRIMARY KEY,
      last_updated TEXT,
      records_count INTEGER DEFAULT 0
    )
  `);

  console.log('Turso database connected and initialized');
}

// Helper: run query and return all rows as array of objects
async function dbAll(sql, params = []) {
  if (!db) return [];
  try {
    const result = await db.execute({ sql, args: params });
    return result.rows;
  } catch (e) {
    console.error('DB query error:', e.message);
    return [];
  }
}

// Helper: run query and return first row
async function dbGet(sql, params = []) {
  const results = await dbAll(sql, params);
  return results.length > 0 ? results[0] : null;
}

// Helper: run query (INSERT/UPDATE/DELETE)
async function dbRun(sql, params = []) {
  if (!db) return { changes: 0 };
  try {
    const result = await db.execute({ sql, args: params });
    return { changes: result.rowsAffected };
  } catch (e) {
    console.error('DB run error:', e.message);
    return { changes: 0 };
  }
}

// Helper to update import metadata
async function updateArticleImportMetadata(source, recordsCount) {
  await dbRun(`
    INSERT INTO article_import_metadata (source, last_updated, records_count)
    VALUES (?, datetime('now'), ?)
    ON CONFLICT(source) DO UPDATE SET
      last_updated = datetime('now'),
      records_count = ?
  `, [source, recordsCount, recordsCount]);
}

// Helper to parse numbers from strings
function parseNumber(str) {
  if (!str) return 0;
  const cleaned = String(str).replace(/[$,\s%]/g, '');
  const num = parseFloat(cleaned);
  return isNaN(num) ? 0 : num;
}

// Helper to parse percentage (33.03% -> 0.3303)
function parsePercent(str) {
  if (!str) return 0;
  const cleaned = String(str).replace(/[%\s]/g, '');
  const num = parseFloat(cleaned);
  return isNaN(num) ? 0 : num / 100;
}

const app = express();
const PORT = process.env.PORT || 3001;

// ==================== AI SETUP ====================
const { callClaude, extractJson, webTools, retrievedSources, normalizeUrl, cachedText, tierInfo, setUsageSink, setBudgetGuard, BudgetError, dateContext } = require('./lib/claude');
const budget = require('./lib/budget');
const estimates = require('./lib/estimates');
const storage = require('./lib/storage');
const rules = require('./lib/rules');
const modelcheck = require('./lib/modelcheck');
const { parseLite, locate, linksIn, guessTitle, stripMarkup } = require('./lib/doc');
const { htmlToLite } = require('./lib/richtext');
const { notificationsConfigured } = require('./lib/notify');
const { tooSimilar, editorNotes, roundsBlock, steeringInstructions, revisionBlock } = require('./lib/options');

// Which model tier and how much thinking each task gets. "standard" is the
// current Opus; "top" is the current Fable (used only for the fact-check
// "second opinion" on flagged claims).
const TASKS = {
  headlines: { tier: 'standard', effort: 'high' },
  social: { tier: 'standard', effort: 'medium' },
  copyEdit: { tier: 'standard', effort: 'high' },
  factExtract: { tier: 'standard', effort: 'medium' },
  factVerify: { tier: 'standard', effort: 'high' },
  factSecondOpinion: { tier: 'top', effort: 'high' },
  factReview: { tier: 'standard', effort: 'medium' },
  repairJson: { tier: 'fast', effort: 'low' },
};

const PLATFORMS = {
  substack: { label: 'Substack Notes', limit: 1500 },
  twitter: { label: 'X', limit: 256 },
  linkedin: { label: 'LinkedIn', limit: 1300 },
  instagram: { label: 'Instagram', limit: 2200 },
};

// Session middleware. The code is public, so a hard-coded fallback secret would
// let anyone forge a login cookie; without SESSION_SECRET we use a random one
// (everyone is simply logged out when the server restarts).
if (!process.env.SESSION_SECRET) console.warn('[security] SESSION_SECRET is not set; using a random secret for this run.');
if (!process.env.APP_PASSWORD) console.warn('[security] APP_PASSWORD is not set; the tool is using the default password from the public code.');
const SESSION_KEY = process.env.SESSION_SECRET || require('crypto').randomBytes(32).toString('hex');
app.use(cookieSession({
  name: 'session',
  keys: [SESSION_KEY],
  maxAge: 30 * 24 * 60 * 60 * 1000 // 30 days
}));

app.use(express.json({ limit: '50mb' }));

// Serve login page without auth
app.get('/login', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

// Serve article analytics login page without auth
app.get('/article-analytics/login', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'article-analytics-login.html'));
});

// Login endpoint
app.post('/api/login', (req, res) => {
  const { password } = req.body;
  const correctPassword = process.env.APP_PASSWORD || 'editorial';

  if (password === correctPassword) {
    req.session.authenticated = true;
    res.json({ success: true });
  } else {
    res.status(401).json({ error: 'Incorrect password' });
  }
});

// Article Analytics login endpoint
app.post('/api/article-analytics/login', (req, res) => {
  const { password } = req.body;
  const correctPassword = process.env.ANALYTICS_PASSWORD || process.env.APP_PASSWORD || 'editorial';

  if (password === correctPassword) {
    req.session.articleAnalyticsAuthenticated = true;
    res.json({ success: true });
  } else {
    res.status(401).json({ error: 'Incorrect password' });
  }
});

// Logout endpoint
app.post('/api/logout', (req, res) => {
  req.session = null;
  res.json({ success: true });
});

// Article Analytics auth middleware
function requireArticleAnalyticsAuth(req, res, next) {
  if (req.session.articleAnalyticsAuthenticated) {
    next();
  } else {
    res.status(401).json({ error: 'Article analytics authentication required' });
  }
}

// Serve article analytics dashboard (requires auth)
app.get('/article-analytics', (req, res) => {
  if (req.session.articleAnalyticsAuthenticated) {
    res.sendFile(path.join(__dirname, 'public', 'article-analytics.html'));
  } else {
    res.redirect('/article-analytics/login');
  }
});

// Auth middleware
app.use((req, res, next) => {
  // Skip auth for article analytics routes (they have their own auth)
  if (req.path.startsWith('/api/article-analytics/')) {
    return next();
  }
  if (req.session.authenticated) {
    next();
  } else {
    if (req.path === '/' || req.path === '/admin' || req.path === '/rules' || req.path.endsWith('.html')) {
      res.redirect('/login');
    } else if (req.path.startsWith('/api/')) {
      res.status(401).json({ error: 'Not authenticated' });
    } else {
      next();
    }
  }
});

app.use(express.static(path.join(__dirname, 'public')));

app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.get('/rules', (req, res) => res.sendFile(path.join(__dirname, 'public', 'rules.html')));

// Load style guides
const styleGuidesDir = path.join(__dirname, 'style-guides');

function loadStyleGuide(name) {
  const filePath = path.join(styleGuidesDir, `${name}.txt`);
  try {
    return fs.readFileSync(filePath, 'utf-8');
  } catch (err) {
    return '';
  }
}

rules.registerScopes({
  headlines: { label: 'Headlines & dek', guide: () => loadStyleGuide('headlines') },
  social: { label: 'Social media copy', guide: () => loadStyleGuide('social-media') },
  copyEdit: { label: 'Copy-edit', guide: () => loadStyleGuide('copy-edit') },
  factCheck: { label: 'Fact-check', guide: () => loadStyleGuide('fact-check') },
});

// API: Get all style guides
app.get('/api/style-guides', (req, res) => {
  res.json({
    headlines: loadStyleGuide('headlines'),
    socialMedia: loadStyleGuide('social-media'),
    copyEdit: loadStyleGuide('copy-edit'),
    factCheck: loadStyleGuide('fact-check')
  });
});

// The style guide used for a request: the session's edited copy if the editor
// changed it in the Style Guides panel, otherwise the file on disk.
function guideFor(name, override) {
  return (override && override.trim()) ? override : loadStyleGuide(name);
}

function errorMessage(e) {
  if (e instanceof BudgetError) return e.message;
  if (e?.status === 429) return 'The AI service is busy (rate limit). Please try again in a minute.';
  if (e?.status === 529 || e?.status === 503) return 'The AI service is temporarily overloaded. Please try again shortly.';
  if (e?.status === 401) return 'The Anthropic API key is missing or invalid.';
  return e?.message || 'Something went wrong.';
}

// ==================== FETCHING ARTICLES ====================

async function fetchSubstack(url) {
  const response = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Persuasion editorial assistant)' } });
  if (!response.ok) throw new Error(`Failed to fetch: ${response.status}`);
  const html = await response.text();
  const $ = cheerio.load(html);

  let bodyHtml = '';
  let title = '';
  let subtitle = '';
  let author = '';
  let image = '';

  $('script').each((i, el) => {
    if (bodyHtml) return;
    const scriptContent = $(el).html() || '';
    if (!scriptContent.includes('window._preloads')) return;
    const m = scriptContent.match(/window\._preloads\s*=\s*JSON\.parse\(("(?:[^"\\]|\\.)*")\)/s);
    if (!m) return;
    try {
      const preloads = JSON.parse(JSON.parse(m[1]));
      const post = preloads.post || (preloads.posts && preloads.posts[0]);
      if (post && post.body_html) {
        bodyHtml = post.body_html;
        title = post.title || '';
        subtitle = post.subtitle || '';
        author = (post.publishedBylines || []).map(b => b && b.name).filter(Boolean).join(' and ');
        image = post.cover_image || '';
      }
    } catch (e) {
      console.log('Substack preload parse failed:', e.message);
    }
  });

  if (!bodyHtml) {
    for (const selector of ['.body.markup', '.available-content', '.post-content', 'article .body', '.entry-content']) {
      const el = $(selector).first();
      if (el.length && el.text().trim().length > 100) { bodyHtml = el.html(); break; }
    }
    title = title || $('h1.post-title').text().trim() || $('h1').first().text().trim();
    subtitle = subtitle || $('h3.subtitle').first().text().trim();
  }
  image = image || $('meta[property="og:image"]').attr('content') || '';
  author = author || $('meta[name="author"]').attr('content') || '';
  if (!bodyHtml) throw new Error('Could not extract article content. Make sure this is a public or shared Substack post.');

  const body = htmlToLite(bodyHtml).text;
  const head = [title ? `# ${title}` : '', subtitle].filter(Boolean).join('\n\n');
  return { text: head ? `${head}\n\n${body}` : body, title, subtitle, author, image };
}

async function fetchGoogleDoc(url) {
  let docId = null;
  for (const pattern of [/\/document\/d\/([a-zA-Z0-9-_]+)/, /\/open\?id=([a-zA-Z0-9-_]+)/, /id=([a-zA-Z0-9-_]+)/]) {
    const match = url.match(pattern);
    if (match) { docId = match[1]; break; }
  }
  if (!docId) throw Object.assign(new Error('Could not parse URL. Supported: Google Docs (shared with "Anyone with the link") or Substack posts.'), { status: 400 });

  const response = await fetch(`https://docs.google.com/document/d/${docId}/export?format=html`);
  if (!response.ok) {
    throw new Error(`Failed to fetch document: ${response.status}. Make sure the document is shared with "Anyone with the link".`);
  }
  const html = await response.text();
  const converted = htmlToLite(html);
  const img = cheerio.load(html)('img').first().attr('src') || '';
  return {
    text: converted.text,
    title: converted.title || guessTitle(converted.text),
    subtitle: converted.subtitle,
    author: '',
    image: /^https?:\/\//.test(img) ? img : '',
  };
}

// API: Fetch Google Doc or Substack, keeping italics and links
app.post('/api/fetch-doc', async (req, res) => {
  const { url } = req.body;
  if (!url || !url.trim()) return res.status(400).json({ error: 'URL is required' });
  try {
    const isSubstack = url.includes('substack.com') || /https?:\/\/[^/]+\.[^/]+\/p\//.test(url) || url.includes('persuasion.community');
    const result = isSubstack && !url.includes('docs.google.com') ? await fetchSubstack(url.trim()) : await fetchGoogleDoc(url.trim());
    res.json({ content: result.text, title: result.title, subtitle: result.subtitle, author: result.author || '', image: result.image || '', formatting: 'rich' });
  } catch (error) {
    console.error('Fetch doc error:', error);
    res.status(error.status || 500).json({ error: error.message });
  }
});

// Images for IG cards must be same-origin so the browser can export the card.
// This fetches a public image (e.g. the article's Substack cover) on the
// server's behalf.
function isPublicHttpUrl(u) {
  let x;
  try { x = new URL(u); } catch (_) { return false; }
  if (!/^https?:$/.test(x.protocol)) return false;
  const h = x.hostname.toLowerCase();
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal') || /^\[/.test(h)) return false;
  if (/^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(h)) return false;
  return true;
}

app.get('/api/image-proxy', async (req, res) => {
  const url = String(req.query.url || '');
  if (!isPublicHttpUrl(url)) return res.status(400).json({ error: 'Not a public image URL' });
  try {
    const r = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(15000), headers: { 'User-Agent': 'Mozilla/5.0 (Persuasion editorial assistant)' } });
    const type = r.headers.get('content-type') || '';
    if (!r.ok || !type.startsWith('image/')) return res.status(400).json({ error: `Could not load that image (${r.status}).` });
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 20 * 1024 * 1024) return res.status(400).json({ error: 'Image is too large (max 20 MB).' });
    res.setHeader('Content-Type', type);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.send(buf);
  } catch (e) {
    res.status(400).json({ error: `Could not load that image: ${e.message}` });
  }
});

// Shared text utilities, also used in the browser (formatted copy, applying fixes).
app.get('/lib/doc.js', (req, res) => res.sendFile(path.join(__dirname, 'lib', 'doc.js')));

// API: Convert pasted HTML (from Google Docs, Word, Substack...) to text with
// *italics* and [links](url) preserved.
app.post('/api/convert-html', (req, res) => {
  try {
    const { text, title } = htmlToLite(String(req.body.html || ''));
    res.json({ text, title });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ==================== HEADLINES & SOCIAL (options with feedback) ====================

const HEADLINE_SCHEMA = {
  type: 'object',
  properties: {
    options: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          style: { type: 'string' },
          headline: { type: 'string' },
          dek: { type: 'string' },
        },
        required: ['style', 'headline', 'dek'],
        additionalProperties: false,
      },
    },
  },
  required: ['options'],
  additionalProperties: false,
};

async function generateHeadlines(body, exclude = []) {
  const { article, currentTitle, currentDek, guidance, history, pinned, feedback, variantOf, styleGuide } = body;
  const describe = o => `${o.headline} — ${o.dek}`;
  const want = 3;
  const system = `You are an expert headline editor for Persuasion, a magazine defending liberal democracy and open debate.\n\n${dateContext()}\n\n<style_guide>\n${guideFor('headlines', styleGuide)}\n</style_guide>${await rules.rulesForPrompt('headlines')}`;

  const ask = variantOf
    ? `Write ${want} new headline + dek pairs that are variations on the option in <more_like_this>. Label each style "Variation".`
    : `Write ${want} headline + dek pairs in three distinct styles:
1. "Straight": clear and direct; states the argument or topic plainly.
2. "Provocative": a bold claim or challenge; assertive but never clickbait.
3. "Creative": playful, clever, or unexpected; can take creative risks (e.g. Persuasion's "All COPs Are Bastards" on climate conferences).`;

  const prompt = `<article>\n${article}\n</article>\n${currentTitle ? `\n<current_title>\n${currentTitle}${currentDek ? `\nCurrent dek: ${currentDek}` : ''}\n</current_title>\nThis is the article's working title. Do NOT suggest it, or a light rewording of it — every option must be genuinely new.\n` : ''}${editorNotes(guidance)}${roundsBlock(history, describe)}${steeringInstructions({ feedback, variantOf, pinned, describe })}${exclude.length ? `\n<already_rejected>\nThese are too close to existing titles; don't produce anything similar:\n${exclude.map(e => `- ${e}`).join('\n')}\n</already_rejected>\n` : ''}
${ask}

Every option must be new: never repeat or lightly reword the current title or any option from previous rounds or the pinned list. Use title case for headlines and sentence case for deks, per the style guide.`;

  const { json } = await callClaude({ task: 'headlines', ...TASKS.headlines, system, prompt, schema: HEADLINE_SCHEMA, maxTokens: 12000 });
  return json.options || [];
}

app.post('/api/headlines', async (req, res) => {
  const body = req.body || {};
  if (!body.article || !body.article.trim()) return res.status(400).json({ error: 'Article text is required' });
  try {
    const previous = [
      ...(body.currentTitle ? [body.currentTitle] : []),
      ...((body.history || []).flatMap(r => (r.options || []).map(o => o.headline))),
      ...((body.pinned || []).map(o => o.headline)),
    ];
    const isNew = o => o && o.headline && !previous.some(p => tooSimilar(o.headline, p));
    let options = (await generateHeadlines(body)).filter(isNew);
    if (options.length < 3) {
      // One retry for any slots lost to repeats of the current title / earlier rounds.
      const rejected = previous.slice(0, 20);
      const extra = (await generateHeadlines(body, rejected)).filter(isNew)
        .filter(o => !options.some(x => tooSimilar(x.headline, o.headline)));
      options = options.concat(extra).slice(0, 3);
    }
    res.json({ options });
  } catch (error) {
    console.error('Headlines error:', error);
    res.status(500).json({ error: errorMessage(error) });
  }
});

const SOCIAL_SCHEMA = {
  type: 'object',
  properties: {
    options: { type: 'array', items: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false } },
  },
  required: ['options'],
  additionalProperties: false,
};

async function generateSocial(body) {
  const { article, platform, currentTitle, guidance, history, pinned, feedback, variantOf, styleGuide } = body;
  const p = PLATFORMS[platform];
  const describe = o => o.text;
  const system = `You are the social media editor for Persuasion, a magazine defending liberal democracy and open debate.\n\n${dateContext()}\n\n<style_guide>\n${guideFor('social-media', styleGuide)}\n</style_guide>${await rules.rulesForPrompt('social')}`;
  const ask = variantOf
    ? `Write 3 new ${p.label} posts that are variations on the post in <more_like_this>.`
    : `Write 3 distinct ${p.label} posts promoting this article, each taking a different angle or structure.`;
  const prompt = `<article>\n${article}\n</article>\n${currentTitle ? `\n<article_title>${currentTitle}</article_title>\n` : ''}${body.author ? `<author>${body.author}</author>\n` : ''}${editorNotes(guidance)}${roundsBlock(history, describe)}${steeringInstructions({ feedback, variantOf, pinned, describe })}
${ask}

Platform: ${p.label}. Follow the ${p.label} section of the style guide. Hard length limit: ${p.limit} characters per post. Never include a URL or link placeholder. Never repeat a previous or pinned post.`;
  const { json } = await callClaude({ task: `social-${platform}`, ...TASKS.social, system, prompt, schema: SOCIAL_SCHEMA, maxTokens: 10000 });
  return json.options || [];
}

app.post('/api/social', async (req, res) => {
  const body = req.body || {};
  if (!body.article || !body.article.trim()) return res.status(400).json({ error: 'Article text is required' });
  if (!PLATFORMS[body.platform]) return res.status(400).json({ error: 'Unknown platform' });
  const limit = PLATFORMS[body.platform].limit;
  try {
    let options = await generateSocial(body);
    const tooLong = options.filter(o => o.text.length > limit);
    if (tooLong.length) {
      const { json } = await callClaude({
        task: `social-${body.platform}-shorten`, tier: 'standard', effort: 'low', schema: SOCIAL_SCHEMA, maxTokens: 6000,
        prompt: `These ${PLATFORMS[body.platform].label} posts are over the ${limit}-character limit. Rewrite each to fit comfortably under ${limit} characters, keeping its angle and voice. Return them in the same order.\n\n${tooLong.map((o, i) => `${i + 1}. (${o.text.length} chars) ${o.text}`).join('\n\n')}`,
      });
      const fixed = json.options || [];
      options = options.map(o => {
        const idx = tooLong.indexOf(o);
        return idx >= 0 && fixed[idx] && fixed[idx].text.length < o.text.length ? fixed[idx] : o;
      });
    }
    res.json({ options: options.map(o => ({ text: o.text, overLimit: o.text.length > limit })), limit });
  } catch (error) {
    console.error('Social error:', error);
    res.status(500).json({ error: errorMessage(error) });
  }
});

// ==================== IG CARDS ====================
// Content for an Instagram carousel: a cover (title + byline + photo), 2-4
// content cards, and a closing card. The client renders the images; the server
// picks the content and checks that quotes are verbatim and numbers appear in
// the article.

const IG_SCHEMA = {
  type: 'object',
  properties: {
    // Asked first, so the model decides whether the piece really has a
    // headline number before it starts filling cards.
    central_number: { type: 'string', description: 'If the argument of the piece rests on one striking number that a reader would remember, state it and why it matters to the argument (one sentence). Otherwise an empty string. Most essays have none.' },
    title: { type: 'string', description: 'Cover title, at most ~70 characters' },
    author: { type: 'string', description: 'Author name, or empty string if unknown' },
    cards: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['quote', 'point', 'stat'] },
          text: { type: 'string' },
          highlight: { type: 'string', description: 'A 2-8 word phrase copied exactly from text, or empty string' },
          stat: { type: 'string', description: 'Only for a stat card (rare): the figure, e.g. "34%" or "8 in 10"; otherwise empty string' },
          attribution: { type: 'string', description: 'For quote cards: who said it (the author, unless the passage quotes someone else); otherwise empty string' },
        },
        required: ['kind', 'text', 'highlight', 'stat', 'attribution'],
        additionalProperties: false,
      },
    },
  },
  required: ['central_number', 'title', 'author', 'cards'],
  additionalProperties: false,
};

const NUMBER_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, twenty: 20, thirty: 30, forty: 40, fifty: 50, hundred: 100 };
function numbersIn(str) {
  const s = String(str).toLowerCase().replace(/,(?=\d{3})/g, '');
  const out = new Set((s.match(/\d+(?:\.\d+)?/g) || []));
  for (const [w, n] of Object.entries(NUMBER_WORDS)) if (new RegExp(`\\b${w}\\b`).test(s)) out.add(String(n));
  return out;
}

function summarizeCardSet(set) {
  return [`Title: ${set.title}`, ...(set.cards || []).map(c => `${c.kind}: ${c.stat ? c.stat + ' — ' : ''}${c.text}`)].join('\n');
}

app.post('/api/ig-cards', async (req, res) => {
  const { article, currentTitle, author, guidance, history, feedback } = req.body || {};
  const count = Math.min(6, Math.max(4, Number(req.body?.count) || 5));
  if (!article || !article.trim()) return res.status(400).json({ error: 'Article text is required' });
  const contentCards = count - 2;
  try {
    const system = `You create Instagram carousel cards for Persuasion, a magazine defending liberal democracy and open debate. The cards should make a scrolling reader stop, get the essay's core idea in a few seconds, and want to read the whole piece.\n\n${dateContext()}${await rules.rulesForPrompt('social')}`;
    const prompt = `<article>
${article}
</article>
${currentTitle ? `\n<title>${currentTitle}</title>\nUse this as the cover title (you may shorten it only if it's over 70 characters).\n` : '\nThere is no title yet: write a short, strong cover title (title case, under 70 characters).\n'}${author ? `<author>${author}</author>\n` : '\nInfer the author from the text if it is stated; otherwise use an empty string.\n'}${editorNotes(guidance)}${revisionBlock(history, feedback)}
Write exactly ${contentCards} content cards for a ${count}-card carousel (the cover and closing card are added automatically). Order them so the argument builds: open with the line most likely to stop a scrolling reader, develop the idea, and end on the strongest line. Choose each card for how well it carries the essay's argument, not to fill a format.

Card kinds:
- "quote": a passage copied EXACTLY from the article — same words, same punctuation, contiguous, no ellipses, no changes. 12-40 words; shorter is better. It must make sense on its own. attribution = the author, unless the passage is itself quoting someone else, in which case attribution = that person (e.g. "Neil Gross").
- "point": the essay's argument in one punchy sentence (max 25 words), in Persuasion's voice. Not presented as a quotation.
- "stat": rare. Use one only if you named a central_number above, and only for that number: a figure the argument genuinely rests on and a reader would remember. Most essays have no such number, and then there is no stat card. A number that is background, incidental, or simply the most quantitative thing in the piece does not qualify; if in doubt, leave it out. stat = the figure as it should appear big (e.g. "34%", "8 in 10", "600+"); text = one plain sentence (max 30 words) explaining it, using only facts stated in the article.

Use at most one point card and at most one stat card (usually none); the rest should be quotes. A quote that happens to contain a number is fine when it's the best line. For each card, highlight = the 2-8 word phrase that should be emphasized, copied exactly from text (or empty string).
Never invent facts. Keep any *italic* markup (e.g. book titles) exactly as in the article.`;

    const { json } = await callClaude({ task: 'ig-cards', tier: 'standard', effort: 'high', system, prompt, schema: IG_SCHEMA, maxTokens: 12000 });
    const doc = parseLite(article);
    const articleNumbers = numbersIn(doc.text);
    const cards = (json.cards || []).slice(0, contentCards).map(c => {
      const kind = ['quote', 'stat', 'point'].includes(c.kind) ? c.kind : 'point';
      const text = String(c.text || '').trim();
      const plainText = stripMarkup(text);
      const hl = String(c.highlight || '').trim();
      const card = {
        kind,
        text,
        highlight: hl && plainText.toLowerCase().includes(stripMarkup(hl).toLowerCase()) ? stripMarkup(hl) : '',
        stat: kind === 'stat' ? String(c.stat || '').trim() : '',
        attribution: kind === 'quote' ? String(c.attribution || '').trim() : '',
      };
      if (kind === 'quote') card.verbatim = !!locate(doc, text) && !(locate(doc, text) || {}).approximate;
      if (kind === 'stat') card.verified = [...numbersIn(card.stat)].every(n => articleNumbers.has(n));
      return card;
    });
    res.json({ result: { title: (currentTitle && currentTitle.length <= 90) ? currentTitle : json.title, author: author || json.author || '', cards } });
  } catch (error) {
    console.error('IG cards error:', error);
    res.status(500).json({ error: errorMessage(error) });
  }
});

// ==================== COPY-EDIT ====================

const COPY_CATEGORIES = ['spelling', 'grammar', 'punctuation', 'house_style', 'usage', 'consistency', 'clarity', 'other'];
const COPYEDIT_SCHEMA = {
  type: 'object',
  properties: {
    issues: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          quote: { type: 'string', description: 'Exact words from the article, copied character for character' },
          context_before: { type: 'string', description: 'Up to 6 words immediately before the quote, to locate it if the phrase repeats' },
          replacement: { type: 'string', description: 'What the quoted words should become' },
          explanation: { type: 'string' },
          severity: { type: 'string', enum: ['error', 'suggestion'] },
          category: { type: 'string', enum: COPY_CATEGORIES },
        },
        required: ['quote', 'context_before', 'replacement', 'explanation', 'severity', 'category'],
        additionalProperties: false,
      },
    },
  },
  required: ['issues'],
  additionalProperties: false,
};

function chunkParagraphs(text, max) {
  const paras = text.split(/\n\s*\n/);
  const chunks = [];
  let cur = '';
  for (const p of paras) {
    if (cur && cur.length + p.length + 2 > max) { chunks.push(cur); cur = p; }
    else cur = cur ? `${cur}\n\n${p}` : p;
  }
  if (cur) chunks.push(cur);
  return chunks;
}

async function copyEditChunk(chunk, { formatting, guidance, styleGuide, part, parts }) {
  const system = `You are a meticulous copy editor for Persuasion magazine.\n\n${dateContext()}\n\n<style_guide>\n${guideFor('copy-edit', styleGuide)}\n</style_guide>${await rules.rulesForPrompt('copyEdit')}`;
  const formattingNote = formatting === 'plain'
    ? 'Formatting was NOT captured for this text (plain paste): you cannot see italics, so never flag missing or incorrect italics.'
    : 'Formatting WAS captured: *asterisks* mark italics, **double asterisks** bold, and [text](url) links. Text shown in *asterisks* is italicized.';
  const prompt = `${formattingNote}${parts > 1 ? `\nThis is part ${part} of ${parts} of the article.` : ''}
${editorNotes(guidance)}
<article>
${chunk}
</article>

List the copy-editing issues in this article, following the style guide. Do NOT rewrite or reproduce the article.

For each issue:
- quote: the exact words that need changing, copied character for character from the article (without the markup asterisks/brackets unless the issue is about them). Keep it short — just enough to pinpoint the problem, usually 1 to 8 words.
- context_before: up to 6 words that come right before the quote in the article (empty string if it starts a paragraph).
- replacement: what those exact words should become. It must differ from the quote.
- explanation: one short sentence saying what's wrong (cite the rule where relevant, e.g. "House style: serial comma").
- severity: "error" for objective mistakes and style-guide violations; "suggestion" for optional clarity improvements.
- category: one of ${COPY_CATEGORIES.join(', ')}.

Only include real problems you are confident about. If something is already correct, leave it out entirely — never list an item just to say it's fine. Return an empty list if the article is clean.`;
  const { json } = await callClaude({ task: 'copy-edit', ...TASKS.copyEdit, system, prompt, schema: COPYEDIT_SCHEMA, maxTokens: 24000 });
  return json.issues || [];
}

function publicDoc(d) { return { text: d.text, marks: d.marks }; }

app.post('/api/copy-edit', async (req, res) => {
  const { article, formatting = 'rich', guidance, styleGuide } = req.body || {};
  if (!article || !article.trim()) return res.status(400).json({ error: 'Article text is required' });
  try {
    const chunks = article.length > 80000 ? chunkParagraphs(article, 40000) : [article];
    const results = await Promise.all(chunks.map((c, i) => copyEditChunk(c, { formatting, guidance, styleGuide, part: i + 1, parts: chunks.length })));
    const doc = parseLite(article);
    const used = [];
    const seen = new Set();
    const issues = [];
    for (const raw of results.flat()) {
      const quote = String(raw.quote || '').trim();
      const replacement = String(raw.replacement ?? '');
      if (!quote) continue;
      // Drop non-issues (replacement identical to the original) — these are the
      // "flags something, then realizes it's fine" cases.
      const squash = s => s.replace(/\s+/g, ' ').trim();
      if (squash(replacement) === squash(quote)) continue;
      if (formatting === 'plain' && /italic/i.test(`${raw.explanation} ${raw.category}`)) continue;
      const loc = locate(doc, quote, raw.context_before, used);
      // "Should be italicized" when the text already is italic: drop.
      const onlyAsterisks = squash(replacement.replace(/\*/g, '')) === squash(quote.replace(/\*/g, ''));
      if (onlyAsterisks && loc && doc.marks.some(m => m.type === 'i' && m.start <= loc.start && m.end >= loc.end)) continue;
      const key = loc ? `${loc.start}:${loc.end}:${replacement}` : `x:${quote}:${replacement}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (loc) used.push(loc);
      issues.push({
        quote, replacement, explanation: raw.explanation,
        severity: raw.severity === 'suggestion' ? 'suggestion' : 'error',
        category: raw.category,
        start: loc ? loc.start : null, end: loc ? loc.end : null,
        approximate: !!loc?.approximate,
      });
    }
    issues.sort((a, b) => (a.start ?? Infinity) - (b.start ?? Infinity));
    issues.forEach((it, i) => { it.id = i + 1; });
    res.json({ doc: publicDoc(doc), issues });
  } catch (error) {
    console.error('Copy-edit error:', error);
    res.status(500).json({ error: errorMessage(error) });
  }
});

// ==================== FACT-CHECK ====================

const CLAIM_CATEGORIES = ['quote', 'statistic', 'person', 'event', 'history', 'law_policy', 'research', 'other'];
const EXTRACT_SCHEMA = {
  type: 'object',
  properties: {
    claims: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          quote: { type: 'string', description: 'Exact words from the article containing the claim' },
          claim: { type: 'string', description: 'The claim restated so it can be checked without the article' },
          category: { type: 'string', enum: CLAIM_CATEGORIES },
          priority: { type: 'string', enum: ['high', 'medium', 'low'] },
          linked_url: { type: 'string', description: 'URL of the author\'s link supporting this claim, or empty string' },
          legal_sensitivity: { type: 'boolean' },
        },
        required: ['quote', 'claim', 'category', 'priority', 'linked_url', 'legal_sensitivity'],
        additionalProperties: false,
      },
    },
  },
  required: ['claims'],
  additionalProperties: false,
};

const VERDICTS = ['correct', 'incorrect', 'imprecise', 'unsupported', 'opinion'];
const REVIEW_SCHEMA = {
  type: 'object',
  properties: {
    reviews: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          keep_flag: { type: 'boolean' },
          verdict: { type: 'string', enum: VERDICTS },
          explanation: { type: 'string' },
          correction: { type: 'string' },
        },
        required: ['id', 'keep_flag', 'verdict', 'explanation', 'correction'],
        additionalProperties: false,
      },
    },
  },
  required: ['reviews'],
  additionalProperties: false,
};
const VERIFY_JSON_SCHEMA = {
  type: 'object',
  properties: {
    results: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          verdict: { type: 'string', enum: VERDICTS },
          explanation: { type: 'string' },
          correction: { type: 'string' },
          sources: { type: 'array', items: { type: 'object', properties: { url: { type: 'string' }, title: { type: 'string' } }, required: ['url', 'title'], additionalProperties: false } },
          legal_sensitivity: { type: 'boolean' },
        },
        required: ['id', 'verdict', 'explanation', 'correction', 'sources', 'legal_sensitivity'],
        additionalProperties: false,
      },
    },
  },
  required: ['results'],
  additionalProperties: false,
};

async function factSystem(styleGuide) {
  return `You are a rigorous, fair-minded fact-checker for Persuasion magazine.\n\n${dateContext()}\n\n<guide>\n${guideFor('fact-check', styleGuide)}\n</guide>${await rules.rulesForPrompt('factCheck')}`;
}

// Fact-check settings. Accuracy comes first: every checkable claim is checked
// and the checker gets a generous research budget. Cost is controlled by
// caching and filtering (lib/claude.js), which make re-reading pages cheap,
// and by the spending caps (lib/budget.js), which only stop runaways.
const MAX_CLAIMS = 150;          // safety ceiling only; real pieces don't get near it
const BATCH_SIZE = 3;
const BATCH_CONCURRENCY = 4;
const MAX_SECOND_OPINION = 25;

async function extractClaims(article, { guidance, styleGuide, meter }) {
  const prompt = `${editorNotes(guidance)}
<article>
${article}
</article>

Identify every checkable factual claim in this article, following the guide. Skip opinions, arguments, predictions, and rhetoric.

For each claim:
- quote: the exact words from the article that contain the claim (copied character for character, without markup; a clause or sentence, at most about 40 words)
- claim: the claim restated as a standalone sentence, adding any context needed to check it (who, what, when)
- category, priority (how much it matters if wrong)
- linked_url: if the author linked a source for this claim in the same sentence, that URL exactly as written in the article; otherwise ""
- legal_sensitivity: true if it alleges wrongdoing or misconduct by an identifiable person or organization, or concerns a private individual`;
  const { json } = await callClaude({ task: 'fact-extract', ...TASKS.factExtract, system: await factSystem(styleGuide), prompt, schema: EXTRACT_SCHEMA, maxTokens: 32000, meter });
  const order = { high: 0, medium: 1, low: 2 };
  const claims = json.claims || [];
  if (claims.length <= MAX_CLAIMS) return claims;
  // Over the safety ceiling: drop the lowest-priority claims, keeping article order.
  const keep = new Set(claims.map((c, i) => ({ c, i })).sort((a, b) => (order[a.c.priority] ?? 1) - (order[b.c.priority] ?? 1) || a.i - b.i).slice(0, MAX_CLAIMS).map(x => x.i));
  return claims.filter((_, i) => keep.has(i));
}

function claimLines(batch, { prior = false } = {}) {
  return batch.map(c => {
    let line = `[${c.id}] ${c.claim}\n    Article wording: "${c.quote}"${c.linked_url ? `\n    Author's linked source: ${c.linked_url}` : ''}`;
    if (prior && c.prior) {
      line += `\n    First checker's verdict: ${c.prior.verdict} — ${c.prior.explanation}${c.prior.correction ? ` (suggested: ${c.prior.correction})` : ''}`;
      if (c.prior.sources?.length) line += `\n    First checker's sources: ${c.prior.sources.map(x => x.url).join(', ')}`;
    }
    return line;
  }).join('\n\n');
}

const VERIFY_OUTPUT = `When you have finished checking, reply with ONLY a JSON object in a \`\`\`json code block, in this shape:
{"results": [{"id": <claim number>, "verdict": "correct|incorrect|imprecise|unsupported|opinion", "explanation": "<1-3 sentences: your conclusion and the evidence>", "correction": "<the accurate version, or empty string>", "sources": [{"url": "<a page you actually read or found in search>", "title": "<page title>"}], "legal_sensitivity": <true|false>}]}

Verdict rules: "incorrect" and "imprecise" require a page you read that states something different — cite it in sources. If you simply couldn't confirm the claim, or the author's linked page doesn't say it, the verdict is "unsupported" (never "imprecise"). Include every claim number exactly once. The explanation must state only your final conclusion — no back-and-forth, and never a flag that you then retract.`;

async function verifyBatch(article, batch, { styleGuide, articleLinks, meter, secondOpinion = false }) {
  const n = batch.length;
  const instructions = secondOpinion
    ? `<claims_to_check>
${claimLines(batch, { prior: true })}
</claims_to_check>

You are giving a second opinion on these claims. Another checker has already looked at them; their verdict and sources are shown. Check each claim yourself — you can start from their sources, but don't assume they were right in either direction. For a claim with an author's linked source, look at that page too. Don't rely on search snippets for exact wording, figures, dates or quotes — read the page. Prefer primary and established sources.

${VERIFY_OUTPUT}`
    : `<claims_to_check>
${claimLines(batch)}
</claims_to_check>

Check each claim above, following the guide. For a claim with an author's linked source, fetch that page first and see whether it supports the claim. Then search as needed. Don't rely on search snippets for exact wording, figures, dates or quotes — read the page that settles it. Prefer primary and established sources. Avoid near-duplicate searches.

${VERIFY_OUTPUT}`;

  const task = secondOpinion ? TASKS.factSecondOpinion : TASKS.factVerify;
  const result = await callClaude({
    task: secondOpinion ? 'fact-second-opinion' : 'fact-verify', ...task,
    system: await factSystem(styleGuide),
    // The article is identical for every batch, so it's cached after the first.
    messages: [{ role: 'user', content: [cachedText(`<article>\n${article}\n</article>`), { type: 'text', text: instructions }] }],
    tools: webTools({ searches: 3 * n + 2, fetches: 2 * n + 2, maxContentTokens: 30000 }),
    maxTokens: 32000, maxContinuations: 6, meter,
  });

  let parsed = extractJson(result.text);
  if (!parsed || !Array.isArray(parsed.results)) {
    const repair = await callClaude({
      task: 'fact-repair-json', ...TASKS.repairJson, schema: VERIFY_JSON_SCHEMA, maxTokens: 8000, meter,
      prompt: `Convert this fact-check write-up into the JSON shape required. Do not change any conclusions.\n\nClaim numbers: ${batch.map(c => c.id).join(', ')}\n\n${result.text}`,
    });
    parsed = repair.json;
  }

  const retrieved = retrievedSources(result.blocks);
  for (const l of articleLinks) retrieved.set(normalizeUrl(l.href), { url: l.href, title: l.text });

  const byId = new Map((parsed.results || []).map(r => [Number(r.id), r]));
  return batch.map(c => {
    const r = byId.get(c.id);
    if (!r) return { id: c.id, verdict: 'unsupported', explanation: 'The checker did not return a result for this claim.', correction: '', sources: [], legal_sensitivity: c.legal_sensitivity, error: true };
    const sources = [];
    for (const s of r.sources || []) {
      const hit = retrieved.get(normalizeUrl(s.url));
      if (hit && !sources.some(x => normalizeUrl(x.url) === normalizeUrl(hit.url))) sources.push({ url: hit.url, title: s.title || hit.title });
    }
    let verdict = VERDICTS.includes(String(r.verdict).toLowerCase()) ? String(r.verdict).toLowerCase() : 'unsupported';
    let explanation = r.explanation || '';
    let correction = r.correction || '';
    // "Incorrect"/"imprecise" need a page the checker actually read. Without
    // one, it's an unconfirmed claim, not a demonstrated error.
    if ((verdict === 'incorrect' || verdict === 'imprecise') && sources.length === 0) {
      verdict = 'unsupported';
      explanation = `No page the checker read confirms this. ${explanation}`.trim();
      if (correction) { explanation += ` (Checker's suspicion: ${correction})`; correction = ''; }
    }
    return {
      id: c.id,
      verdict,
      explanation,
      correction,
      sources,
      legal_sensitivity: !!(r.legal_sensitivity || c.legal_sensitivity),
    };
  });
}

async function reviewFlags(results, claims, { styleGuide, meter }) {
  const flagged = results.filter(r => ['incorrect', 'imprecise', 'unsupported'].includes(r.verdict) && !r.error);
  if (!flagged.length) return results;
  const claimById = new Map(claims.map(c => [c.id, c]));
  const prompt = `You are the senior editor doing a final pass over fact-check flags before they go to the author. Each flag below was produced by a checker with web access.

${flagged.map(r => {
    const c = claimById.get(r.id);
    return `[${r.id}] Claim: ${c.claim}\nArticle wording: "${c.quote}"\nVerdict: ${r.verdict}\nExplanation: ${r.explanation}${r.correction ? `\nCorrection: ${r.correction}` : ''}\nSources: ${r.sources.map(s => s.url).join(', ') || 'none'}`;
  }).join('\n\n')}

For each flag, decide whether it should go to the author, and with which verdict.
Verdict check: "incorrect" or "imprecise" is only right when a cited page states something different from the article. If the explanation shows the problem is missing confirmation — the source doesn't mention it, only partly backs it, or supports a weaker version — change the verdict to "unsupported".
Set keep_flag to false if: the explanation itself indicates the claim is accurate or substantially accurate; the problem is an immaterial quibble; the "claim" is really opinion, interpretation, or hyperbole; or the only basis for doubt is not recognizing a recent event.
For flags you keep, you may adjust the verdict, and rewrite the explanation so it states only the conclusion and the evidence in 1-3 sentences, without hedging or narrating the checking process. For flags you drop, set verdict to "correct" (or "opinion" if it isn't a factual claim) and give a one-sentence explanation.
Return a review for every flag id.`;
  try {
    const { json } = await callClaude({ task: 'fact-review', ...TASKS.factReview, system: await factSystem(styleGuide), prompt, schema: REVIEW_SCHEMA, maxTokens: 12000, meter });
    const reviews = new Map((json.reviews || []).map(r => [Number(r.id), r]));
    return results.map(r => {
      const rev = reviews.get(r.id);
      if (!rev || !flagged.includes(r)) return r;
      let v = rev.keep_flag ? (VERDICTS.includes(String(rev.verdict).toLowerCase()) ? String(rev.verdict).toLowerCase() : r.verdict) : (String(rev.verdict).toLowerCase() === 'opinion' ? 'opinion' : 'correct');
      let explanation = rev.explanation || r.explanation;
      let correction = rev.keep_flag ? (rev.correction || r.correction) : '';
      if ((v === 'incorrect' || v === 'imprecise') && !r.sources.length) {
        v = 'unsupported';
        if (!/^No page the checker read/.test(explanation)) explanation = `No page the checker read confirms this. ${explanation}`;
        if (correction) { explanation += ` (Checker's suspicion: ${correction})`; correction = ''; }
      }
      return {
        ...r,
        verdict: v,
        explanation,
        correction,
        reviewed: true,
      };
    });
  } catch (e) {
    console.error('Fact review pass failed (keeping unreviewed flags):', e.message);
    return results;
  }
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function openStream(res) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  const state = { closed: false };
  const heartbeat = setInterval(() => { if (!state.closed) res.write(': keep-alive\n\n'); }, 15000);
  res.on('close', () => { if (!res.writableEnded) state.closed = true; clearInterval(heartbeat); });
  state.send = (type, data = {}) => { if (!state.closed) res.write(`data: ${JSON.stringify({ type, ...data })}\n\n`); };
  state.end = () => { clearInterval(heartbeat); res.end(); };
  return state;
}

function notChecked(c, why) {
  return { id: c.id, verdict: 'unsupported', explanation: why, correction: '', sources: [], legal_sensitivity: c.legal_sensitivity, error: true, unchecked: true };
}

// Verify claims in small batches. Stops starting new batches if the editor
// closes the page or the run reaches its spending cap.
async function verifyAll(article, claims, { styleGuide, articleLinks, meter, stream, secondOpinion = false }) {
  const batches = [];
  for (let i = 0; i < claims.length; i += BATCH_SIZE) batches.push(claims.slice(i, i + BATCH_SIZE));
  let done = 0;
  let stopReason = null;
  const results = await mapLimit(batches, BATCH_CONCURRENCY, async (batch) => {
    if (stream.closed && !stopReason) stopReason = 'The fact-check was stopped because the page was closed.';
    if (!stopReason && meter.cost >= meter.limit) stopReason = `Not checked: this run reached its $${meter.limit} spending cap. An admin can raise the cap on /admin.`;
    if (stopReason) return batch.map(c => notChecked(c, stopReason));
    let out;
    try {
      out = await verifyBatch(article, batch, { styleGuide, articleLinks, meter, secondOpinion });
    } catch (e) {
      console.error('Verify batch failed:', e);
      if (e instanceof BudgetError) stopReason = `Not checked: ${e.message}`;
      out = batch.map(c => notChecked(c, e instanceof BudgetError ? stopReason : `Could not be checked: ${errorMessage(e)}`));
    }
    done += batch.length;
    stream.send('verdicts', { results: out, cost: meter.cost });
    stream.send('progress', { message: `Checked ${done} of ${claims.length} claims...` });
    return out;
  });
  return { results: results.flat(), stopReason };
}

// Rough per-task cost estimates for the UI (learned from past runs).
app.get('/api/cost-estimates', async (req, res) => {
  try { res.json({ ...(await estimates.current()), maxSecondOpinion: MAX_SECOND_OPINION }); }
  catch (e) { res.status(500).json({ error: errorMessage(e) }); }
});

app.post('/api/fact-check', async (req, res) => {
  const { article, guidance, styleGuide } = req.body || {};
  if (!article || !article.trim()) return res.status(400).json({ error: 'Article text is required' });

  const stream = openStream(res);
  const limits = await budget.getLimits().catch(() => ({ factCheckRunUSD: 25 }));
  const meter = { cost: 0, limit: limits.factCheckRunUSD };

  try {
    const doc = parseLite(article);
    const articleLinks = linksIn(doc);
    stream.send('progress', { message: 'Identifying claims to check...' });
    const rawClaims = await extractClaims(article, { guidance, styleGuide, meter });
    const used = [];
    const claims = rawClaims.map((c, i) => {
      const loc = locate(doc, c.quote, '', used);
      if (loc) used.push(loc);
      return { ...c, id: i + 1, start: loc ? loc.start : null, end: loc ? loc.end : null };
    });
    stream.send('claims', { doc: publicDoc(doc), claims });
    if (!claims.length) { stream.send('final', { results: [], cost: meter.cost }); stream.send('done'); return; }

    stream.send('progress', { message: `Checking ${claims.length} claims against the web...` });
    const { results, stopReason } = await verifyAll(article, claims, { styleGuide, articleLinks, meter, stream });

    let reviewed = results;
    if (!stream.closed) {
      stream.send('progress', { message: 'Final review of flagged claims...' });
      // The review is cheap (no web access), so it runs even if the cap was hit.
      const reviewMeter = { cost: meter.cost };
      reviewed = await reviewFlags(results, claims, { styleGuide, meter: reviewMeter });
      meter.cost = reviewMeter.cost;
    }
    stream.send('final', { results: reviewed, cost: meter.cost, capped: !!stopReason && !stream.closed, limit: meter.limit });
    if (!stopReason && !stream.closed) {
      await estimates.recordRun({ kind: 'factCheck', claims: claims.length, words: stripMarkup(article).split(/\s+/).filter(Boolean).length, cost: meter.cost });
    }
    stream.send('done');
  } catch (error) {
    console.error('Fact-check error:', error);
    stream.send('error', { error: errorMessage(error) });
    stream.send('done');
  } finally {
    console.log(`[fact-check] finished; estimated cost $${meter.cost.toFixed(2)}`);
    stream.end();
  }
});

// Second opinion: re-check only the claims that were flagged (or are legally
// sensitive) with the most capable model, instead of re-running everything.
app.post('/api/fact-check/second-opinion', async (req, res) => {
  const { article, styleGuide, claims: input } = req.body || {};
  if (!article || !article.trim()) return res.status(400).json({ error: 'Article text is required' });
  if (!Array.isArray(input) || !input.length) return res.status(400).json({ error: 'No claims to re-check.' });

  const stream = openStream(res);
  const limits = await budget.getLimits().catch(() => ({ secondOpinionRunUSD: 20 }));
  const meter = { cost: 0, limit: limits.secondOpinionRunUSD };
  try {
    const articleLinks = linksIn(parseLite(article));
    const claims = input.slice(0, MAX_SECOND_OPINION).map(c => ({
      id: Number(c.id), claim: String(c.claim || ''), quote: String(c.quote || ''), linked_url: String(c.linked_url || ''),
      legal_sensitivity: !!c.legal_sensitivity,
      prior: c.prior ? { verdict: String(c.prior.verdict || ''), explanation: String(c.prior.explanation || ''), correction: String(c.prior.correction || ''), sources: Array.isArray(c.prior.sources) ? c.prior.sources.slice(0, 5) : [] } : null,
    })).filter(c => c.id && c.claim);
    stream.send('progress', { message: `Getting a second opinion on ${claims.length} claim${claims.length === 1 ? '' : 's'}...` });
    const { results, stopReason } = await verifyAll(article, claims, { styleGuide, articleLinks, meter, stream, secondOpinion: true });
    let reviewed = results;
    if (!stream.closed) {
      stream.send('progress', { message: 'Final review...' });
      const reviewMeter = { cost: meter.cost };
      reviewed = await reviewFlags(results, claims, { styleGuide, meter: reviewMeter });
      meter.cost = reviewMeter.cost;
    }
    const priorById = new Map(claims.map(c => [c.id, c.prior]));
    const out = reviewed.map(r => ({ ...r, secondOpinion: true, changed: !r.unchecked && priorById.get(r.id)?.verdict !== r.verdict, priorVerdict: priorById.get(r.id)?.verdict || null }));
    stream.send('final', { results: out, cost: meter.cost, capped: !!stopReason && !stream.closed, skipped: Math.max(0, input.length - MAX_SECOND_OPINION) });
    if (!stopReason && !stream.closed) await estimates.recordRun({ kind: 'secondOpinion', claims: claims.length, cost: meter.cost });
    stream.send('done');
  } catch (error) {
    console.error('Second opinion error:', error);
    stream.send('error', { error: errorMessage(error) });
    stream.send('done');
  } finally {
    console.log(`[fact-check] second opinion finished; estimated cost $${meter.cost.toFixed(2)}`);
    stream.end();
  }
});

// ==================== HOUSE RULES ====================

app.get('/api/rules', async (req, res) => {
  try {
    const all = await rules.listRules();
    res.json({ scopes: rules.scopeList(), rules: all.map(r => ({ id: r.id, scope: r.scope, rule: r.rule, status: r.status, submitted_by: r.submitted_by, created_at: r.created_at, review_note: r.status === 'pending' ? r.review_note : undefined })) });
  } catch (e) {
    res.status(500).json({ error: errorMessage(e) });
  }
});

app.post('/api/rules', async (req, res) => {
  try {
    const { scope, text, submittedBy, context } = req.body || {};
    if (!submittedBy || !submittedBy.trim()) return res.status(400).json({ error: 'Please add your name.' });
    res.json(await rules.submitRule({ scope, text, submittedBy: submittedBy.trim(), context }));
  } catch (e) {
    console.error('Rule submit error:', e);
    res.status(400).json({ error: errorMessage(e) });
  }
});

app.get('/api/meta', async (req, res) => {
  const tiers = tierInfo();
  res.json({
    models: Object.fromEntries(Object.entries(tiers).map(([k, v]) => [k, v.model])),
    pendingRules: await rules.pendingCount().catch(() => 0),
    platforms: PLATFORMS,
  });
});

// ==================== ADMIN ====================

function requireAdmin(req, res, next) {
  if (req.session.isAdmin) return next();
  res.status(401).json({ error: 'Admin login required' });
}

app.post('/api/admin/login', (req, res) => {
  if (!process.env.ADMIN_PASSWORD) return res.status(400).json({ error: 'Admin access is not set up. Add an ADMIN_PASSWORD environment variable on Render.' });
  if (req.body?.password === process.env.ADMIN_PASSWORD) {
    req.session.isAdmin = true;
    return res.json({ success: true });
  }
  res.status(401).json({ error: 'Incorrect admin password' });
});

app.post('/api/admin/logout', (req, res) => { req.session.isAdmin = false; res.json({ success: true }); });

app.get('/api/admin/state', requireAdmin, async (req, res) => {
  try {
    res.json({
      rules: await rules.listRules({ includeRejected: true }),
      scopes: rules.scopeList(),
      models: await modelcheck.status(),
      usage: await storage.usageSummary(30),
      budget: await budget.status(),
      notificationsConfigured: notificationsConfigured(),
      security: { appPasswordSet: !!process.env.APP_PASSWORD, sessionSecretSet: !!process.env.SESSION_SECRET },
    });
  } catch (e) {
    res.status(500).json({ error: errorMessage(e) });
  }
});

app.post('/api/admin/rules/:id/decide', requireAdmin, async (req, res) => {
  try {
    await rules.decideRule(Number(req.params.id), { approve: !!req.body.approve, editedRule: req.body.rule, by: 'admin' });
    res.json({ success: true });
  } catch (e) { res.status(400).json({ error: errorMessage(e) }); }
});

app.put('/api/admin/rules/:id', requireAdmin, async (req, res) => {
  try {
    if (!req.body.rule || !req.body.rule.trim()) return res.status(400).json({ error: 'Rule text is empty' });
    await rules.updateRule(Number(req.params.id), req.body.rule.trim());
    res.json({ success: true });
  } catch (e) { res.status(400).json({ error: errorMessage(e) }); }
});

app.delete('/api/admin/rules/:id', requireAdmin, async (req, res) => {
  try { await rules.deleteRule(Number(req.params.id)); res.json({ success: true }); }
  catch (e) { res.status(400).json({ error: errorMessage(e) }); }
});

app.post('/api/admin/budget', requireAdmin, async (req, res) => {
  try {
    await budget.setLimits(req.body || {});
    res.json(await budget.status());
  } catch (e) {
    res.status(400).json({ error: errorMessage(e) });
  }
});

app.post('/api/admin/models/check', requireAdmin, async (req, res) => {
  try { await modelcheck.checkForUpgrades(); res.json(await modelcheck.status()); }
  catch (e) { res.status(500).json({ error: errorMessage(e) }); }
});

app.post('/api/admin/models/approve', requireAdmin, async (req, res) => {
  try { await modelcheck.approveUpgrade(req.body.tier, req.body.model); res.json(await modelcheck.status()); }
  catch (e) { res.status(400).json({ error: errorMessage(e) }); }
});

app.post('/api/admin/models/revert', requireAdmin, async (req, res) => {
  try { await modelcheck.revertTier(req.body.tier); res.json(await modelcheck.status()); }
  catch (e) { res.status(400).json({ error: errorMessage(e) }); }
});

app.post('/api/admin/models/snooze', requireAdmin, async (req, res) => {
  try { await modelcheck.snooze(); res.json(await modelcheck.status()); }
  catch (e) { res.status(400).json({ error: errorMessage(e) }); }
});

// ==================== ARTICLE ANALYTICS API ENDPOINTS ====================

// Get articles (paginated to avoid Turso timeout with large datasets)
app.get('/api/article-analytics/articles', requireArticleAnalyticsAuth, async (req, res) => {
  try {
    const source = req.query.source || 'all';
    const listName = req.query.list_name || 'all';
    const articleType = req.query.article_type || 'all';
    const accessType = req.query.access_type || 'all';
    const page = parseInt(req.query.page) || 1;
    const limit = Math.min(parseInt(req.query.limit) || 50, 50);
    const offset = (page - 1) * limit;

    const conditions = [];
    const params = [];

    if (source !== 'all') {
      conditions.push(`source = ?`);
      params.push(source);
    }

    if (listName !== 'all') {
      conditions.push(`list_name = ?`);
      params.push(listName);
    }

    if (articleType !== 'all') {
      conditions.push(`article_type = ?`);
      params.push(articleType);
    }

    if (accessType !== 'all') {
      conditions.push(`access_type = ?`);
      params.push(accessType);
    }

    const whereClause = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';

    // Get total count
    const countResult = await dbGet(`SELECT COUNT(*) as total FROM articles${whereClause}`, params);
    const total = countResult ? countResult.total : 0;

    // Get paginated articles (select specific columns to avoid Turso timeout with SELECT *)
    const articles = await dbAll(
      `SELECT id, title, published_date, source, views, open_rate, new_paid_subs, canceled_paid_subs, new_free_subs, estimated_revenue, recipients, engagement_rate, click_through_rate, shares, article_type, access_type, author, list_name, likes, comments, original_source FROM articles${whereClause} ORDER BY published_date DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );

    res.json({ articles, total, page, limit, totalPages: Math.ceil(total / limit) });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get analytics summary
app.get('/api/article-analytics/summary', requireArticleAnalyticsAuth, async (req, res) => {
  try {
    const days = parseInt(req.query.days) || 90;
    const source = req.query.source || 'all';
    const listName = req.query.list_name || 'all';
    const articleType = req.query.article_type || 'all';
    const accessType = req.query.access_type || 'all';

    // Quote values as SQL string literals (doubling single quotes) so query
    // parameters can't inject SQL.
    const lit = v => `'${String(v).replace(/'/g, "''")}'`;
    let dateFilter = days > 0 ? `published_date >= date('now', '-${days} days')` : '1=1';
    let sourceFilter = source !== 'all' ? `source = ${lit(source)}` : '1=1';
    let listFilter = listName !== 'all' ? `list_name = ${lit(listName)}` : '1=1';
    let typeFilter = articleType !== 'all' ? `article_type = ${lit(articleType)}` : '1=1';
    let accessFilter = accessType !== 'all' ? `access_type = ${lit(accessType)}` : '1=1';
    let whereClause = `WHERE ${dateFilter} AND ${sourceFilter} AND ${listFilter} AND ${typeFilter} AND ${accessFilter}`;

    // Total stats
    const totalStats = await dbGet(`
      SELECT
        COUNT(*) as total_articles,
        COALESCE(SUM(views), 0) as total_views,
        COALESCE(AVG(views), 0) as avg_views,
        COALESCE(AVG(open_rate), 0) as avg_open_rate,
        COALESCE(SUM(new_paid_subs), 0) as total_new_paid_subs,
        COALESCE(SUM(new_free_subs), 0) as total_new_free_subs,
        COALESCE(SUM(estimated_revenue), 0) as total_revenue,
        COALESCE(SUM(likes), 0) as total_likes
      FROM articles ${whereClause}
    `);

    // Weekly data
    const weeklyData = await dbAll(`
      SELECT
        strftime('%Y-%W', published_date) as week,
        COUNT(*) as article_count,
        SUM(views) as total_views,
        AVG(views) as avg_views,
        AVG(open_rate) as avg_open_rate,
        SUM(new_paid_subs + new_free_subs) as new_subs
      FROM articles ${whereClause}
      GROUP BY week
      ORDER BY week DESC
      LIMIT 52
    `);

    // Monthly data
    const monthlyData = await dbAll(`
      SELECT
        strftime('%Y-%m', published_date) as month,
        COUNT(*) as article_count,
        SUM(views) as total_views,
        AVG(views) as avg_views,
        AVG(open_rate) as avg_open_rate
      FROM articles ${whereClause}
      GROUP BY month
      ORDER BY month DESC
      LIMIT 12
    `);

    // Top 10 articles by views
    const topArticles = await dbAll(`
      SELECT * FROM articles ${whereClause}
      ORDER BY views DESC
      LIMIT 10
    `);

    // Bottom 10 articles by views (excluding 0)
    const bottomArticles = await dbAll(`
      SELECT * FROM articles ${whereClause} AND views > 0
      ORDER BY views ASC
      LIMIT 10
    `);

    // Latest 20 articles
    const latestArticles = await dbAll(`
      SELECT * FROM articles ${whereClause}
      ORDER BY published_date DESC
      LIMIT 20
    `);

    // By article type
    const byType = await dbAll(`
      SELECT
        article_type,
        COUNT(*) as count,
        AVG(views) as avg_views,
        SUM(views) as total_views,
        AVG(open_rate) as avg_open_rate
      FROM articles ${whereClause}
      GROUP BY article_type
      ORDER BY total_views DESC
    `);

    // By source
    const bySource = await dbAll(`
      SELECT
        source,
        COUNT(*) as count,
        AVG(views) as avg_views,
        SUM(views) as total_views,
        AVG(open_rate) as avg_open_rate,
        SUM(new_paid_subs) as total_paid_subs,
        SUM(new_free_subs) as total_free_subs
      FROM articles
      WHERE ${dateFilter} AND ${listFilter} AND ${typeFilter} AND ${accessFilter}
      GROUP BY source
      ORDER BY total_views DESC
    `);

    // By list
    const byList = await dbAll(`
      SELECT
        list_name,
        COUNT(*) as count,
        AVG(views) as avg_views,
        SUM(views) as total_views,
        AVG(open_rate) as avg_open_rate,
        SUM(new_paid_subs) as total_paid_subs,
        SUM(likes) as total_likes
      FROM articles
      WHERE ${dateFilter} AND ${sourceFilter} AND ${typeFilter} AND ${accessFilter}
      GROUP BY list_name
      ORDER BY total_views DESC
    `);

    res.json({
      totalStats,
      weeklyData,
      monthlyData,
      topArticles,
      bottomArticles,
      latestArticles,
      byType,
      bySource,
      byList
    });
  } catch (error) {
    console.error('Summary error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Get import metadata
app.get('/api/article-analytics/import-metadata', requireArticleAnalyticsAuth, async (req, res) => {
  try {
    const metadata = await dbAll(`SELECT source, last_updated, records_count FROM article_import_metadata`);
    res.json(metadata);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Import CSV data
app.post('/api/article-analytics/import/csv', requireArticleAnalyticsAuth, async (req, res) => {
  const { csvData, source } = req.body;

  if (!csvData || !csvData.trim()) {
    return res.status(400).json({ error: 'CSV data is required' });
  }

  if (!source || !['ym', 'persuasion'].includes(source)) {
    return res.status(400).json({ error: 'Source must be "ym" or "persuasion"' });
  }

  try {
    const lines = csvData.trim().split('\n');
    const header = lines[0].toLowerCase();
    const cols = header.split(',').map(c => c.trim().replace(/"/g, ''));

    // Detect columns
    const titleIdx = cols.findIndex(c => c.includes('title') || c.includes('post') || c.includes('name'));
    const dateIdx = cols.findIndex(c => c.includes('date') || c.includes('published'));
    const viewsIdx = cols.findIndex(c => c.includes('view') || c.includes('total view'));
    const openRateIdx = cols.findIndex(c => c.includes('open rate') || c.includes('open_rate'));
    const paidSubsIdx = cols.findIndex(c => c.includes('paid sub') || c.includes('new paid'));
    const freeSubsIdx = cols.findIndex(c => c.includes('free sub') || c.includes('new free'));
    const revenueIdx = cols.findIndex(c => c.includes('revenue') || c.includes('estimated'));
    const recipientsIdx = cols.findIndex(c => c.includes('recipient') || c.includes('sent'));
    const engagementIdx = cols.findIndex(c => c.includes('engagement'));
    const sharesIdx = cols.findIndex(c => c.includes('share'));

    console.log('Article import - columns detected:', { cols, titleIdx, dateIdx, viewsIdx, openRateIdx, source });

    if (titleIdx === -1) {
      return res.status(400).json({ error: 'Could not find title column' });
    }

    let imported = 0;
    let skipped = 0;

    for (let i = 1; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;

      // Parse CSV line (handle quoted fields)
      const values = [];
      let current = '';
      let inQuotes = false;
      for (const char of line) {
        if (char === '"') {
          inQuotes = !inQuotes;
        } else if (char === ',' && !inQuotes) {
          values.push(current.trim());
          current = '';
        } else {
          current += char;
        }
      }
      values.push(current.trim());

      const title = values[titleIdx]?.replace(/"/g, '');
      if (!title) {
        skipped++;
        continue;
      }

      const dateStr = dateIdx >= 0 ? values[dateIdx]?.replace(/"/g, '') : null;
      const views = viewsIdx >= 0 ? parseNumber(values[viewsIdx]) : 0;
      const openRate = openRateIdx >= 0 ? parsePercent(values[openRateIdx]) : 0;
      const paidSubs = paidSubsIdx >= 0 ? parseNumber(values[paidSubsIdx]) : 0;
      const freeSubs = freeSubsIdx >= 0 ? parseNumber(values[freeSubsIdx]) : 0;
      const revenue = revenueIdx >= 0 ? parseNumber(values[revenueIdx]) : 0;
      const recipients = recipientsIdx >= 0 ? parseNumber(values[recipientsIdx]) : 0;
      const engagement = engagementIdx >= 0 ? parsePercent(values[engagementIdx]) : 0;
      const shares = sharesIdx >= 0 ? parseNumber(values[sharesIdx]) : 0;

      // Parse date
      let publishedDate = dateStr;
      if (dateStr) {
        const parsed = new Date(dateStr);
        if (!isNaN(parsed.getTime())) {
          publishedDate = parsed.toISOString().split('T')[0];
        }
      }

      if (i <= 3) {
        console.log(`Row ${i}: title="${title}", views=${views}, openRate=${openRate}, date=${publishedDate}`);
      }

      try {
        await dbRun(`
          INSERT INTO articles (title, published_date, source, views, open_rate, new_paid_subs, new_free_subs, estimated_revenue, recipients, engagement_rate, shares)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(title, published_date, source) DO UPDATE SET
            views = ?, open_rate = ?, new_paid_subs = ?, new_free_subs = ?, estimated_revenue = ?,
            recipients = ?, engagement_rate = ?, shares = ?, updated_at = datetime('now')
        `, [title, publishedDate || new Date().toISOString().split('T')[0], source, views, openRate, paidSubs, freeSubs, revenue, recipients, engagement, shares,
            views, openRate, paidSubs, freeSubs, revenue, recipients, engagement, shares]);
        imported++;
      } catch (e) {
        console.error(`Error importing row ${i}:`, e.message);
        skipped++;
      }
    }

    await updateArticleImportMetadata(source, imported);
    res.json({ success: true, imported, skipped });
  } catch (error) {
    console.error('Import error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Add/Update article manually
app.post('/api/article-analytics/articles', requireArticleAnalyticsAuth, async (req, res) => {
  const { title, published_date, source, views, open_rate, new_paid_subs, new_free_subs, estimated_revenue, article_type, author } = req.body;

  if (!title || !published_date || !source) {
    return res.status(400).json({ error: 'Title, published_date, and source are required' });
  }

  try {
    await dbRun(`
      INSERT INTO articles (title, published_date, source, views, open_rate, new_paid_subs, new_free_subs, estimated_revenue, article_type, author)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(title, published_date, source) DO UPDATE SET
        views = ?, open_rate = ?, new_paid_subs = ?, new_free_subs = ?, estimated_revenue = ?,
        article_type = ?, author = ?, updated_at = datetime('now')
    `, [title, published_date, source, views || 0, open_rate || 0, new_paid_subs || 0, new_free_subs || 0, estimated_revenue || 0, article_type || 'essay', author || null,
        views || 0, open_rate || 0, new_paid_subs || 0, new_free_subs || 0, estimated_revenue || 0, article_type || 'essay', author || null]);
    res.json({ success: true });
  } catch (error) {
    console.error('Add article error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Update article
app.put('/api/article-analytics/articles/:id', requireArticleAnalyticsAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const { published_date, source, views, open_rate, new_paid_subs, canceled_paid_subs, new_free_subs, estimated_revenue, recipients, engagement_rate, click_through_rate, shares, article_type, access_type, author, list_name, likes, comments } = req.body;

    const updates = [];
    const params = [];

    if (published_date !== undefined) { updates.push('published_date = ?'); params.push(published_date); }
    if (source !== undefined) { updates.push('source = ?'); params.push(source); }
    if (views !== undefined) { updates.push('views = ?'); params.push(views); }
    if (open_rate !== undefined) { updates.push('open_rate = ?'); params.push(open_rate); }
    if (new_paid_subs !== undefined) { updates.push('new_paid_subs = ?'); params.push(new_paid_subs); }
    if (canceled_paid_subs !== undefined) { updates.push('canceled_paid_subs = ?'); params.push(canceled_paid_subs); }
    if (new_free_subs !== undefined) { updates.push('new_free_subs = ?'); params.push(new_free_subs); }
    if (estimated_revenue !== undefined) { updates.push('estimated_revenue = ?'); params.push(estimated_revenue); }
    if (recipients !== undefined) { updates.push('recipients = ?'); params.push(recipients); }
    if (engagement_rate !== undefined) { updates.push('engagement_rate = ?'); params.push(engagement_rate); }
    if (click_through_rate !== undefined) { updates.push('click_through_rate = ?'); params.push(click_through_rate); }
    if (shares !== undefined) { updates.push('shares = ?'); params.push(shares); }
    if (article_type !== undefined) { updates.push('article_type = ?'); params.push(article_type); }
    if (access_type !== undefined) { updates.push('access_type = ?'); params.push(access_type); }
    if (author !== undefined) { updates.push('author = ?'); params.push(author); }
    if (list_name !== undefined) { updates.push('list_name = ?'); params.push(list_name); }
    if (likes !== undefined) { updates.push('likes = ?'); params.push(likes); }
    if (comments !== undefined) { updates.push('comments = ?'); params.push(comments); }

    if (updates.length === 0) {
      return res.status(400).json({ error: 'No fields to update' });
    }

    updates.push('updated_at = datetime(\'now\')');
    params.push(id);

    await dbRun(`UPDATE articles SET ${updates.join(', ')} WHERE id = ?`, params);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Delete article
app.delete('/api/article-analytics/articles/:id', requireArticleAnalyticsAuth, async (req, res) => {
  try {
    await dbRun('DELETE FROM articles WHERE id = ?', [req.params.id]);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Sync from Substack - now disabled since scraper runs locally with Turso
app.post('/api/article-analytics/sync', requireArticleAnalyticsAuth, (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');

  const sendEvent = (data) => {
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  };

  sendEvent({ status: 'info', message: 'Server-side sync is disabled.' });
  sendEvent({ status: 'info', message: 'Data is now stored in Turso cloud database.' });
  sendEvent({ status: 'info', message: '' });
  sendEvent({ status: 'info', message: 'To update data, run the scraper locally:' });
  sendEvent({ status: 'info', message: '  cd /Users/yaschamounk/editorial-assistant' });
  sendEvent({ status: 'info', message: '  node scrape-articles.js --pages 5' });
  sendEvent({ status: 'complete', message: '' });
  res.end();
});


// ==================== STARTUP ====================
function tursoStore() {
  return {
    all: async (sql, args = []) => (await db.execute({ sql, args })).rows,
    get: async (sql, args = []) => (await db.execute({ sql, args })).rows[0] || null,
    run: async (sql, args = []) => db.execute({ sql, args }),
  };
}

initDatabase().then(async () => {
  await storage.initStorage(tursoStore());
  setUsageSink(async (rec) => { await storage.recordUsage(rec); await budget.checkAlerts(); });
  setBudgetGuard(budget.guard);
  await modelcheck.loadOverrides();
  modelcheck.startModelChecks();
  app.listen(PORT, () => {
    console.log(`Editorial Assistant running at http://localhost:${PORT}`);
    console.log(`Article Analytics available at http://localhost:${PORT}/article-analytics`);
    console.log('Models:', Object.entries(tierInfo()).map(([t, v]) => `${t}=${v.model}`).join(', '));
  });
}).catch(err => {
  console.error('Failed to initialize database:', err);
  process.exit(1);
});
