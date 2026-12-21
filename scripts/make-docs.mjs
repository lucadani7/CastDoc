#!/usr/bin/env node
// Generates Word documents of growing size (headings, tables, images) for trying out
// conversions that finish at different times.
//   node scripts/make-docs.mjs [count] [sectionsPerStep]
// Needs only Node and pandoc. Output: samples/report-01.docx, report-02.docx, ...
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { noisyPng } from './png.mjs';

const count = Number(process.argv[2] ?? 10);
const outDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'samples');
// report n has n * sectionsPerStep sections, so the last report is `count` times the size of the first
const SECTIONS_PER_STEP = Number(process.argv[3] ?? 15);

const PARAGRAPHS = [
  'Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat.',
  'Duis aute irure dolor in reprehenderit in voluptate velit esse cillum dolore eu fugiat nulla pariatur. Excepteur sint occaecat cupidatat non proident, sunt in culpa qui officia deserunt mollit anim id est laborum.',
  'Sed ut perspiciatis unde omnis iste natus error sit voluptatem accusantium doloremque laudantium, totam rem aperiam, eaque ipsa quae ab illo inventore veritatis et quasi architecto beatae vitae dicta sunt explicabo.',
];

function reportMarkdown(n, images) {
  const sections = n * SECTIONS_PER_STEP;
  const lines = [
    '---',
    `title: Sample report ${String(n).padStart(2, '0')}`,
    'author: CastDoc',
    '---',
    '',
  ];
  for (let s = 1; s <= sections; s++) {
    lines.push(`# Section ${s}`, '');
    lines.push(PARAGRAPHS[s % 3], '', PARAGRAPHS[(s + 1) % 3], '');
    lines.push('- first point', '- second point', '- third point', '');
    if (s % 3 === 0) {
      lines.push('| Item | Q1 | Q2 | Q3 |', '|------|----|----|----|');
      for (let r = 1; r <= 4; r++) {
        lines.push(`| Row ${r} | ${s * r} | ${s + r * 7} | ${s * r + 3} |`);
      }
      lines.push('');
    }
    if (s % 5 === 0) lines.push(`![Figure ${s}](${images[(s / 5 - 1) % images.length]})`, '');
  }
  return lines.join('\n');
}

mkdirSync(outDir, { recursive: true });
const work = mkdtempSync(path.join(tmpdir(), 'castdoc-docs-'));
try {
  for (let n = 1; n <= count; n++) {
    // report n gets n images of its own, so file size grows along with page count
    const images = Array.from({ length: n }, (_, i) => {
      const name = `figure-${n}-${i}.png`;
      writeFileSync(path.join(work, name), noisyPng(700, 450, n * 100 + i));
      return name;
    });
    const md = `report-${n}.md`;
    writeFileSync(path.join(work, md), reportMarkdown(n, images));
    const out = path.join(outDir, `report-${String(n).padStart(2, '0')}.docx`);
    const run = spawnSync('pandoc', [md, '-o', out], { cwd: work, encoding: 'utf8' });
    if (run.error || run.status !== 0) {
      console.error(run.error?.code === 'ENOENT' ? 'pandoc is not installed' : run.stderr);
      process.exit(1);
    }
    const mb = (statSync(out).size / 1048576).toFixed(1);
    console.log(
      `${path.relative(process.cwd(), out)}  ${mb} MB, ${n * SECTIONS_PER_STEP} sections`,
    );
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
