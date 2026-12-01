'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { Store, atomic, parseFrontmatter } = require('../v2/store.cjs');
const { createVectorSource } = require('../v2/vector-source.cjs');

const DEFAULTS = {
  archiveRoot: process.env.CUEDESK_ARCHIVE_ROOT || path.resolve(process.cwd(), 'data', 'archive'),
  curationRoot: process.env.CUEDESK_CURATION_ROOT || path.resolve(process.cwd(), 'data', 'curation'),
  libraryConfig: path.resolve(__dirname, '..', '..', 'releases', 'CueDesk', 'data', 'interview-library.json'),
};

function defaultPaths(opts = {}) {
  const archiveRoot = path.resolve(opts.archive || opts.archiveRoot || DEFAULTS.archiveRoot);
  const curationRoot = path.resolve(opts.curationRoot || DEFAULTS.curationRoot);
  return {
    archiveRoot,
    curationRoot,
    entriesFile: path.resolve(opts.entries || path.join(curationRoot, '条目数据.json')),
    indexJson: path.resolve(opts.index || path.join(curationRoot, '文章总索引.json')),
    indexMd: path.resolve(opts.indexMd || path.join(curationRoot, '文章总索引.md')),
    previewDir: path.resolve(opts.preview || opts.out || path.join(curationRoot, '接入预览')),
    libraryConfig: path.resolve(opts.libraryConfig || DEFAULTS.libraryConfig),
  };
}

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    if (err.code === 'ENOENT' && fallback !== null) return fallback;
    throw err;
  }
}

function writeTextAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, file);
}

function canonicalJson(val) {
  if (Array.isArray(val)) return '[' + val.map(canonicalJson).join(',') + ']';
  if (val && typeof val === 'object') {
    return '{' + Object.keys(val).sort().map(k => JSON.stringify(k) + ':' + canonicalJson(val[k])).join(',') + '}';
  }
  return JSON.stringify(val);
}

function normalizeUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    u.hash = '';
    const dropParams = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'chksm', 'scene', 'poc_token', 'mpshare', 'srcid', 'sharer_sharetime', 'sharer_shareid', 'from'];
    for (const p of dropParams) u.searchParams.delete(p);
    if (u.hostname === 'mp.weixin.qq.com' && u.pathname === '/s') {
      const keep = ['__biz', 'mid', 'idx', 'sn'];
      const kept = new URLSearchParams();
      for (const k of keep) {
        const v = u.searchParams.get(k);
        if (v) kept.set(k, v);
      }
      if ([...kept.keys()].length) u.search = kept.toString();
    }
    return u.toString().replace(/\/$/, '');
  } catch {
    return s;
  }
}

function extractSections(raw) {
  const clean = String(raw || '').replace(/^\uFEFF/, '');
  const lines = clean.split(/\r?\n/);
  let i = 0;
  if (lines[0] === '---') {
    i = 1;
    while (i < lines.length && lines[i] !== '---') i++;
    if (i < lines.length) i++;
  }
  const h2s = [];
  let fence = null;
  for (; i < lines.length; i++) {
    const line = lines[i];
    const fm = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fm) {
      if (!fence) fence = { ch: fm[1][0], len: fm[1].length };
      else if (fence.ch === fm[1][0] && fm[1].length >= fence.len && /^\s*$/.test(line.slice(fm[0].length))) fence = null;
      continue;
    }
    if (fence) continue;
    const m = /^##\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const title = m[1].trim();
    if (/^目录$/.test(title)) continue;
    h2s.push({ line: i + 1, title });
  }
  return { totalLines: lines.length, h2s };
}

function entryPrefix(id) {
  const m = /^(.+?)-\d+$/.exec(String(id || ''));
  if (m) return m[1];
  if (String(id || '').startsWith('system-')) return 'system';
  if (String(id || '').startsWith('frontend-')) return 'frontend';
  return 'other';
}

function renderEntryMarkdown(e, eol = '\r\n') {
  const aliases = (e.aliases || []).filter(Boolean);
  const keywords = (e.keywords || []).filter(Boolean);
  const followups = (e.followups || []).filter(Boolean);
  const nativeTitle = aliases.length ? `${e.question}｜常见问法：${aliases.join('；')}` : e.question;
  const blocks = [
    [
      '---',
      'knowledge_kind: technical_reference',
      'question_level: 4',
      `entry_id: ${e.id}`,
      `answer_kind: ${e.answer_kind || 'general_knowledge'}`,
      `personal_experience: ${String(Boolean(e.personal_experience))}`,
      '---',
    ].join(eol),
    `# ${e.question}`,
    `#### ${nativeTitle}`,
    `<!-- review: corrected -->${eol}条目：${e.id}。内容为通用知识与假设示例，不证明候选人亲历。`,
  ];
  if (aliases.length) blocks.push(`常见问法：${aliases.join('；')}`);
  if (keywords.length) blocks.push(`关键词：${keywords.join('、')}`);
  blocks.push('**直接回答**', String(e.answer || '').replace(/\r?\n/g, eol));
  if (e.details) blocks.push('**原理与实现**', String(e.details).replace(/\r?\n/g, eol));
  if (e.limits) blocks.push('**适用条件与边界**', String(e.limits).replace(/\r?\n/g, eol));
  if (e.example) blocks.push('**假设示例**', String(e.example).replace(/\r?\n/g, eol));
  if (followups.length) blocks.push('**追问入口**', followups.map(f => `- ${f}`).join(eol));
  blocks.push(`原文定位：按条目 ${e.id} 查询上级目录的来源映射.json；原文未修改。`);
  return blocks.join(eol + eol) + eol;
}

function walkMarkdownFiles(dir, rootDir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name.startsWith('.')) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) results.push(...walkMarkdownFiles(full, rootDir));
    else if (ent.isFile() && /\.md$/i.test(ent.name) && !/^README\.md$/i.test(ent.name)) {
      results.push({ full, rel: path.relative(rootDir, full).replace(/\\/g, '/') });
    }
  }
  return results.sort((a, b) => a.rel.localeCompare(b.rel));
}

function buildSourceIndexMap(entriesDoc) {
  const byPath = new Map();
  for (const e of entriesDoc.entries || []) {
    for (const s of e.sources || []) {
      const p = String(s.path || '').replace(/\\/g, '/');
      if (!p) continue;
      if (!byPath.has(p)) byPath.set(p, []);
      byPath.get(p).push({ entryId: e.id, lineRange: s.line_range || [1, 1], relation: s.relation || '' });
    }
  }
  return byPath;
}

function mapLegacyBookRecords(fileInfo, entriesByPath, prevByKey) {
  const buf = fs.readFileSync(fileInfo.full);
  const raw = buf.toString('utf8');
  const docSha = sha256(buf);
  const fm = parseFrontmatter(raw);
  const { totalLines, h2s } = extractSections(raw);
  const refs = entriesByPath.get(fileInfo.rel) || [];
  const bookNumMatch = /^资料\/(\d{2})-(.+)\.md$/.exec(fileInfo.rel);
  const bookTag = bookNumMatch ? `book${bookNumMatch[1]}` : sha256(fileInfo.rel).slice(0, 8);
  const h1Match = /^#\s+(.+?)\s*$/m.exec(raw.replace(/^---[\s\S]*?---/, ''));
  const bookTitle = h1Match ? h1Match[1].trim() : path.basename(fileInfo.rel, '.md');

  // Detailed reference books (h2[0] === '外部题库详细解析') contain inline prompt examples whose ## are not chapters.
  const treatAsSingleBook = h2s.length <= 1 || h2s[0]?.title === '外部题库详细解析';
  const spans = treatAsSingleBook
    ? [{ sectionIdx: 1, title: bookTitle, heading: h2s[0] ? `## ${h2s[0].title}` : '', start: 1, end: totalLines }]
    : h2s.map((h, idx) => ({
        sectionIdx: idx + 1,
        title: h.title,
        heading: `## ${h.title}`,
        start: idx === 0 ? 1 : h.line,
        end: idx + 1 < h2s.length ? h2s[idx + 1].line - 1 : totalLines,
      }));

  const records = [];
  for (const sp of spans) {
    const matchedIds = new Set();
    let refCount = 0;
    for (const r of refs) {
      const [a, b] = r.lineRange;
      if (b >= sp.start && a <= sp.end) {
        matchedIds.add(r.entryId);
        refCount++;
      }
    }
    const createdIds = [...matchedIds].sort();
    const articleId = spans.length === 1 ? `art_${bookTag}` : `art_${bookTag}_s${String(sp.sectionIdx).padStart(2, '0')}`;
    const prev = prevByKey.get(articleId) || prevByKey.get(`${fileInfo.rel}#${sp.start}`) || {};
    const topics = [...new Set(createdIds.map(entryPrefix))].sort();
    records.push({
      article_id: articleId,
      source_kind: 'legacy_book',
      source_collection: fm.source_collection || (fm.source_file ? 'xiaolin_legacy_pack' : 'legacy_reference_pack'),
      title: spans.length === 1 ? bookTitle : `${bookTitle} · ${sp.title}`,
      author: fm.author || '',
      original_url: '',
      published_at: '',
      scraped_at: fm.import_date || '',
      local_path: fileInfo.rel,
      section_heading: sp.heading,
      line_range: [sp.start, sp.end],
      document_sha256: docSha,
      topics: topics.length ? topics : (prev.topics || []),
      status: prev.status === 'skipped' ? 'skipped' : 'indexed',
      source_item_count: refCount,
      created_entry_ids: createdIds,
      merged_entry_ids: prev.merged_entry_ids || [],
      covered_by_entry_ids: prev.covered_by_entry_ids || [],
      diagram_gaps: prev.diagram_gaps || [],
      needs_verification: prev.needs_verification || [],
      batch_id: prev.batch_id || 'legacy-baseline',
      notes: prev.notes || (fm.source_file ? `原源文件: ${fm.source_file}` : ''),
    });
  }
  return records;
}

function scanArticles(opts = {}) {
  const paths = defaultPaths(opts);
  const dataDir = path.join(paths.archiveRoot, '资料');
  if (!fs.existsSync(dataDir)) throw Error('原版资料目录不存在：' + dataDir);
  const entriesDoc = readJson(paths.entriesFile, { schema_version: 1, entries: [], retired_entry_redirects: {} });
  const prevIndex = readJson(paths.indexJson, { schema_version: 1, articles: [] });
  const prevByKey = new Map();
  for (const art of prevIndex.articles || []) {
    if (art.article_id) prevByKey.set(art.article_id, art);
    if (art.original_url) prevByKey.set('url:' + normalizeUrl(art.original_url), art);
    if (art.local_path) {
      prevByKey.set('path:' + art.local_path, art);
      if (art.line_range) prevByKey.set(`${art.local_path}#${art.line_range[0]}`, art);
    }
  }

  const entriesByPath = buildSourceIndexMap(entriesDoc);
  const allMd = walkMarkdownFiles(dataDir, paths.archiveRoot);
  const legacyFiles = allMd.filter(f => /^资料\/[^/]+\.md$/.test(f.rel));
  const externalFiles = allMd.filter(f => /^资料\/外部文章\//.test(f.rel));

  const articles = [];
  const warnings = [];
  const seenUrls = new Map();

  for (const f of legacyFiles) {
    articles.push(...mapLegacyBookRecords(f, entriesByPath, prevByKey));
  }

  for (const f of externalFiles) {
    const buf = fs.readFileSync(f.full);
    const raw = buf.toString('utf8');
    const docSha = sha256(buf);
    const fm = parseFrontmatter(raw);
    const lines = raw.split(/\r?\n/);
    const normUrl = normalizeUrl(fm.original_url || '');
    const h1 = /^#\s+(.+?)\s*$/m.exec(raw.replace(/^---[\s\S]*?---/, ''));
    const title = fm.title || (h1 ? h1[1].trim() : path.basename(f.rel, '.md'));
    const prev = (fm.article_id && prevByKey.get(fm.article_id))
      || prevByKey.get('path:' + f.rel)
      || (!fm.article_id && normUrl && prevByKey.get('url:' + normUrl))
      || null;

    const articleId = fm.article_id || prev?.article_id || `art_ext_${sha256(f.rel).slice(0, 12)}`;
    if (normUrl) {
      if (seenUrls.has(normUrl) && seenUrls.get(normUrl) !== f.rel) {
        warnings.push(`重复 original_url (${normUrl})：${seenUrls.get(normUrl)} 与 ${f.rel}`);
      } else {
        seenUrls.set(normUrl, f.rel);
      }
    }

    const matchedIds = new Set();
    let refCount = 0;
    for (const r of entriesByPath.get(f.rel) || []) {
      matchedIds.add(r.entryId);
      refCount++;
    }

    let status = prev?.status || 'raw';
    let previousSha = prev?.previous_sha256;
    if (prev && prev.document_sha256 && prev.document_sha256 !== docSha && (status === 'indexed' || status === 'curated')) {
      status = 'needs_update';
      previousSha = prev.document_sha256;
    }

    const topicTags = Array.isArray(fm.topic_tags)
      ? fm.topic_tags
      : (typeof fm.topic_tags === 'string' && fm.topic_tags ? fm.topic_tags.split(/[,\s]+/).filter(Boolean) : []);
    const rec = {
      article_id: articleId,
      source_kind: 'external_article',
      source_collection: fm.source_collection || f.rel.split('/')[2] || 'external',
      title,
      author: fm.author || '',
      original_url: normUrl,
      published_at: fm.published_at || '',
      scraped_at: fm.scraped_at || '',
      local_path: f.rel,
      section_heading: '',
      line_range: [1, lines.length],
      document_sha256: docSha,
      topics: topicTags.length ? topicTags : (prev?.topics || []),
      status,
      source_item_count: refCount || prev?.source_item_count || 0,
      created_entry_ids: prev?.created_entry_ids?.length ? prev.created_entry_ids : [...matchedIds].sort(),
      merged_entry_ids: prev?.merged_entry_ids || [],
      covered_by_entry_ids: prev?.covered_by_entry_ids || [],
      diagram_gaps: prev?.diagram_gaps || [],
      needs_verification: prev?.needs_verification || [],
      skipped_reason: prev?.skipped_reason || '',
      batch_id: prev?.batch_id || '',
      notes: prev?.notes || '',
    };
    if (previousSha) rec.previous_sha256 = previousSha;
    articles.push(rec);
  }

  const indexObj = {
    schema_version: 1,
    updated_at: new Date().toISOString(),
    archive_root: paths.archiveRoot,
    total_entries_snapshot: (entriesDoc.entries || []).length,
    articles,
  };
  const mdText = renderArticleIndexMd(indexObj);
  if (!opts.dryRun) {
    atomic(paths.indexJson, indexObj);
    writeTextAtomic(paths.indexMd, mdText);
  }

  const statusCounts = {};
  for (const a of articles) statusCounts[a.status] = (statusCounts[a.status] || 0) + 1;
  return {
    indexJson: paths.indexJson,
    indexMd: paths.indexMd,
    totalArticles: articles.length,
    legacyCount: articles.filter(a => a.source_kind === 'legacy_book').length,
    externalCount: articles.filter(a => a.source_kind === 'external_article').length,
    statusCounts,
    warnings,
    indexObj,
  };
}

function renderArticleIndexMd(indexObj) {
  const articles = indexObj.articles || [];
  const counts = {};
  for (const a of articles) counts[a.status] = (counts[a.status] || 0) + 1;
  const legacy = articles.filter(a => a.source_kind === 'legacy_book');
  const external = articles.filter(a => a.source_kind === 'external_article');
  const pending = articles.filter(a => a.status === 'raw' || a.status === 'needs_update');
  const gaps = articles.filter(a => (a.diagram_gaps || []).length || (a.needs_verification || []).length);

  const lines = [
    '# 通用技术知识 · 全部文章总索引',
    '',
    `> 自动生成于 ${indexObj.updated_at}（请勿手工编辑本文件，真源为 \`文章总索引.json\`，通过 \`kb-ingest.cjs scan\` / \`export\` 更新）`,
    '',
    `- 原版资料根目录：\`${indexObj.archive_root}\``,
    `- 已登记篇/章节总数：**${articles.length}**（外部文章 **${external.length}** / 历史 22 册篇章 **${legacy.length}**）`,
    `- 状态统计：${Object.entries(counts).map(([k, v]) => `\`${k}\`: ${v}`).join(' ｜ ') || '无'}`,
    `- 结构化问答条目数：**${indexObj.total_entries_snapshot ?? 0}**`,
    '',
  ];

  if (pending.length) {
    lines.push('## 待处理与待更新文章', '', '| article_id | 标题 | 来源 | 路径 | 状态 | SHA-256 |', '|---|---|---|---|---|---|');
    for (const a of pending) {
      lines.push(`| \`${a.article_id}\` | ${a.title.replace(/\|/g, '\\|')} | ${a.source_collection} | \`${a.local_path}\` | \`${a.status}\` | \`${a.document_sha256.slice(0, 10)}\` |`);
    }
    lines.push('');
  }

  lines.push('## 外部新增文章（`资料/外部文章/`）', '');
  if (!external.length) {
    lines.push('_暂无外部新增纯文本文章。后续抓取请写入 `<archiveRoot>/资料/外部文章/<来源>/`，再运行 `kb-ingest.cjs scan`。_', '');
  } else {
    lines.push('| article_id | 标题 | 来源/作者 | 专题 | 状态 | 新建 / 合并 / 已覆盖条目 | 原文链接 |', '|---|---|---|---|---|---|---|');
    for (const a of external) {
      const linkSummary = [
        a.created_entry_ids?.length ? `新:${a.created_entry_ids.length}` : '',
        a.merged_entry_ids?.length ? `合:${a.merged_entry_ids.length}` : '',
        a.covered_by_entry_ids?.length ? `覆:${a.covered_by_entry_ids.length}` : '',
      ].filter(Boolean).join(' ') || '-';
      lines.push(`| \`${a.article_id}\` | ${a.title.replace(/\|/g, '\\|')} | ${a.author || a.source_collection} | ${(a.topics || []).join(', ') || '-'} | \`${a.status}\` | ${linkSummary} | ${a.original_url || '-'} |`);
    }
    lines.push('');
  }

  if (gaps.length) {
    lines.push('## 图内待补知识与待核验记录', '', '| article_id | 标题 | 图内待补 (`diagram_gaps`) | 待核验 (`needs_verification`) |', '|---|---|---|---|');
    for (const a of gaps) {
      lines.push(`| \`${a.article_id}\` | ${a.title.replace(/\|/g, '\\|')} | ${(a.diagram_gaps || []).join('；') || '-'} | ${(a.needs_verification || []).join('；') || '-'} |`);
    }
    lines.push('');
  }

  lines.push('## 历史 22 册技术参考总览', '', '| article_id | 章节/分册标题 | 原文路径与行号 | 状态 | 映射条目数 | 专题前缀 |', '|---|---|---|---|---|---|');
  for (const a of legacy) {
    const sampleIds = (a.created_entry_ids || []).slice(0, 3).join(', ') + ((a.created_entry_ids || []).length > 3 ? '...' : '');
    lines.push(`| \`${a.article_id}\` | ${a.title.replace(/\|/g, '\\|')} | \`${a.local_path}\` [${a.line_range[0]}–${a.line_range[1]}] | \`${a.status}\` | ${a.created_entry_ids.length} (${sampleIds || '0'}) | ${(a.topics || []).slice(0, 5).join(', ') || '-'} |`);
  }
  lines.push('');
  return lines.join('\n');
}

function tokenizeBigrams(text) {
  const tokens = new Map();
  const add = (tok, w = 1) => tokens.set(tok, (tokens.get(tok) || 0) + w);
  const s = String(text || '').toLowerCase();
  for (const m of s.matchAll(/[a-z0-9][a-z0-9_.+-]{1,}/g)) add(m[0], 1.5);
  const cjk = s.replace(/[^\u4e00-\u9fff]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  for (const seg of cjk) {
    if (seg.length === 1) { add(seg, 0.8); continue; }
    for (let i = 0; i < seg.length - 1; i++) add(seg.slice(i, i + 2), 1);
  }
  return tokens;
}

function cosineMap(a, b) {
  if (!a.size || !b.size) return 0;
  let dot = 0, na = 0, nb = 0;
  for (const v of a.values()) na += v * v;
  for (const v of b.values()) nb += v * v;
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  for (const [k, v] of small.entries()) {
    const bv = big.get(k);
    if (bv) dot += v * bv;
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

function scoreEntryLexical(queryText, extraKeywords, entry) {
  const qNorm = String(queryText || '').toLowerCase().trim();
  const kwList = (extraKeywords || []).map(k => String(k).toLowerCase().trim()).filter(Boolean);
  const qTok = tokenizeBigrams([qNorm, ...kwList].join(' '));
  const titleStr = [entry.question, ...(entry.aliases || []), ...(entry.keywords || [])].join(' ');
  const bodyStr = [titleStr, entry.answer || ''].join(' ');
  const simTitle = cosineMap(qTok, tokenizeBigrams(titleStr));
  const simBody = cosineMap(qTok, tokenizeBigrams(bodyStr));

  let exactBonus = 0;
  const eQuestion = String(entry.question || '').toLowerCase();
  if (qNorm && (eQuestion.includes(qNorm) || qNorm.includes(eQuestion))) exactBonus += 0.35;
  for (const al of entry.aliases || []) {
    const a = String(al || '').toLowerCase();
    if (a && qNorm && (a.includes(qNorm) || qNorm.includes(a))) { exactBonus += 0.28; break; }
  }
  if (kwList.length && (entry.keywords || []).length) {
    const ek = new Set((entry.keywords || []).map(x => String(x).toLowerCase()));
    const overlap = kwList.filter(k => ek.has(k)).length;
    exactBonus += Math.min(0.25, overlap * 0.08);
  }
  return Math.min(1, Number((simTitle * 0.65 + simBody * 0.35 + exactBonus).toFixed(4)));
}

async function queryVectorEndpoint(endpoint, question, limit) {
  if (!endpoint) return null;
  try {
    const res = await fetch(endpoint.replace(/\/$/, '') + '/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question, limit, skip_rewrite: true }),
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return Array.isArray(data.hits) ? data.hits : null;
  } catch {
    return null;
  }
}

async function lookupEntries(opts = {}) {
  const paths = defaultPaths(opts);
  const query = String(opts.query || '').trim();
  if (!query) throw Error('lookup 需要提供 --query <问题文本>');
  const top = Math.max(1, Number(opts.top || 5));
  const extraKeywords = opts.keywords ? String(opts.keywords).split(/[,，、\s]+/).filter(Boolean) : [];
  const entriesDoc = readJson(paths.entriesFile);
  const pool = (entriesDoc.entries || []).map(e => ({ ...e, _origin: 'active' }));
  if (opts.staging && fs.existsSync(opts.staging)) {
    const stg = readJson(opts.staging);
    const seen = new Set(pool.map(e => e.id));
    for (const e of stg.entries || []) {
      pool.push({ ...e, _origin: seen.has(e.id) ? 'staging_override' : 'staging_new' });
    }
  }
  const byId = new Map();
  for (const e of pool) byId.set(e.id, e);

  const scored = [...byId.values()].map(e => ({
    entry: e,
    lexical_score: scoreEntryLexical(query, extraKeywords, e),
  })).sort((a, b) => b.lexical_score - a.lexical_score).slice(0, Math.max(top * 2, 10));

  let endpoint = opts.endpoint;
  if (!endpoint && !opts.noVector && fs.existsSync(paths.libraryConfig)) {
    try { endpoint = readJson(paths.libraryConfig)?.vector_rag?.endpoint || ''; } catch {}
  }
  const vectorHits = opts.noVector ? null : await queryVectorEndpoint(endpoint, query, top);
  const merged = new Map();
  for (const item of scored) {
    merged.set(item.entry.id, {
      entry_id: item.entry.id,
      origin: item.entry._origin,
      lexical_score: item.lexical_score,
      rerank_score: null,
      vector_score: null,
      match_mode: 'lexical',
      question: item.entry.question,
      aliases: item.entry.aliases || [],
      keywords: item.entry.keywords || [],
      review_status: item.entry.review_status || '',
      verified_urls: item.entry.verified_urls || [],
      answer: item.entry.answer || '',
    });
  }
  if (vectorHits) {
    for (const h of vectorHits) {
      const e = byId.get(h.entry_id);
      if (!e) continue;
      const cur = merged.get(e.id) || {
        entry_id: e.id,
        origin: e._origin,
        lexical_score: scoreEntryLexical(query, extraKeywords, e),
        question: e.question,
        aliases: e.aliases || [],
        keywords: e.keywords || [],
        review_status: e.review_status || '',
        verified_urls: e.verified_urls || [],
        answer: e.answer || '',
      };
      cur.rerank_score = typeof h.rerank_score === 'number' ? Number(h.rerank_score.toFixed(4)) : null;
      cur.vector_score = typeof h.score === 'number' ? Number(h.score.toFixed(4)) : null;
      cur.match_mode = cur.lexical_score > 0 ? 'hybrid+vector' : 'vector';
      merged.set(e.id, cur);
    }
  }
  const ranked = [...merged.values()].sort((a, b) => {
    const ar = a.rerank_score ?? -1, br = b.rerank_score ?? -1;
    if (br !== ar) return br - ar;
    return b.lexical_score - a.lexical_score;
  }).slice(0, top).map(hit => {
    let hint = 'LIKELY_NEW';
    if ((hit.rerank_score !== null && hit.rerank_score >= 0.55) || hit.lexical_score >= 0.45) hint = 'HIGH_OVERLAP_READ_FULL';
    else if ((hit.rerank_score !== null && hit.rerank_score >= 0.35) || hit.lexical_score >= 0.28) hint = 'POSSIBLE_OVERLAP';
    return { ...hit, hint };
  });

  return { query, vector_used: Boolean(vectorHits), total_candidates: byId.size, hits: ranked };
}

function exportPreview(opts = {}) {
  const paths = defaultPaths(opts);
  const outDir = path.resolve(opts.out || paths.previewDir);
  const qDir = path.join(outDir, '问答');
  fs.mkdirSync(qDir, { recursive: true });
  const entriesDoc = readJson(paths.entriesFile);
  const entries = entriesDoc.entries || [];
  const prevMapFile = opts.prevMap ? path.resolve(opts.prevMap) : path.join(outDir, '来源映射.json');
  const prevMap = fs.existsSync(prevMapFile) ? readJson(prevMapFile, { entries: [] }) : { entries: [] };
  const prevById = new Map((prevMap.entries || []).map(m => [m.entry_id, m]));

  const desiredFiles = new Set();
  const mapEntries = [];
  let written = 0, unchanged = 0, maxChars = 0, maxUtf8Bytes = 0;

  for (const e of entries) {
    const md = renderEntryMarkdown(e, '\r\n');
    const mdBuf = Buffer.from(md, 'utf8');
    const contentSha = sha256(mdBuf);
    const fileName = `${e.id}.md`;
    const filePath = `问答/${fileName}`;
    const fullPath = path.join(qDir, fileName);
    desiredFiles.add(fileName);

    if (md.length > maxChars) maxChars = md.length;
    if (mdBuf.length > maxUtf8Bytes) maxUtf8Bytes = mdBuf.length;

    const existingBuf = fs.existsSync(fullPath) ? fs.readFileSync(fullPath) : null;
    if (existingBuf && sha256(existingBuf) === contentSha) unchanged++;
    else { fs.writeFileSync(fullPath, mdBuf); written++; }

    const aliases = (e.aliases || []).filter(Boolean);
    const nativeTitle = aliases.length ? `${e.question}｜常见问法：${aliases.join('；')}` : e.question;
    const prev = prevById.get(e.id);
    const sameContentAndSources = prev && prev.content_sha256 === contentSha && canonicalJson(prev.sources || []) === canonicalJson(e.sources || []);
    const mapRec = {
      entry_id: e.id,
      question: e.question,
      native_question_title: nativeTitle,
      file_path: filePath,
      curation_sha256: sameContentAndSources && prev.curation_sha256 ? prev.curation_sha256 : sha256(canonicalJson(e)),
      content_sha256: contentSha,
      source_item_ids: e.source_item_ids || [],
      sources: e.sources || [],
    };
    if (e.verified_urls && e.verified_urls.length) mapRec.verified_urls = e.verified_urls;
    mapEntries.push(mapRec);
  }

  let removed = 0;
  for (const f of fs.readdirSync(qDir)) {
    if (f.endsWith('.md') && !desiredFiles.has(f)) {
      fs.unlinkSync(path.join(qDir, f));
      removed++;
    }
  }

  const outMap = {
    schema_version: 1,
    entries: mapEntries,
    retired_entry_redirects: entriesDoc.retired_entry_redirects || {},
  };
  atomic(path.join(outDir, '来源映射.json'), outMap);

  if (opts.index && fs.existsSync(paths.indexJson)) {
    const idx = readJson(paths.indexJson);
    idx.total_entries_snapshot = entries.length;
    idx.updated_at = new Date().toISOString();
    atomic(paths.indexJson, idx);
    writeTextAtomic(paths.indexMd, renderArticleIndexMd(idx));
  }

  return { outDir, entries: entries.length, written, unchanged, removed, maxChars, maxUtf8Bytes };
}

async function verifyPreview(opts = {}) {
  const paths = defaultPaths(opts);
  const errors = [];
  const warnings = [];
  const entriesDoc = readJson(paths.entriesFile);
  const entries = entriesDoc.entries || [];
  const previewDir = path.resolve(opts.preview || paths.previewDir);
  const qDir = path.join(previewDir, '问答');
  const mapFile = path.join(previewDir, '来源映射.json');

  // 1. Schema & IDs & redirects
  const idSet = new Set();
  for (const e of entries) {
    if (!e || !e.id) { errors.push('存在缺少 id 的条目'); continue; }
    if (idSet.has(e.id)) errors.push(`重复条目 ID：${e.id}`);
    idSet.add(e.id);
    if (!String(e.question || '').trim()) errors.push(`${e.id} 缺少 question`);
    if (!String(e.answer || '').trim()) errors.push(`${e.id} 缺少 answer`);
    if (!Array.isArray(e.sources) || !e.sources.length) errors.push(`${e.id} 缺少 sources`);
    if (e.personal_experience !== false) errors.push(`${e.id} personal_experience 必须为 false`);
  }
  const redirects = entriesDoc.retired_entry_redirects || {};
  for (const [oldId, target] of Object.entries(redirects)) {
    if (idSet.has(oldId)) warnings.push(`retired_entry_redirects 中的旧 ID ${oldId} 仍在 active entries 中`);
    let cur = target;
    const seen = new Set([oldId]);
    while (redirects[cur]) {
      if (seen.has(cur)) { errors.push(`retired_entry_redirects 存在环：${oldId}`); break; }
      seen.add(cur);
      cur = redirects[cur];
    }
    if (!idSet.has(cur)) errors.push(`retired_entry_redirects 目标不存在：${oldId} -> ${target}`);
  }

  // 2. Length budgets
  let maxChars = 0, maxUtf8Bytes = 0;
  for (const e of entries) {
    const f = path.join(qDir, `${e.id}.md`);
    if (!fs.existsSync(f)) { errors.push(`缺少导出文件：问答/${e.id}.md`); continue; }
    const txt = fs.readFileSync(f, 'utf8');
    const bytes = Buffer.byteLength(txt, 'utf8');
    if (txt.length > maxChars) maxChars = txt.length;
    if (bytes > maxUtf8Bytes) maxUtf8Bytes = bytes;
    if (txt.length > 4500 || bytes > 7000) {
      errors.push(`${e.id}.md 超出硬预算（${txt.length} chars / ${bytes} bytes，上限 4500 chars / 7000 bytes）`);
    } else if (txt.length > 3800 || bytes > 6000) {
      const msg = `${e.id}.md 接近预算上限（${txt.length} chars / ${bytes} bytes）`;
      if (opts.strictBudget) errors.push(msg); else warnings.push(msg);
    }
  }

  // 3. Source traceability against archiveRoot
  let verifiedRefs = 0;
  if (fs.existsSync(paths.archiveRoot)) {
    const fileCache = new Map();
    for (const e of entries) {
      for (const s of e.sources || []) {
        const rel = String(s.path || '').replace(/\\/g, '/');
        const full = path.join(paths.archiveRoot, rel);
        if (!fs.existsSync(full)) { errors.push(`${e.id} 引用文件不存在：${rel}`); continue; }
        if (!fileCache.has(full)) {
          const buf = fs.readFileSync(full);
          fileCache.set(full, { sha: sha256(buf), totalLines: buf.toString('utf8').split(/\r?\n/).length });
        }
        const info = fileCache.get(full);
        if (s.document_sha256 && s.document_sha256 !== info.sha) {
          errors.push(`${e.id} 引用哈希不一致：${rel} (${s.document_sha256} != ${info.sha})`);
        }
        const [a, b] = s.line_range || [];
        if (!Number.isInteger(a) || !Number.isInteger(b) || a < 1 || b < a || b > info.totalLines) {
          errors.push(`${e.id} 引用行号越界：${rel} [${a}, ${b}] (共 ${info.totalLines} 行)`);
        }
        verifiedRefs++;
      }
    }
  } else {
    warnings.push(`未找到原版资料目录，跳过原文追溯核验：${paths.archiveRoot}`);
  }

  // 4. Live CueDesk Store + vector-source snapshot invariant check
  let snapshotStats = null;
  if (!fs.existsSync(mapFile)) {
    errors.push(`缺少来源映射文件：${mapFile}`);
  } else {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-verify-'));
    try {
      const idxDir = path.join(tmpDir, 'native-index');
      const snapOut = path.join(tmpDir, 'snapshot.json');
      snapshotStats = await createVectorSource().snapshot({
        source_root: qDir,
        source_map: mapFile,
        index_directory: idxDir,
      }, snapOut);
    } catch (err) {
      errors.push('CueDesk 原生解析 / 映射校验失败：' + err.message);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // 5. Article index consistency
  let indexedArticles = 0;
  if (fs.existsSync(paths.indexJson)) {
    const idx = readJson(paths.indexJson);
    indexedArticles = (idx.articles || []).length;
    const validId = id => idSet.has(id) || Boolean(redirects[id]);
    for (const a of idx.articles || []) {
      for (const id of [...(a.created_entry_ids || []), ...(a.merged_entry_ids || []), ...(a.covered_by_entry_ids || [])]) {
        if (!validId(id)) errors.push(`文章总索引 ${a.article_id} 引用了不存在的条目：${id}`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    entries: entries.length,
    verifiedRefs,
    maxChars,
    maxUtf8Bytes,
    indexedArticles,
    snapshotStats,
    warnings,
    errors,
  };
}

async function auditDuplicates(opts = {}) {
  const paths = defaultPaths(opts);
  const threshold = Number(opts.threshold ?? 0.55);
  const top = Math.max(1, Number(opts.top || 3));
  const entriesDoc = readJson(paths.entriesFile);
  const all = entriesDoc.entries || [];
  let candidates = all;
  if (opts.base && fs.existsSync(opts.base)) {
    const baseDoc = readJson(opts.base);
    const baseHash = new Map((baseDoc.entries || []).map(e => [e.id, sha256(canonicalJson({ q: e.question, a: e.answer, d: e.details }))]));
    candidates = all.filter(e => baseHash.get(e.id) !== sha256(canonicalJson({ q: e.question, a: e.answer, d: e.details })));
  }

  const tokCache = new Map();
  const vecOf = e => {
    if (!tokCache.has(e.id)) {
      tokCache.set(e.id, tokenizeBigrams([e.question, ...(e.aliases || []), ...(e.keywords || [])].join(' ')));
    }
    return tokCache.get(e.id);
  };

  const alerts = [];
  const seenPairs = new Set();
  for (const c of candidates) {
    const cVec = vecOf(c);
    const linked = new Set(c.related_entry_ids || []);
    const hits = [];
    for (const other of all) {
      if (other.id === c.id) continue;
      if (linked.has(other.id) || (other.related_entry_ids || []).includes(c.id)) continue;
      const sim = cosineMap(cVec, vecOf(other));
      const sameTitle = String(c.question || '').trim().toLowerCase() === String(other.question || '').trim().toLowerCase();
      const score = sameTitle ? 1 : Number(sim.toFixed(4));
      if (score >= threshold) hits.push({ id: other.id, question: other.question, score });
    }
    hits.sort((a, b) => b.score - a.score);
    for (const h of hits.slice(0, top)) {
      const pairKey = [c.id, h.id].sort().join('<>');
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);
      alerts.push({
        candidate_id: c.id,
        candidate_question: c.question,
        existing_id: h.id,
        existing_question: h.question,
        similarity: h.score,
        suggested_action: h.score >= 0.8 ? 'CHECK_MERGE_OR_DROP' : 'CHECK_SIBLING_OR_LINK_RELATED',
      });
    }
  }
  return { checked: candidates.length, total: all.length, threshold, alerts };
}

function readCredentialKey(settingsPath) {
  if (process.env.DASHSCOPE_API_KEY) return process.env.DASHSCOPE_API_KEY;
  try {
    const cfg = readJson(settingsPath);
    return cfg.dashscopeApiKey || cfg.qwenApiKey || cfg.apiKey || '';
  } catch {
    return '';
  }
}

async function promoteStaging(opts = {}) {
  if (!opts.staging) throw Error('promote 需要指定 --staging <暂存目录>');
  const stagingDir = path.resolve(opts.staging);
  const paths = defaultPaths(opts);
  const stgEntries = path.join(stagingDir, '条目数据.json');
  const stgPreview = path.join(stagingDir, '接入预览');
  const stgIndex = path.join(stagingDir, '文章总索引.json');
  if (!fs.existsSync(stgEntries)) throw Error('暂存目录缺少 条目数据.json：' + stgEntries);

  const report = await verifyPreview({
    entries: stgEntries,
    preview: stgPreview,
    archive: paths.archiveRoot,
    index: fs.existsSync(stgIndex) ? stgIndex : paths.indexJson,
  });
  if (!report.ok) {
    throw Error('暂存区校验未通过，拒绝切换：\n' + report.errors.join('\n'));
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const historyDir = path.join(paths.curationRoot, '_history', stamp);
  if (opts.dryRun) {
    return { dryRun: true, verified: report, wouldBackupTo: historyDir, wouldSync: Boolean(opts.sync) };
  }

  fs.mkdirSync(historyDir, { recursive: true });
  for (const [src, name] of [
    [paths.entriesFile, '条目数据.json'],
    [paths.indexJson, '文章总索引.json'],
    [path.join(paths.previewDir, '来源映射.json'), '来源映射.json'],
  ]) {
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(historyDir, name));
  }

  const stgEntriesDoc = readJson(stgEntries);
  atomic(paths.entriesFile, stgEntriesDoc);
  if (fs.existsSync(stgIndex)) {
    const idx = readJson(stgIndex);
    atomic(paths.indexJson, idx);
    writeTextAtomic(paths.indexMd, renderArticleIndexMd(idx));
  }
  const exportRes = exportPreview({
    entries: paths.entriesFile,
    out: paths.previewDir,
    prevMap: path.join(stgPreview, '来源映射.json'),
    index: paths.indexJson,
    indexMd: paths.indexMd,
  });

  let syncReceipt = null;
  if (opts.sync) {
    const libCfg = readJson(paths.libraryConfig);
    const v = libCfg.vector_rag;
    if (!v || !v.python || !v.service_script || !v.runtime_config) {
      throw Error('interview-library.json 缺少 vector_rag 运行配置');
    }
    const prevRuntime = readJson(v.runtime_config);
    const ragRoot = path.dirname(v.runtime_config);
    const buildDir = path.join(ragRoot, 'build-' + Date.now());
    fs.mkdirSync(buildDir, { recursive: true });
    const snapshotPath = path.join(buildDir, 'snapshot.json');
    const newRuntimePath = path.join(buildDir, 'runtime.json');
    const snapReceipt = await createVectorSource().snapshot({
      source_root: path.join(paths.previewDir, '问答'),
      source_map: path.join(paths.previewDir, '来源映射.json'),
      index_directory: v.index_directory,
    }, snapshotPath);
    atomic(newRuntimePath, {
      ...prevRuntime,
      snapshot: snapshotPath,
      embedding_cache: prevRuntime.embedding_cache || path.join(ragRoot, 'embedding-cache'),
    });
    const apiKey = readCredentialKey(v.credential_settings);
    if (!apiKey) throw Error('未找到 DASHSCOPE_API_KEY（环境变量或 credential_settings）');
    execFileSync(v.python, [v.service_script, '--config', newRuntimePath, '--sync-only'], {
      windowsHide: true,
      stdio: 'inherit',
      env: { ...process.env, DASHSCOPE_API_KEY: apiKey, PYTHONIOENCODING: 'utf-8' },
    });
    atomic(paths.libraryConfig, {
      ...libCfg,
      vector_rag: {
        ...v,
        source_root: path.join(paths.previewDir, '问答'),
        source_map: path.join(paths.previewDir, '来源映射.json'),
        runtime_config: newRuntimePath,
        snapshot_sha256: snapReceipt.snapshot_sha256,
      },
    });
    syncReceipt = snapReceipt;
  }

  return { dryRun: false, historyDir, exportRes, syncReceipt };
}

function parseCli(argv) {
  const args = argv.slice(2);
  const cmd = args[0] && !args[0].startsWith('-') ? args.shift() : 'help';
  const opts = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('--')) continue;
    const rawKey = a.slice(2);
    const key = rawKey.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    const next = args[i + 1];
    if (!next || next.startsWith('--')) opts[key] = true;
    else { opts[key] = next; i++; }
  }
  return { cmd, opts };
}

async function main() {
  const { cmd, opts } = parseCli(process.argv);
  if (cmd === 'scan' || cmd === 'init-index') {
    const res = scanArticles(opts);
    console.log(JSON.stringify({
      indexJson: res.indexJson, indexMd: res.indexMd,
      totalArticles: res.totalArticles, legacyCount: res.legacyCount,
      externalCount: res.externalCount, statusCounts: res.statusCounts, warnings: res.warnings,
    }, null, 2));
    return;
  }
  if (cmd === 'lookup') {
    const res = await lookupEntries(opts);
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  if (cmd === 'export') {
    const res = exportPreview(opts);
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  if (cmd === 'verify') {
    const res = await verifyPreview(opts);
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
    return;
  }
  if (cmd === 'audit-dups') {
    const res = await auditDuplicates(opts);
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  if (cmd === 'promote') {
    const res = await promoteStaging(opts);
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  console.log([
    '用法: node cuedesk/tools/kb-ingest.cjs <command> [options]',
    '  scan        扫描原版资料并更新 文章总索引.json / 文章总索引.md',
    '  lookup      --query <问题> [--keywords k1,k2] [--staging <条目.json>] [--no-vector] 查重检索',
    '  export      --entries <条目.json> --out <接入预览目录> 确定性导出 问答/*.md 与 来源映射.json',
    '  verify      --entries <条目.json> --preview <接入预览目录> 执行 schema/预算/追溯/CueDesk解析 校验',
    '  audit-dups  --entries <条目.json> [--base <旧条目.json>] 近邻重复体检雷达',
    '  promote     --staging <暂存目录> [--dry-run] [--sync] 校验后切换正式库并可选增量同步 Qdrant',
  ].join('\n'));
}

module.exports = {
  DEFAULTS,
  defaultPaths,
  sha256,
  canonicalJson,
  normalizeUrl,
  extractSections,
  renderEntryMarkdown,
  renderArticleIndexMd,
  scanArticles,
  lookupEntries,
  exportPreview,
  verifyPreview,
  auditDuplicates,
  promoteStaging,
};

if (require.main === module) {
  main().catch(err => {
    console.error(err && err.stack ? err.stack : String(err));
    process.exitCode = 1;
  });
}
