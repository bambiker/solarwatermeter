// Marks every Hebrew string in the site's JavaScript as translatable: 'שלום' → $t`שלום`, `שלום ${x}` → $t`שלום ${x}`.
// Run once per file after editing (idempotent):  node tools/i18n_mark.cjs family.js index.html contact.html
// With --keys, prints the translation keys (template parts joined by {0}, {1}…) with a line of context, as JSON.
const fs = require('fs');
const acorn = require('/opt/node-tools/node_modules/acorn');
const walk = require('/opt/node-tools/node_modules/acorn-walk');
const HE = /[֐-׿]/;
const keyOf = (quasis) => quasis.map((q, i) => (i ? '{' + (i - 1) + '}' : '') + q.value.cooked).join('');
const esc = (s) => s.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${');

function mark(src, offset, keys, file) {
  const ast = acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'script', allowReturnOutsideFunction: true });
  const edits = [];
  const lineAt = (pos) => { const a = src.lastIndexOf('\n', pos) + 1, b = src.indexOf('\n', pos); return src.slice(a, b < 0 ? undefined : b).trim().slice(0, 200); };
  walk.fullAncestor(ast, (node, _s, anc) => {
    const parent = anc[anc.length - 2];
    if (node.type === 'TemplateLiteral') {
      if (!node.quasis.some(q => HE.test(q.value.cooked))) return;
      if (parent && parent.type === 'TaggedTemplateExpression') { // already marked
        if (parent.tag.type === 'Identifier' && parent.tag.name === '$t') keys.push({ key: keyOf(node.quasis), ctx: lineAt(node.start), file });
        return;
      }
      edits.push([node.start, node.start, '$t']);
      keys.push({ key: keyOf(node.quasis), ctx: lineAt(node.start), file });
    } else if (node.type === 'Literal' && typeof node.value === 'string' && HE.test(node.value)) {
      if (parent && parent.type === 'Property' && parent.key === node && !parent.computed) return; // an object key
      if (parent && (parent.type === 'ImportDeclaration' || parent.type === 'ExpressionStatement')) return;
      edits.push([node.start, node.end, '$t`' + esc(node.value) + '`']);
      keys.push({ key: node.value, ctx: lineAt(node.start), file });
    }
  });
  edits.sort((a, b) => b[0] - a[0]);
  for (const [s, e, txt] of edits) src = src.slice(0, s) + txt + src.slice(e);
  return { src, n: edits.length };
}

const files = process.argv.slice(2).filter(f => !f.startsWith('--'));
const onlyKeys = process.argv.includes('--keys');
const keys = [];
for (const f of files) {
  let text = fs.readFileSync(f, 'utf8'), total = 0;
  if (f.endsWith('.js')) { const r = mark(text, 0, keys, f); text = r.src; total = r.n; }
  else text = text.replace(/(<script(?![^>]*\bsrc=)(?![^>]*application\/ld\+json)[^>]*>)([\s\S]*?)(<\/script>)/g, (m, a, body, c) => {
    if (!HE.test(body)) return m;
    const r = mark(body, 0, keys, f); total += r.n; return a + r.src + c;
  });
  if (!onlyKeys) { fs.writeFileSync(f, text); console.error(`${f}: marked ${total}`); }
}
if (onlyKeys) process.stdout.write(JSON.stringify(keys, null, 1));
