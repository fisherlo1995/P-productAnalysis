#!/usr/bin/env node
// P-productAnalysis 報告渲染器（零依賴，Node >= 18）
// 把 productDecomposition.md 轉成離線單檔 productReport.html。
// 視覺語言沿用 TVC-skills 的報告風格：冷灰印紙底＋鐵鏽紅點綴、1600 寬、可列印。
//
// 用法：
//   node renderReport.mjs <資料夾或 productDecomposition.md>
//        [--out <輸出路徑>] [--image <產品圖路徑>]
//   不帶 --out 時，輸出到 Markdown 同目錄的 productReport.html。
//   帶 --image 時，會把圖片複製到 <輸出目錄>/assets/productImage.<ext> 並嵌入頁首。

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';

// ── 基本工具 ─────────────────────────────────────────────

function fail(message) {
  console.error(`\n[T-001 render] ${message}\n`);
  process.exit(1);
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// 行內格式：code、粗體、連結（先跳脫 HTML，再轉標記）
function inline(text) {
  let out = escapeHtml(text);
  out = out.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(
    /\[([^\]]+)\]\(([^)\s]+)\)/g,
    '<a href="$2" target="_blank" rel="noopener">$1</a>'
  );
  return out;
}

// 目錄用純文字（去掉行內標記）
function plainText(text) {
  return String(text ?? '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .trim();
}

// ── 拆出標題與頁首 meta ──────────────────────────────────

function splitHeader(markdown) {
  const lines = markdown.split('\n');
  let title = '產品分解報告';
  let titleRemoved = false;
  let reachedH2 = false;
  const meta = [];
  const kept = [];

  for (const line of lines) {
    if (!titleRemoved && /^#\s+/.test(line)) {
      title = plainText(line.replace(/^#\s+/, ''));
      titleRemoved = true;
      continue;
    }
    if (!reachedH2 && /^##\s+/.test(line)) reachedH2 = true;
    if (!reachedH2) {
      const hit = line.match(/^- \*\*(.+?)\*\*[：:]\s*(.+)$/);
      if (hit) {
        meta.push({ key: hit[1].trim(), value: hit[2].trim() });
        continue;
      }
    }
    kept.push(line);
  }

  return { title, meta, markdown: kept.join('\n') };
}

// ── 統計 KPI ─────────────────────────────────────────────

function countIds(markdown, headingRegex, idRegex) {
  const fromHeading = new Set();
  for (const hit of markdown.matchAll(headingRegex)) fromHeading.add(hit[1]);
  if (fromHeading.size > 0) return fromHeading.size;
  const fallback = new Set();
  for (const hit of markdown.matchAll(idRegex)) fallback.add(hit[1]);
  return fallback.size;
}

function computeKpis(markdown) {
  return [
    {
      label: '功能',
      value: countIds(markdown, /^\|\s*(F\d{2,})\s*\|/gm, /\b(F\d{2,})\b/g),
    },
    {
      label: '差異化賣點',
      value: countIds(
        markdown,
        /^###\s+3\.\d+\s+(SP\d+)\s*[｜|]/gm,
        /\b(SP\d{2,})\b/g
      ),
    },
    {
      label: '場景代替',
      value: countIds(markdown, /^####\s+(SC\d+)\s*[｜|]/gm, /\b(SC\d{2,})\b/g),
    },
    {
      label: '道具代替',
      value: countIds(markdown, /^####\s+(PR\d+)\s*[｜|]/gm, /\b(PR\d{2,})\b/g),
    },
    {
      label: '首選組合',
      value: countIds(markdown, /^\|\s*(CB\d{2,})\s*\|/gm, /\b(CB\d{2,})\b/g),
    },
    {
      label: '待確認',
      value: countIds(markdown, /^\|\s*(Q\d{2,})\s*\|/gm, /\b(Q\d{2,})\b/g),
    },
    {
      label: '來源',
      value: countIds(markdown, /^\|\s*(S\d{2,})\s*\|/gm, /\b(S\d{2,})\b/g),
    },
  ];
}

// ── Markdown → HTML ──────────────────────────────────────

function splitRow(line) {
  let text = line.trim();
  if (text.startsWith('|')) text = text.slice(1);
  if (text.endsWith('|')) text = text.slice(0, -1);
  return text.split('|').map((cell) => cell.trim());
}

function isTableSeparator(line) {
  const text = line.trim();
  if (!text.startsWith('|')) return false;
  const cells = splitRow(text);
  return cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/.test(cell));
}

function renderTable(headerCells, bodyRows) {
  const head = `<thead><tr>${headerCells.map((cell) => `<th>${inline(cell)}</th>`).join('')}</tr></thead>`;
  const rows = bodyRows
    .map((row) => `<tr>${row.map((cell) => `<td>${inline(cell)}</td>`).join('')}</tr>`)
    .join('');
  return `<div class="tableWrap"><table>${head}<tbody>${rows}</tbody></table></div>`;
}

// 支援縮排巢狀清單（本報告的合規段落有子項目）
function renderList(items) {
  let index = 0;

  function build(baseIndent, ordered) {
    const tag = ordered ? 'ol' : 'ul';
    let out = `<${tag}>`;
    while (index < items.length) {
      const item = items[index];
      if (item.indent < baseIndent) break;
      if (item.indent > baseIndent) {
        out += build(item.indent, item.ordered);
        continue;
      }
      if (item.ordered !== ordered) break;
      index += 1;
      out += `<li>${inline(item.text)}`;
      if (index < items.length && items[index].indent > baseIndent) {
        out += build(items[index].indent, items[index].ordered);
      }
      out += '</li>';
    }
    out += `</${tag}>`;
    return out;
  }

  let html = '';
  while (index < items.length) {
    html += build(items[index].indent, items[index].ordered);
  }
  return html;
}

function convertMarkdown(markdown) {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const chunks = [];
  const toc = [];
  let cursor = 0;

  const listRe = /^(\s*)([-*+]|\d+\.)\s+(.*)$/;

  while (cursor < lines.length) {
    const line = lines[cursor];

    if (!line.trim()) {
      cursor += 1;
      continue;
    }

    // 程式碼區塊
    if (line.trim().startsWith('```')) {
      cursor += 1;
      const codeLines = [];
      while (cursor < lines.length && !lines[cursor].trim().startsWith('```')) {
        codeLines.push(lines[cursor]);
        cursor += 1;
      }
      if (cursor < lines.length) cursor += 1;
      chunks.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
      continue;
    }

    // 分隔線
    if (/^---\s*$/.test(line.trim())) {
      chunks.push('<hr>');
      cursor += 1;
      continue;
    }

    // 標題
    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      const level = heading[1].length;
      const rawText = heading[2].trim();
      if (level === 2) {
        const id = `sec-${toc.length + 1}`;
        toc.push({ id, text: plainText(rawText) });
        chunks.push(`<h2 id="${id}">${inline(rawText)}</h2>`);
      } else {
        chunks.push(`<h${level}>${inline(rawText)}</h${level}>`);
      }
      cursor += 1;
      continue;
    }

    // 表格
    if (line.trim().startsWith('|') && cursor + 1 < lines.length && isTableSeparator(lines[cursor + 1])) {
      const header = splitRow(line);
      cursor += 2;
      const rows = [];
      while (cursor < lines.length && lines[cursor].trim().startsWith('|')) {
        const cells = splitRow(lines[cursor]);
        if (cells.some((cell) => cell.length > 0)) rows.push(cells);
        cursor += 1;
      }
      chunks.push(renderTable(header, rows));
      continue;
    }

    // 引用區塊
    if (/^>\s?/.test(line)) {
      const quoteLines = [];
      while (cursor < lines.length && /^>\s?/.test(lines[cursor])) {
        quoteLines.push(inline(lines[cursor].replace(/^>\s?/, '')));
        cursor += 1;
      }
      chunks.push(`<blockquote><p>${quoteLines.join('<br>')}</p></blockquote>`);
      continue;
    }

    // 清單（含縮排巢狀）
    if (listRe.test(line)) {
      const items = [];
      while (cursor < lines.length && listRe.test(lines[cursor])) {
        const hit = lines[cursor].match(listRe);
        const indent = hit[1].replace(/\t/g, '  ').length;
        const ordered = /\d+\./.test(hit[2]);
        items.push({ indent, ordered, text: hit[3].trim() });
        cursor += 1;
      }
      chunks.push(renderList(items));
      continue;
    }

    // 段落（連續非空且不是區塊起始的行）
    const paragraph = [];
    while (cursor < lines.length) {
      const current = lines[cursor];
      if (
        !current.trim() ||
        /^(#{1,4})\s+/.test(current) ||
        /^---\s*$/.test(current.trim()) ||
        /^>\s?/.test(current) ||
        current.trim().startsWith('|') ||
        current.trim().startsWith('```') ||
        listRe.test(current)
      ) {
        break;
      }
      paragraph.push(current.trim());
      cursor += 1;
    }
    chunks.push(`<p>${inline(paragraph.join(' '))}</p>`);
  }

  return { html: chunks.join('\n'), toc };
}

// ── 頁面組裝 ─────────────────────────────────────────────

const CSS = `
:root{--paper:#eceded;--panel:#f5f6f5;--side:#e4e6e3;--ink:#191d21;--seal:#8a3324;--seal-2:#c56a4e;--ok:#3d6b4f;--line:#d7d9d5}
*{box-sizing:border-box}
html{scroll-behavior:smooth}
body{margin:0;background:var(--paper);color:var(--ink);font:14px/1.7 "Microsoft YaHei","PingFang SC","Noto Sans CJK SC",sans-serif}
.wrap{max-width:1600px;margin:0 auto;padding:28px 32px 64px}
header{display:flex;gap:24px;align-items:flex-start;justify-content:space-between;border-bottom:2px solid var(--seal);padding-bottom:18px}
.eyebrow{font-size:12px;letter-spacing:1.5px;color:var(--seal);margin-bottom:8px}
h1{margin:0;font:600 30px/1.25 "Songti SC","SimSun",serif}
h2{margin:42px 0 14px;font:600 22px/1.3 "Songti SC","SimSun",serif;border-left:5px solid var(--seal);padding-left:12px}
h3{margin:26px 0 10px;font:600 17px/1.4 "Songti SC","SimSun",serif}
h4{margin:22px 0 8px;font:600 15px/1.4 "Songti SC","SimSun",serif;background:var(--side);border-left:3px solid var(--seal);border-radius:0 6px 6px 0;padding:7px 10px}
p{margin:10px 0}
.meta{display:flex;flex-wrap:wrap;gap:6px 14px;margin-top:10px;color:#5d625e;font-size:12px}
.metaItem b{color:var(--ink);font-weight:600;margin-right:6px}
.hero{margin:0;flex:0 0 360px;max-width:360px;background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:10px;text-align:center}
.hero img{display:block;max-width:100%;max-height:210px;margin:0 auto;object-fit:contain}
.hero figcaption{margin-top:6px;font-size:11px;color:#7b807c}
.kpis{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:12px;margin:18px 0 10px}
.kpi{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:12px 14px}
.kpi b{display:block;font:600 26px/1.2 "Songti SC","SimSun",serif;color:var(--seal)}
.kpi span{font-size:12px;color:#5d625e}
.toc{display:flex;flex-wrap:wrap;gap:8px;background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:10px 12px;margin:0 0 8px}
.toc a{display:inline-block;font-size:12px;color:var(--ink);text-decoration:none;background:#fff;border:1px solid var(--line);border-radius:999px;padding:3px 11px}
.toc a:hover{border-color:var(--seal);color:var(--seal)}
.tableWrap{overflow-x:auto;border-radius:10px;margin:12px 0;border:1px solid var(--line)}
table{width:100%;border-collapse:collapse;background:var(--panel);font-size:13px}
th,td{text-align:left;padding:9px 10px;border-bottom:1px solid var(--line);vertical-align:top}
th{background:var(--side);font-size:12px;color:#4f5450;white-space:nowrap}
tr:last-child td{border-bottom:0}
blockquote{margin:14px 0;padding:10px 14px;border-left:4px solid var(--seal-2);background:#f9f4f1;color:#4a403c;border-radius:0 8px 8px 0}
blockquote p{margin:4px 0}
code{font-family:Consolas,"Courier New",monospace;font-size:12px;background:#fff;border:1px solid var(--line);border-radius:4px;padding:1px 5px}
pre{background:#fff;border:1px solid var(--line);border-radius:8px;padding:12px;overflow-x:auto}
pre code{border:0;padding:0;background:transparent}
ul,ol{margin:8px 0;padding-left:22px}
li{margin:3px 0}
hr{border:0;border-top:1px solid var(--line);margin:26px 0}
a{color:var(--seal)}
strong{font-weight:600}
footer{margin-top:44px;border-top:1px solid var(--line);padding-top:14px;color:#6b706c;font-size:12px;display:flex;flex-wrap:wrap;justify-content:space-between;gap:12px}
@media(max-width:1100px){.kpis{grid-template-columns:repeat(4,minmax(0,1fr))}header{flex-direction:column}.hero{max-width:100%;flex-basis:auto}}
@media(max-width:640px){.wrap{padding:18px}.kpis{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media print{body{background:#fff}.wrap{max-width:none;padding:0}.toc{display:none}h2,h3,h4{break-after:avoid}table,blockquote{break-inside:avoid}}
`.trim();

function buildHtml({ title, meta, markdown, imageRel }) {
  const { html, toc } = convertMarkdown(markdown);
  const kpis = computeKpis(markdown);

  const metaHtml = meta
    .map((item) => `<span class="metaItem"><b>${escapeHtml(item.key)}</b>${inline(item.value)}</span>`)
    .join('');

  const kpiHtml = kpis
    .map((item) => `<div class="kpi"><b>${item.value}</b><span>${escapeHtml(item.label)}</span></div>`)
    .join('');

  const tocHtml = toc
    .map((item) => `<a href="#${item.id}">${escapeHtml(item.text)}</a>`)
    .join('');

  const heroHtml = imageRel
    ? `<figure class="hero"><img src="${escapeHtml(imageRel)}" alt="產品參考圖"><figcaption>產品參考圖</figcaption></figure>`
    : '';

  const today = new Date().toISOString().slice(0, 10);

  return `<!doctype html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · T-001 產品分解報告</title>
<style>
${CSS}
</style>
</head>
<body>
<div class="wrap">
<header>
  <div>
    <div class="eyebrow">T-001 產品分解報告 · Product Decomposition</div>
    <h1>${escapeHtml(title)}</h1>
    <div class="meta">${metaHtml}</div>
  </div>
  ${heroHtml}
</header>

<div class="kpis">${kpiHtml}</div>
<nav class="toc">${tocHtml}</nav>

<main>
${html}
</main>

<footer>
  <span>P-productAnalysis · 生成日期 ${today}</span>
  <span>由 productDecomposition.md 渲染；離線單檔，可 Cmd+F 搜尋或列印。</span>
</footer>
</div>
</body>
</html>
`;
}

// ── 入口 ─────────────────────────────────────────────────

function printHelp() {
  console.log(
    [
      'P-productAnalysis 報告渲染器',
      '',
      '用法：',
      '  node renderReport.mjs <資料夾或 productDecomposition.md>',
      '       [--out <輸出路徑>] [--image <產品圖路徑>]',
      '',
      '說明：',
      '  - 傳入資料夾時，自動尋找 productDecomposition.md（或最高版本 V2、V3…）。',
      '  - 不帶 --out 時，輸出到 Markdown 同目錄：主檔為 productReport.html，V2／V3 對應 productReportV2.html、productReportV3.html。',
      '  - 帶 --image 時，會複製圖片到 <輸出目錄>/assets/productImage.<ext> 並顯示於頁首。',
    ].join('\n')
  );
}

function pickMarkdown(inputPath) {
  const absolute = resolve(inputPath);
  if (!existsSync(absolute)) fail(`找不到輸入：${absolute}`);
  const stats = statSync(absolute);
  if (!stats.isDirectory()) return absolute;

  const base = join(absolute, 'productDecomposition.md');
  if (existsSync(base)) return base;

  // 尋找 V2、V3…最高版本
  const candidates = readdirSync(absolute)
    .map((name) => {
      const hit = name.match(/^productDecompositionV(\d+)\.md$/);
      return hit ? { name, version: Number(hit[1]) } : null;
    })
    .filter(Boolean)
    .sort((a, b) => b.version - a.version);

  if (candidates.length > 0) return join(absolute, candidates[0].name);
  fail(`資料夾內找不到 productDecomposition.md：${absolute}`);
}

function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes('-h') || args.includes('--help')) {
    printHelp();
    process.exit(args.length === 0 ? 1 : 0);
  }

  let input = '';
  let outOption = '';
  let imageOption = '';

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--out') {
      outOption = args[i + 1] || '';
      i += 1;
    } else if (arg === '--image') {
      imageOption = args[i + 1] || '';
      i += 1;
    } else if (!arg.startsWith('--')) {
      input = arg;
    } else {
      fail(`未知參數：${arg}`);
    }
  }

  if (!input) fail('請提供資料夾或 Markdown 路徑。');
  const mdPath = pickMarkdown(input);
  const mdDir = dirname(mdPath);
  // 版本號對應：productDecomposition.md → productReport.html；V2 → productReportV2.html
  const versionHit = basename(mdPath).match(/^productDecompositionV(\d+)\.md$/);
  const defaultOutName = versionHit ? `productReportV${versionHit[1]}.html` : 'productReport.html';
  const outPath = outOption ? resolve(outOption) : join(mdDir, defaultOutName);

  mkdirSync(dirname(outPath), { recursive: true });

  let imageRel = '';
  if (imageOption) {
    const imageSource = resolve(imageOption);
    if (!existsSync(imageSource)) fail(`找不到產品圖：${imageSource}`);
    const ext = extname(imageSource).toLowerCase() || '.png';
    const assetDir = join(dirname(outPath), 'assets');
    mkdirSync(assetDir, { recursive: true });
    const assetName = `productImage${ext}`;
    copyFileSync(imageSource, join(assetDir, assetName));
    imageRel = `assets/${assetName}`;
  }

  const raw = readFileSync(mdPath, 'utf8');
  const { title, meta, markdown } = splitHeader(raw);
  const html = buildHtml({ title, meta, markdown, imageRel });
  writeFileSync(outPath, html, 'utf8');

  const stat = statSync(outPath);
  console.log(`已生成 HTML 報告：${outPath}`);
  console.log(`大小：${(stat.size / 1024).toFixed(1)} KB`);
  if (imageRel) console.log(`產品圖：${join(dirname(outPath), imageRel)}`);
}

main();
