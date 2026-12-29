// 静态核对相对 import 的具名导出是否存在（node --check 查不出跨文件缺失）
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname, normalize } from 'node:path';
const files = [];
(function walk(d) { for (const e of readdirSync(d, { withFileTypes: true })) { if (e.name === '.git' || e.name === 'node_modules' || e.name === '.workbuddy') continue; const p = join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith('.js') || e.name.endsWith('.mjs')) files.push(p); } })('.');
const exportsOf = new Map();
for (const f of files) {
  const s = readFileSync(f, 'utf8'); const names = new Set();
  for (const m of s.matchAll(/export\s+(?:async\s+)?(?:function|const|let|class)\s+(\w+)/g)) names.add(m[1]);
  for (const m of s.matchAll(/export\s*\{([^}]*)\}/g)) for (const n of m[1].split(',')) { const t = n.trim().split(' as ').pop().trim(); if (t) names.add(t); }
  exportsOf.set(normalize(f), names);
}
let bad = 0;
for (const f of files) {
  const s = readFileSync(f, 'utf8');
  for (const m of s.matchAll(/import\s*\{([^}]*)\}\s*from\s*'([^']+)'/g)) {
    if (!m[2].startsWith('.')) continue;
    const target = normalize(join(dirname(f), m[2]));
    if (!exportsOf.has(target)) { console.error('缺文件', f, m[2]); bad++; continue; }
    for (const n of m[1].split(',')) { const t = n.trim().split(' as ')[0].trim(); if (t && !exportsOf.get(target).has(t)) { console.error('缺导出', f, '->', m[2], t); bad++; } }
  }
}
if (bad) process.exit(1);
console.log('imports ok');
