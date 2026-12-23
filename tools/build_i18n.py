#!/usr/bin/env python3
"""The site in other languages. Hebrew is the source; each language is a dictionary i18n/<lang>.json
(Hebrew text → translation) and a folder <lang>/ with the pages, built from the Hebrew ones.

  python3 tools/build_i18n.py extract   # i18n/source.json: every text to translate, with context
  python3 tools/build_i18n.py build     # i18n/<lang>.js and <lang>/*.html for every i18n/<lang>.json

Texts in the JavaScript are marked $t`…` (tools/i18n_mark.cjs); in the pages, every element that holds Hebrew
with only inline markup inside is one text (its inner HTML), plus Hebrew attributes and the JSON-LD strings.
Missing translations stay in Hebrew, so a page never breaks – `build` reports how many are missing.
"""
import json
from datetime import date
import re
import subprocess
import sys
from pathlib import Path

from bs4 import BeautifulSoup, NavigableString, Comment

sys.path.insert(0, str(Path(__file__).resolve().parent))
from build_faq_ld import rebuild as rebuild_faq_ld  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
SITE = 'https://bambiker.github.io/solarwatermeter/'
PAGES = ['index.html', 'faq.html', 'contact.html']
JS = ['family.js', 'index.html', 'contact.html']
HE = re.compile(r'[֐-׿]')
LANGS = ['he', 'en', 'ar', 'ru', 'el', 'tr', 'de', 'es', 'pt', 'fr', 'it', 'zh', 'hi']
RTL = {'he', 'ar'}
HTML_LANG = {'zh': 'zh-Hans', 'pt': 'pt-BR'}
INLINE = {'a', 'b', 'strong', 'i', 'em', 'span', 'br', 'small', 'code', 'sup', 'sub', 'img', 'abbr', 'kbd', 'mark', 'u', 's', 'wbr', 'time', 'bdi', 'bdo'}
ATTRS = ['alt', 'title', 'aria-label', 'placeholder', 'content', 'label']
VERSION = '20270110a'


def soup(path):
    return BeautifulSoup(path.read_text(encoding='utf-8'), 'html.parser')


def pure_inline(el):
    return all(isinstance(c, NavigableString) or (c.name in INLINE and pure_inline(c)) for c in el.children)


def units(el, out):
    """(kind, node, key) for every text to translate under el."""
    for c in list(el.children):
        if isinstance(c, Comment):
            continue
        if isinstance(c, NavigableString):
            if HE.search(c) and el.name not in ('script', 'style'):
                out.append(('text', c, c.strip()))
            continue
        if c.name == 'style' or (c.name == 'nav' and 'langs' in c.get('class', [])):  # language names stay as they are
            continue
        if c.name == 'script':
            if c.get('type') == 'application/ld+json' and HE.search(c.string or '') and 'FAQPage' not in (c.string or ''):
                out.append(('ld', c, None))
            continue
        for a in ATTRS:
            if c.has_attr(a) and isinstance(c[a], str) and HE.search(c[a]):
                out.append(('attr', (c, a), c[a].strip()))
        if c.name not in INLINE and pure_inline(c) and HE.search(c.get_text()):
            out.append(('html', c, c.decode_contents().strip()))
        else:
            units(c, out)
    return out


def ld_strings(obj, out):
    if isinstance(obj, str):
        if HE.search(obj):
            out.append(obj)
    elif isinstance(obj, list):
        for x in obj:
            ld_strings(x, out)
    elif isinstance(obj, dict):
        for x in obj.values():
            ld_strings(x, out)
    return out


def page_keys(name):
    keys = []
    for kind, node, key in units(soup(ROOT / name), []):
        if kind == 'ld':
            keys += [(k, 'JSON-LD on ' + name) for k in ld_strings(json.loads(node.string), [])]
        else:
            ctx = f'{name}: <{node[0].name} {node[1]}>' if kind == 'attr' else f'{name}: <{node.name if kind == "html" else node.parent.name}>'
            keys.append((key, ctx))
    return keys


def manifest_keys():
    m = json.loads((ROOT / 'manifest.webmanifest').read_text(encoding='utf-8'))
    return [(m[k], 'app manifest ' + k) for k in ('name', 'short_name', 'description')]


def extract():
    out = subprocess.run(['node', str(ROOT / 'tools/i18n_mark.cjs'), '--keys', *JS], cwd=ROOT, capture_output=True, text=True, check=True).stdout
    seen = {}
    for k in json.loads(out):
        seen.setdefault(k['key'], f"{k['file']}: {k['ctx']}")
    for name in PAGES:
        for k, ctx in page_keys(name):
            seen.setdefault(k, ctx)
    for k, ctx in manifest_keys():
        seen.setdefault(k, ctx)
    (ROOT / 'i18n').mkdir(exist_ok=True)
    (ROOT / 'i18n/source.json').write_text(json.dumps([{'key': k, 'ctx': c} for k, c in seen.items()], ensure_ascii=False, indent=1) + '\n', encoding='utf-8')
    print(f'{len(seen)} texts, {sum(len(k) for k in seen)} characters')


def local(url):
    """A link as seen from a language folder: the translated pages stay there, everything else is one up."""
    if not url or re.match(r'^(https?:|//|#|mailto:|data:|javascript:|tel:)', url):
        return url
    base = re.split(r'[?#]', url)[0]
    if base in ('', './', 'index.html', 'manifest.webmanifest') + tuple(PAGES):
        return url
    return '../' + url


# Google matches hreflang to the searcher's language (and region, when the tag has one): Portuguese and Chinese
# get a plain tag too, so Mozambique, Portugal or Taiwan don't fall through to the default page
EXTRA_HREFLANG = {'pt': ['pt'], 'zh': ['zh']}


def page_url(lang, name):
    return f'{SITE}{"" if lang == "he" else lang + "/"}{"" if name == "index.html" else name}'


def versions(name):
    """(hreflang, address) of a page in every language."""
    v = [(tag, page_url(l, name)) for l in LANGS for tag in [HTML_LANG.get(l, l)] + EXTRA_HREFLANG.get(l, [])]
    return v + [('x-default', page_url('en', name))]  # a search in a language the site doesn't have gets English


def alternates(name):
    return '\n'.join(f'<link rel="alternate" hreflang="{tag}" href="{url}">' for tag, url in versions(name))


# Real links to every language: the picker at the top is a menu, which search engines don't open, so without these
# they only ever found the Hebrew pages
NAMES = dict(re.findall(r"(\w\w): '([^']+)'", (ROOT / 'i18n.js').read_text(encoding='utf-8').split('const LANGS = {')[1].split('}')[0]))


def lang_links(name):
    links = ' · '.join(f'<a href="{page_url(l, name)}" hreflang="{HTML_LANG.get(l, l)}" lang="{HTML_LANG.get(l, l)}">{NAMES[l]}</a>' for l in LANGS)
    return f'<nav class="langs" data-pane="today" aria-label="Languages" style="margin-top:10px;font-size:.85rem;line-height:2"><details><summary style="cursor:pointer">🌐 Languages</summary>{links}</details></nav>\n'


def add_alternates(html, name):
    html = re.sub(r'<link rel="alternate" hreflang="[^"]*" href="[^"]*">\n', '', html)
    html = re.sub(r'<nav class="langs".*?</nav>\n', '', html, flags=re.S)
    html = html.replace('</main>', lang_links(name) + '</main>', 1)
    return html.replace('</head>', alternates(name) + '\n</head>', 1)


def build_page(name, lang, D, missing):
    s = soup(ROOT / name)
    for el in s.select('nav.langs'):  # add_alternates puts this page's own in
        el.decompose()
    tr = lambda k: D.get(k) if D.get(k) else (missing.add(k) or k)
    for kind, node, key in units(s, []):
        if kind == 'text':
            node.replace_with(node.replace(key, tr(key)))
        elif kind == 'attr':
            el, a = node
            el[a] = tr(key)
        elif kind == 'html':
            node.clear()
            node.append(BeautifulSoup(tr(key), 'html.parser'))
        elif kind == 'ld':
            data = json.loads(node.string)
            def walk(o):
                if isinstance(o, str):
                    return tr(o) if HE.search(o) else o
                if isinstance(o, list):
                    return [walk(x) for x in o]
                if isinstance(o, dict):
                    return {k: walk(v) for k, v in o.items()}
                return o
            node.string = '\n' + json.dumps(walk(data), ensure_ascii=False, indent=1) + '\n'
    s.html['lang'] = HTML_LANG.get(lang, lang)
    s.html['dir'] = 'rtl' if lang in RTL else 'ltr'
    for el in s.find_all(['a', 'link', 'img', 'script']):
        for a in ('href', 'src'):
            if el.has_attr(a) and not (el.name == 'link' and el.get('rel') in (['canonical'], ['alternate'])):
                el[a] = local(el[a])
    path = '' if name == 'index.html' else name
    for el in s.find_all('link', rel='canonical'):
        el['href'] = f'{SITE}{lang}/{path}'
    for el in s.find_all('meta', property='og:url'):
        el['content'] = f'{SITE}{lang}/{path}'
    for el in s.find_all('meta', property='og:image'):  # the share picture in English (the Hebrew one at the root)
        el['content'] = el['content'].replace('og-image.png', 'og-image-en.png')
    for el in s.find_all('meta', property='og:locale'):
        el['content'] = {'en': 'en_GB', 'zh': 'zh_CN', 'pt': 'pt_BR', 'hi': 'hi_IN', 'ar': 'ar_AR', 'el': 'el_GR'}.get(lang, f'{lang}_{lang.upper()}')
    # the dictionary before the runtime that uses it
    rt = s.find('script', src=re.compile(r'i18n\.js'))
    dic = s.new_tag('script', src=f'../i18n/{lang}.js?v={VERSION}')
    rt.insert_before(dic)
    rt.insert_before('\n')
    html = str(s)
    html = html.replace("navigator.serviceWorker.register('sw.js')", "navigator.serviceWorker.register('../sw.js')")
    if name == 'faq.html':
        html, _ = rebuild_faq_ld(html)
    return add_alternates(html, name)


def build():
    sources = {x['key'] for x in json.loads((ROOT / 'i18n/source.json').read_text(encoding='utf-8'))}
    for name in PAGES:  # the Hebrew pages point to the others too
        p = ROOT / name
        p.write_text(add_alternates(p.read_text(encoding='utf-8'), name), encoding='utf-8')
    urls = []
    for lang in LANGS:
        if lang == 'he':
            continue
        f = ROOT / 'i18n' / f'{lang}.json'
        if not f.exists():
            continue
        D = {k: v for k, v in json.loads(f.read_text(encoding='utf-8')).items() if k in sources and v}
        missing = set()
        (ROOT / 'i18n' / f'{lang}.js').write_text(
            f'// Generated by tools/build_i18n.py from i18n/{lang}.json – edit that file, not this one.\n'
            f'window.HWM_LANG = {json.dumps(lang)};\nwindow.HWM_I18N = {json.dumps(D, ensure_ascii=False, separators=(",", ":"))};\n', encoding='utf-8')
        out = ROOT / lang
        out.mkdir(exist_ok=True)
        for name in PAGES:
            (out / name).write_text(build_page(name, lang, D, missing), encoding='utf-8')
            urls.append(f'{SITE}{lang}/{"" if name == "index.html" else name}')
        m = json.loads((ROOT / 'manifest.webmanifest').read_text(encoding='utf-8'))
        for k in ('name', 'short_name', 'description'):
            m[k] = D.get(m[k], m[k])
        m.update(lang=HTML_LANG.get(lang, lang), dir='rtl' if lang in RTL else 'ltr')
        m['icons'] = [dict(i, src='../' + i['src']) for i in m['icons']]
        m['related_applications'] = [{'platform': 'webapp', 'url': f'{SITE}{lang}/manifest.webmanifest'}]
        (out / 'manifest.webmanifest').write_text(json.dumps(m, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
        js_missing = len([k for k in sources if k not in D])
        print(f'{lang}: {len(D)}/{len(sources)} translated{f", {js_missing} missing" if js_missing else ""}')
    sm = ['<?xml version="1.0" encoding="UTF-8"?>', '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">']
    pri = {'': ('weekly', '1.0'), 'faq.html': ('monthly', '0.8'), 'contact.html': ('yearly', '0.3')}
    for u in [page_url('he', n) for n in PAGES] + urls:
        last = u.rsplit('/', 1)[1]
        f, pr = pri[last]
        alt = ''.join(f'\n    <xhtml:link rel="alternate" hreflang="{tag}" href="{url}"/>' for tag, url in versions(last or 'index.html'))
        sm.append(f'  <url><loc>{u}</loc><lastmod>{date.today()}</lastmod><changefreq>{f}</changefreq><priority>{pr}</priority>{alt}\n  </url>')
    sm.append('</urlset>')
    (ROOT / 'sitemap.xml').write_text('\n'.join(sm) + '\n', encoding='utf-8')


if __name__ == '__main__':
    {'extract': extract, 'build': build}[sys.argv[1]]()
