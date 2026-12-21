#!/usr/bin/env node
// Generates two large PPTX decks (slides with images) for trying out slow conversions.
//   node scripts/make-samples.mjs [slides] [imageSize]
// Needs only Node and pandoc. Output: samples/deck-a.pptx and samples/deck-b.pptx.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { noisyPng } from './png.mjs';

const slides = Number(process.argv[2] ?? 300);
const size = Number(process.argv[3] ?? 900); // images are size x (size * 0.7) pixels
const imagesPerDeck = 8;
const outDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'samples');

const LOREM =
  'Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore';

function deckMarkdown(title, count, images) {
  const lines = ['---', `title: ${title}`, '---', ''];
  for (let i = 1; i <= count; i++) {
    if ((i - 1) % 25 === 0) lines.push(`# Part ${(i - 1) / 25 + 1}`, '');
    lines.push(`## Slide ${i}`, '', `![](${images[i % images.length]})`, '');
    lines.push(`- ${LOREM} (${i}.1)`, `- ${LOREM} (${i}.2)`, `- ${LOREM} (${i}.3)`, '');
  }
  return lines.join('\n');
}

mkdirSync(outDir, { recursive: true });
const work = mkdtempSync(path.join(tmpdir(), 'castdoc-samples-'));
try {
  const decks = [
    { file: 'deck-a.pptx', title: 'Sample deck A', seed: 1000 },
    { file: 'deck-b.pptx', title: 'Sample deck B', seed: 2000 },
  ];
  for (const deck of decks) {
    const images = [];
    for (let n = 0; n < imagesPerDeck; n++) {
      const name = `${deck.file}-img${n}.png`;
      writeFileSync(path.join(work, name), noisyPng(size, Math.round(size * 0.7), deck.seed + n));
      images.push(name);
    }
    const md = `${deck.file}.md`;
    writeFileSync(path.join(work, md), deckMarkdown(deck.title, slides, images));

    const out = path.join(outDir, deck.file);
    const run = spawnSync('pandoc', [md, '-o', out, '--slide-level=2'], {
      cwd: work,
      encoding: 'utf8',
    });
    if (run.error || run.status !== 0) {
      console.error(run.error?.code === 'ENOENT' ? 'pandoc is not installed' : run.stderr);
      process.exit(1);
    }
    console.log(
      `${path.relative(process.cwd(), out)}  ${(statSync(out).size / 1048576).toFixed(1)} MB, ${slides} slides`,
    );
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
