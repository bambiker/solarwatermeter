#!/usr/bin/env python3
"""Checks a translation file against i18n/source.json:  python3 tools/check_i18n.py en
Every key present and translated; the same {0}, {1}… placeholders; the same HTML tags (only the human
text may change – including aria-label, title, alt, placeholder and data-who2 values); no Hebrew left; leading and
trailing spaces kept (they glue fragments together)."""
import json
import re
import sys
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
HE = re.compile(r'[֐-׿]')
TAG = re.compile(r'<\s*/?\s*[a-zA-Z][^<>]*>')
TEXT_ATTR = re.compile(r'''\s(aria-label|title|alt|placeholder|label|data-who2)\s*=\s*("[^"]*"|'[^']*')''')


def tags(s):
    return [re.sub(r'\s+', ' ', TEXT_ATTR.sub(r' \1=…', t)).replace('/>', '>').replace(' >', '>') for t in TAG.findall(s)]


def check(lang):
    src = [x['key'] for x in json.loads((ROOT / 'i18n/source.json').read_text(encoding='utf-8'))]
    tr = json.loads((ROOT / 'i18n' / f'{lang}.json').read_text(encoding='utf-8'))
    problems = []
    for k in src:
        v = tr.get(k)
        if not v:
            problems.append(('missing', k, ''))
            continue
        if Counter(re.findall(r'\{\d+\}', k)) != Counter(re.findall(r'\{\d+\}', v)):
            problems.append(('placeholders differ', k, v))
        if tags(k) != tags(v):
            problems.append(('HTML tags differ', k, v))
        if HE.search(v):
            problems.append(('Hebrew left', k, v))
        if lang != 'zh' and (k[:1].isspace() != v[:1].isspace() or k[-1:].isspace() != v[-1:].isspace()):  # Chinese has no spaces between words
            problems.append(('leading/trailing space differs', k, v))
    extra = [k for k in tr if k not in set(src)]
    for kind, k, v in problems:
        print(f'{kind}:\n  key: {k[:300]!r}\n  got: {v[:300]!r}')
    print(f'{lang}: {len(src) - len([p for p in problems if p[0] == "missing"])}/{len(src)} present, {len(problems)} problems, {len(extra)} unknown keys')
    return not problems


if __name__ == '__main__':
    sys.exit(0 if all([check(l) for l in sys.argv[1:]]) else 1)
