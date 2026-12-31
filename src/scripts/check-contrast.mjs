// WCAG contrast checker for the 2 templates (xuan:light and ye:dark).
// Usage: node scripts/check-contrast.mjs
// Exit code: 0 only if every check meets its threshold OR is an explicitly
// whitelisted known low-contrast pair (printed with its detail, never silent).
import { evaluateContrast, KNOWN_LOW_WHITELIST } from '../src/themes/contrast.ts';

const report = evaluateContrast();
const byVariantPair = new Map(report.checks.map((c) => [`${c.variant}|${c.pair}`, c]));

const cols = [
  ['ink/paper', 'ink/ppr'],
  ['muted/paper', 'muted'],
  ['tag/paper', 'tag'],
  ['sealDeep/paper', 'sealD'],
  ['oldInk/paper', 'oldInk'],
  ['faint/paper', 'faint'],
  ['sealWhite/seal', 'sealW'],
  ['onFrame/frame1', 'onF/f1'],
  ['jade/paper', 'jade'],
  ['ink/mark', 'ink/mk'],
  ['badgeInk/badgeBg', 'badge'],
  ['ink/paper2', 'ink/p2'],
  ['muted/paper2', 'mut/p2'],
  ['barOn/bar1', 'barOn'],
  ['barMuted/bar1', 'barMut'],
  ['barFaint/bar1', 'barFnt'],
];

console.log('xin-lock-lite contrast report — 2 templates: xuan:light + ye:dark');
console.log('Legend: number = ratio; leading X = unexpected FAIL, ! = known-low whitelisted, blank = pass.');
console.log('Documented relaxed thresholds: faint/paper ≥ 3.8, oldInk/paper ≥ 4.0; all other body/chrome pairs ≥ 4.5.');
console.log('');
const header = ['variant'.padEnd(16), ...cols.map(([, h]) => h.padStart(7))].join(' ');
console.log(header);
console.log('-'.repeat(header.length));
for (const v of report.variantKeys) {
  const cells = cols.map(([pair]) => {
    const c = byVariantPair.get(`${v}|${pair}`);
    if (!c) return '      -';
    const mark = c.passed ? ' ' : c.whitelisted ? '!' : 'X';
    return (mark + c.ratio.toFixed(2)).padStart(7);
  });
  console.log([v.padEnd(16), ...cells].join(' '));
}

const total = report.checks.length;
const passed = report.checks.filter((c) => c.passed).length;
console.log('');
console.log(`Checks: ${total}; passed: ${passed}; known-low whitelisted: ${report.whitelistedLows.length}; unexpected failures: ${report.unexpectedFailures.length}.`);
console.log('Per-variant min 字色/paper:');
for (const v of report.variantKeys) {
  const inkChecks = report.checks.filter((c) => c.variant === v && /^ink[1-4]\/paper$/.test(c.pair));
  const min = Math.min(...inkChecks.map((c) => c.ratio));
  console.log(`  ${v.padEnd(16)} min inks/paper ${min.toFixed(2)}`);
}

if (report.whitelistedLows.length) {
  console.log('');
  console.log('KNOWN-LOW (whitelisted, NOT silently ignored):');
  console.log(`Whitelist rules: ${KNOWN_LOW_WHITELIST.length}`);
  for (const c of report.whitelistedLows) {
    console.log(`  [KNOWN-LOW] ${c.variant} ${c.pair}: ${c.ratio.toFixed(2)} < ${c.threshold.toFixed(1)} (fg ${c.fg} on ${c.bg}) — ${c.note}`);
  }
}

if (report.unexpectedFailures.length) {
  console.log('');
  console.log('UNEXPECTED FAILURES (below threshold, not whitelisted):');
  for (const c of report.unexpectedFailures) {
    console.log(`  [FAIL] ${c.variant} ${c.pair}: ${c.ratio.toFixed(2)} < ${c.threshold.toFixed(1)} (fg ${c.fg} on ${c.bg})${c.note ? ' — ' + c.note : ''}`);
  }
  process.exitCode = 1;
} else {
  console.log('');
  console.log('RESULT: PASS — no unexpected contrast failures.');
}
