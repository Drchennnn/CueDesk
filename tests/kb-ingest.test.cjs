'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  sha256,
  normalizeUrl,
  extractSections,
  renderEntryMarkdown,
  scanArticles,
  lookupEntries,
  exportPreview,
  verifyPreview,
  auditDuplicates,
  promoteStaging,
} = require('../cuedesk/tools/kb-ingest.cjs');

function mkFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-ingest-test-'));
  const archiveRoot = path.join(root, 'archive');
  const curationRoot = path.join(root, 'curation');
  const booksDir = path.join(archiveRoot, '资料');
  const extDir = path.join(booksDir, '外部文章', 'xiaolin');
  fs.mkdirSync(extDir, { recursive: true });
  fs.mkdirSync(path.join(curationRoot, '接入预览', '问答'), { recursive: true });

  const bookText = [
    '---',
    'knowledge_kind: technical_reference',
    'question_level: 4',
    '---',
    '',
    '# 示例基础',
    '',
    '## 第一节 网络',
    '#### TCP 三次握手过程是什么',
    '三次握手用于建立连接并同步初始序列号。',
    '',
    '```markdown',
    '## 代码块里的伪标题',
    '不应被识别为章节',
    '```',
    '',
    '## 第二节 缓存',
    '#### Redis 持久化方式有哪些',
    'RDB 快照与 AOF 日志可单独或混合开启。',
    '',
  ].join('\n');
  const bookFile = path.join(booksDir, '01-示例基础.md');
  fs.writeFileSync(bookFile, bookText, 'utf8');
  const bookSha = sha256(fs.readFileSync(bookFile));

  const extText = [
    '---',
    'article_id: art_ext_tcp_001',
    'title: 图解 TCP 半连接队列与全连接队列',
    'source_collection: xiaolin_scrape',
    'author: 小林coding',
    'original_url: https://mp.weixin.qq.com/s?__biz=MzA=&mid=100&idx=1&sn=abc&utm_source=feed#rd',
    'published_at: 2026-11-28',
    'topic_tags: [network, tcp]',
    '---',
    '',
    '# 图解 TCP 半连接队列与全连接队列',
    '',
    '正文内容说明 SYN 队列与 accept 队列溢出表现。',
  ].join('\n');
  const extFile = path.join(extDir, '20261130-tcp-queue.md');
  fs.writeFileSync(extFile, extText, 'utf8');

  const entriesDoc = {
    schema_version: 1,
    entries: [
      {
        id: 'network-001',
        question: 'TCP 三次握手过程是什么？',
        aliases: ['三次握手流程', 'TCP 建立连接过程'],
        keywords: ['TCP', 'SYN', 'ACK', '三次握手'],
        answer: '客户端发 SYN，服务端回 SYN+ACK，客户端回 ACK 后进入 ESTABLISHED。',
        details: '双方分别确认彼此发送和接收能力并协商初始序号 ISN。',
        limits: '网络异常下会触发超时重传，受半连接队列长度限制。',
        example: '客户端发送 seq=x 的 SYN 包，服务端返回 seq=y, ack=x+1。',
        followups: ['为什么不是两次或四次握手？'],
        sources: [
          {
            path: '资料/01-示例基础.md',
            document_sha256: bookSha,
            line_range: [8, 15],
            relation: '经逐题阅读后整理',
          },
        ],
        review_status: '已逐题核对原文',
        personal_experience: false,
        source_item_ids: ['src_001'],
        answer_kind: 'general_knowledge',
      },
      {
        id: 'redis-001',
        question: 'Redis RDB 与 AOF 有什么区别？',
        aliases: ['Redis 持久化方案对比'],
        keywords: ['Redis', 'RDB', 'AOF'],
        answer: 'RDB 是全量二进制快照，恢复快但可能丢分钟级数据；AOF 追加写命令，安全性高但体积大。',
        details: 'Redis 4.0 后支持混合持久化，重写时先写 RDB 头再追加增量 AOF。',
        limits: 'fork 生成 RDB 时可能因 copy-on-write 带来内存波动。',
        followups: ['AOF 重写期间新写入如何不丢失？'],
        sources: [
          {
            path: '资料/01-示例基础.md',
            document_sha256: bookSha,
            line_range: [17, 19],
            relation: '经逐题阅读后整理',
          },
        ],
        review_status: '已逐题核对原文',
        personal_experience: false,
        source_item_ids: ['src_002'],
        answer_kind: 'general_knowledge',
      },
    ],
    retired_entry_redirects: {},
  };
  const entriesFile = path.join(curationRoot, '条目数据.json');
  fs.writeFileSync(entriesFile, JSON.stringify(entriesDoc, null, 2), 'utf8');

  return {
    root,
    archiveRoot,
    curationRoot,
    entriesFile,
    extFile,
    bookFile,
    bookSha,
    indexJson: path.join(curationRoot, '文章总索引.json'),
    indexMd: path.join(curationRoot, '文章总索引.md'),
    previewDir: path.join(curationRoot, '接入预览'),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

test('renderEntryMarkdown formats CRLF sections cleanly with and without optional blocks', () => {
  const full = renderEntryMarkdown({
    id: 'test-001',
    question: '问题A',
    aliases: ['别名1', '别名2'],
    keywords: ['KW1', 'KW2'],
    answer: '直接结论',
    details: '实现原理',
    limits: '边界条件',
    example: '假设场景',
    followups: ['追问一'],
    answer_kind: 'general_knowledge',
    personal_experience: false,
  });
  assert.ok(full.includes('\r\n'));
  assert.ok(full.includes('#### 问题A｜常见问法：别名1；别名2'));
  assert.ok(full.includes('<!-- review: corrected -->'));
  assert.ok(full.includes('**假设示例**\r\n\r\n假设场景'));
  assert.ok(full.includes('**追问入口**\r\n\r\n- 追问一'));

  const minimal = renderEntryMarkdown({
    id: 'test-002',
    question: '问题B',
    aliases: [],
    keywords: [],
    answer: '直接回答B',
    personal_experience: false,
  });
  assert.ok(!minimal.includes('**假设示例**'));
  assert.ok(!minimal.includes('**追问入口**'));
  assert.ok(minimal.includes('#### 问题B\r\n'));
});

test('extractSections ignores headings inside fenced code blocks and normalizeUrl strips tracking params', () => {
  const md = [
    '---',
    'title: demo',
    '---',
    '## 目录',
    '## 真实章节一',
    '```md',
    '## 代码块内伪标题',
    '~~~',
    '## 嵌套符号',
    '```',
    '~~~markdown',
    '## 波浪线代码块伪标题',
    '~~~',
    '## 真实章节二',
  ].join('\n');
  const sec = extractSections(md);
  assert.deepEqual(sec.h2s.map(h => h.title), ['真实章节一', '真实章节二']);

  assert.equal(
    normalizeUrl('https://mp.weixin.qq.com/s?__biz=MzA=&mid=1&idx=1&sn=xyz&chksm=foo&scene=21#rd'),
    'https://mp.weixin.qq.com/s?__biz=MzA%3D&mid=1&idx=1&sn=xyz'
  );
  assert.equal(
    normalizeUrl('https://xiaolincoding.com/network/3_tcp/tcp_interview.html/?utm_source=wechat#sec1'),
    'https://xiaolincoding.com/network/3_tcp/tcp_interview.html'
  );
});

test('scanArticles backfills legacy books, tracks external articles, flags duplicates and needs_update', () => {
  const fx = mkFixture();
  try {
    const res1 = scanArticles({
      archive: fx.archiveRoot,
      curationRoot: fx.curationRoot,
      entries: fx.entriesFile,
    });
    assert.equal(res1.legacyCount, 2);
    assert.equal(res1.externalCount, 1);
    assert.equal(res1.statusCounts.indexed, 2);
    assert.equal(res1.statusCounts.raw, 1);
    assert.ok(fs.existsSync(fx.indexJson));
    assert.ok(fs.existsSync(fx.indexMd));

    // Simulate curated article whose source file later changes -> needs_update
    const idx = JSON.parse(fs.readFileSync(fx.indexJson, 'utf8'));
    const extRec = idx.articles.find(a => a.article_id === 'art_ext_tcp_001');
    extRec.status = 'indexed';
    fs.writeFileSync(fx.indexJson, JSON.stringify(idx, null, 2));

    fs.appendFileSync(fx.extFile, '\n新增小节：补充拥塞控制差异。\n');
    const dupFile = path.join(path.dirname(fx.extFile), '20261130-dup-url.md');
    fs.writeFileSync(dupFile, fs.readFileSync(fx.extFile, 'utf8').replace('art_ext_tcp_001', 'art_ext_tcp_dup'), 'utf8');

    const res2 = scanArticles({
      archive: fx.archiveRoot,
      curationRoot: fx.curationRoot,
      entries: fx.entriesFile,
    });
    assert.equal(res2.statusCounts.needs_update, 1);
    assert.equal(res2.warnings.length, 1);
    assert.match(res2.warnings[0], /重复 original_url/);
  } finally {
    fx.cleanup();
  }
});

test('lookupEntries finds overlapping active and staging entries and assigns hints', async () => {
  const fx = mkFixture();
  try {
    const stagingEntries = path.join(fx.root, 'staging-entries.json');
    fs.writeFileSync(stagingEntries, JSON.stringify({
      schema_version: 1,
      entries: [
        {
          id: 'network-099',
          question: 'Linux 内核中 SYN 队列溢出后会发生什么？',
          aliases: ['TCP 半连接队列满怎么处理'],
          keywords: ['SYN队列', 'tcp_syncookies', 'backlog'],
          answer: '会丢弃握手包或触发 syncookies 机制保护。',
          personal_experience: false,
          sources: [],
        },
      ],
    }, null, 2));

    const hitActive = await lookupEntries({
      query: 'TCP 三次握手建立连接过程是什么',
      keywords: 'TCP,SYN',
      entries: fx.entriesFile,
      staging: stagingEntries,
      noVector: true,
      top: 3,
    });
    assert.equal(hitActive.vector_used, false);
    assert.equal(hitActive.hits[0].entry_id, 'network-001');
    assert.equal(hitActive.hits[0].hint, 'HIGH_OVERLAP_READ_FULL');

    const hitStaging = await lookupEntries({
      query: 'TCP 半连接队列满怎么处理',
      keywords: 'SYN队列,tcp_syncookies',
      entries: fx.entriesFile,
      staging: stagingEntries,
      noVector: true,
      top: 3,
    });
    assert.equal(hitStaging.hits[0].entry_id, 'network-099');
    assert.equal(hitStaging.hits[0].origin, 'staging_new');
  } finally {
    fx.cleanup();
  }
});

test('exportPreview + verifyPreview pass CueDesk Store/vectorSource checks and catch violations', async () => {
  const fx = mkFixture();
  try {
    scanArticles({ archive: fx.archiveRoot, curationRoot: fx.curationRoot, entries: fx.entriesFile });
    const exp = exportPreview({ entries: fx.entriesFile, out: fx.previewDir, index: fx.indexJson, indexMd: fx.indexMd });
    assert.equal(exp.entries, 2);
    assert.equal(exp.written, 2);

    const okRes = await verifyPreview({
      entries: fx.entriesFile,
      preview: fx.previewDir,
      archive: fx.archiveRoot,
      index: fx.indexJson,
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.errors.length, 0);
    assert.equal(okRes.snapshotStats.entries, 2);

    // Inject budget overflow, broken redirect, and bad source line range
    const broken = JSON.parse(fs.readFileSync(fx.entriesFile, 'utf8'));
    broken.entries[0].details = '长内容'.repeat(2400);
    broken.entries[0].sources[0].line_range = [1, 9999];
    broken.retired_entry_redirects = { 'old-id-1': 'missing-target' };
    fs.writeFileSync(fx.entriesFile, JSON.stringify(broken, null, 2));
    exportPreview({ entries: fx.entriesFile, out: fx.previewDir });

    const badRes = await verifyPreview({
      entries: fx.entriesFile,
      preview: fx.previewDir,
      archive: fx.archiveRoot,
      index: fx.indexJson,
    });
    assert.equal(badRes.ok, false);
    assert.ok(badRes.errors.some(m => m.includes('超出硬预算')));
    assert.ok(badRes.errors.some(m => m.includes('引用行号越界')));
    assert.ok(badRes.errors.some(m => m.includes('retired_entry_redirects 目标不存在')));
  } finally {
    fx.cleanup();
  }
});

test('auditDuplicates flags similar unlinked entries and skips entries linked via related_entry_ids', async () => {
  const fx = mkFixture();
  try {
    const baseFile = path.join(fx.root, 'base.json');
    fs.copyFileSync(fx.entriesFile, baseFile);

    const updated = JSON.parse(fs.readFileSync(fx.entriesFile, 'utf8'));
    updated.entries.push({
      id: 'network-002',
      question: 'TCP 三次握手的流程是什么？',
      aliases: ['三次握手建立连接'],
      keywords: ['TCP', 'SYN', 'ACK'],
      answer: '三次握手确认双端序号。',
      sources: updated.entries[0].sources,
      personal_experience: false,
    });
    fs.writeFileSync(fx.entriesFile, JSON.stringify(updated, null, 2));

    const dupReport = await auditDuplicates({
      entries: fx.entriesFile,
      base: baseFile,
      threshold: 0.5,
      noVector: true,
    });
    assert.equal(dupReport.checked, 1);
    assert.equal(dupReport.alerts.length, 1);
    assert.equal(dupReport.alerts[0].candidate_id, 'network-002');
    assert.equal(dupReport.alerts[0].existing_id, 'network-001');

    // Link as intentional sibling -> alert cleared
    updated.entries[updated.entries.length - 1].related_entry_ids = ['network-001'];
    fs.writeFileSync(fx.entriesFile, JSON.stringify(updated, null, 2));
    const cleared = await auditDuplicates({
      entries: fx.entriesFile,
      base: baseFile,
      threshold: 0.5,
      noVector: true,
    });
    assert.equal(cleared.alerts.length, 0);
  } finally {
    fx.cleanup();
  }
});

test('promoteStaging validates staging, supports safe dry-run, and promotes without touching live KB unless executed', async () => {
  const fx = mkFixture();
  try {
    scanArticles({ archive: fx.archiveRoot, curationRoot: fx.curationRoot, entries: fx.entriesFile });
    exportPreview({ entries: fx.entriesFile, out: fx.previewDir });

    const stagingDir = path.join(fx.root, 'staging-b1');
    fs.mkdirSync(path.join(stagingDir, '接入预览'), { recursive: true });
    const stgDoc = JSON.parse(fs.readFileSync(fx.entriesFile, 'utf8'));
    stgDoc.entries.push({
      id: 'network-002',
      question: 'TCP 半连接队列与全连接队列区别？',
      aliases: ['SYN 队列与 accept 队列'],
      keywords: ['SYN', 'accept', 'backlog'],
      answer: '半连接队列存 SYN_RCVD 连接，全连接队列存已完成握手待 accept 的连接。',
      details: '两者大小分别受 tcp_max_syn_backlog 与 somaxconn 等参数制约。',
      limits: '参数与行为随内核版本不同略有差异。',
      sources: [{
        path: '资料/外部文章/xiaolin/20261130-tcp-queue.md',
        document_sha256: sha256(fs.readFileSync(fx.extFile)),
        line_range: [1, 13],
        relation: '纯文本增量整理',
      }],
      personal_experience: false,
      source_item_ids: ['src_ext_1'],
      answer_kind: 'general_knowledge',
    });
    fs.writeFileSync(path.join(stagingDir, '条目数据.json'), JSON.stringify(stgDoc, null, 2));
    exportPreview({ entries: path.join(stagingDir, '条目数据.json'), out: path.join(stagingDir, '接入预览') });

    const dry = await promoteStaging({
      staging: stagingDir,
      curationRoot: fx.curationRoot,
      archive: fx.archiveRoot,
      dryRun: true,
    });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.verified.ok, true);
    assert.equal(JSON.parse(fs.readFileSync(fx.entriesFile, 'utf8')).entries.length, 2);

    const livePromo = await promoteStaging({
      staging: stagingDir,
      curationRoot: fx.curationRoot,
      archive: fx.archiveRoot,
      dryRun: false,
    });
    assert.equal(livePromo.dryRun, false);
    assert.ok(fs.existsSync(path.join(livePromo.historyDir, '条目数据.json')));
    assert.equal(JSON.parse(fs.readFileSync(fx.entriesFile, 'utf8')).entries.length, 3);
    assert.ok(fs.existsSync(path.join(fx.previewDir, '问答', 'network-002.md')));
  } finally {
    fx.cleanup();
  }
});
