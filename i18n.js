// The site's languages. Hebrew is the source: every Hebrew text in the code is marked $t`…`, and a page in
// another language loads that language's dictionary first (i18n/<lang>.js sets HWM_I18N and HWM_LANG).
// Keys are the Hebrew texts, with {0}, {1}… where the code fills in a value.
(function () {
  const LANGS = {
    he: 'עברית', en: 'English', ar: 'العربية', ru: 'Русский', el: 'Ελληνικά', tr: 'Türkçe', de: 'Deutsch',
    es: 'Español', pt: 'Português', fr: 'Français', it: 'Italiano', zh: '中文', hi: 'हिन्दी'
  };
  const RTL = { he: 1, ar: 1 };
  const lang = window.HWM_LANG || 'he';
  const D = window.HWM_I18N || {};
  const cache = new WeakMap();
  window.$t = (strings, ...vals) => {
    let key = cache.get(strings);
    if (key === undefined) { key = strings.map((s, i) => (i ? '{' + (i - 1) + '}' : '') + s).join(''); cache.set(strings, key); }
    const tr = D[key];
    if (tr == null) return strings.reduce((a, s, i) => a + (i ? String(vals[i - 1]) : '') + s, '');
    return tr.replace(/\{(\d+)\|([^{}]*)\}/g, (m, n, forms) => plural(vals[+n], forms.split('|')))
      .replace(/\{(\d+)\}/g, (m, n) => (+n < vals.length ? String(vals[+n]) : m));
  };
  // Plural forms in a translation: {0|душ|душа|душей} – the word for the number in {0}, its forms in the order
  // of the language's plural categories (Russian: one|few|many, Arabic: zero|one|two|few|many|other…)
  const ORDER = ['zero', 'one', 'two', 'few', 'many', 'other'];
  let rules = null;
  function plural(v, forms) {
    const x = parseFloat(String(v ?? '').replace(/<[^>]*>/g, '').replace(/[^\d.,-]/g, '').replace(',', '.'));
    try {
      rules ||= new Intl.PluralRules(LOCALE);
      const cats = ORDER.filter(c => rules.resolvedOptions().pluralCategories.includes(c));
      const i = cats.indexOf(isFinite(x) ? rules.select(x) : 'other');
      return forms[Math.min(i < 0 ? forms.length - 1 : i, forms.length - 1)];
    } catch { return forms[forms.length - 1]; }
  }

  // Numbers and dates in the page's language (always with Western digits, like the rest of the site)
  const LOCALE = { he: 'he-IL', en: 'en-GB', ar: 'ar', ru: 'ru-RU', el: 'el-GR', tr: 'tr-TR', de: 'de-DE', es: 'es-ES', pt: 'pt-BR', fr: 'fr-FR', it: 'it-IT', zh: 'zh-CN', hi: 'hi-IN' }[lang] || 'en-GB';
  window.HWM_LOCALE = LOCALE + '-u-nu-latn';

  // Electricity: a currency and a typical home price per kWh (incl. tax) – the browser's country first,
  // else the page's language; the family can change both in the settings
  // typical home prices per kWh incl. tax, late 2026 – a starting point; each family sets its own in the settings
  const PRICE = { ILS: 0.64, EUR: 0.28, USD: 0.17, GBP: 0.25, CHF: 0.3, CAD: 0.18, AUD: 0.33, NZD: 0.35,
    TRY: 2.6, RUB: 6.5, UAH: 4.3, KZT: 25, BYN: 0.25, CNY: 0.55, TWD: 3, HKD: 1.5, SGD: 0.3, INR: 7,
    BRL: 0.85, MXN: 1.5, COP: 800, ARS: 120, CLP: 200, PEN: 0.8, UYU: 8, BOB: 0.9, PYG: 400, CRC: 100, GTQ: 1.8, DOP: 10,
    ZAR: 3.2, NGN: 200, KES: 25, MZN: 9, AOA: 15, XOF: 110, AED: 0.38, SAR: 0.2, EGP: 2, MAD: 1.3, TND: 0.3, DZD: 5, JOD: 0.12 };
  const BY_REGION = { IL: 'ILS', US: 'USD', GB: 'GBP', CH: 'CHF', CA: 'CAD', AU: 'AUD', NZ: 'NZD',
    TR: 'TRY', RU: 'RUB', UA: 'UAH', KZ: 'KZT', BY: 'BYN', CN: 'CNY', TW: 'TWD', HK: 'HKD', SG: 'SGD', IN: 'INR',
    BR: 'BRL', MX: 'MXN', CO: 'COP', AR: 'ARS', CL: 'CLP', PE: 'PEN', UY: 'UYU', BO: 'BOB', PY: 'PYG', CR: 'CRC', GT: 'GTQ', DO: 'DOP',
    EC: 'USD', PA: 'USD', SV: 'USD', PR: 'USD',
    ZA: 'ZAR', NG: 'NGN', KE: 'KES', MZ: 'MZN', AO: 'AOA', SN: 'XOF', CI: 'XOF', ML: 'XOF', BF: 'XOF',
    AE: 'AED', SA: 'SAR', EG: 'EGP', MA: 'MAD', TN: 'TND', DZ: 'DZD', JO: 'JOD',
    DE: 'EUR', AT: 'EUR', GR: 'EUR', CY: 'EUR', ES: 'EUR', PT: 'EUR', FR: 'EUR', IT: 'EUR', NL: 'EUR', BE: 'EUR', IE: 'EUR', MT: 'EUR',
    LU: 'EUR', FI: 'EUR', SK: 'EUR', SI: 'EUR', HR: 'EUR', EE: 'EUR', LV: 'EUR', LT: 'EUR' };
  const BY_LANG = { he: 'ILS', en: 'USD', ar: 'USD', ru: 'RUB', el: 'EUR', tr: 'TRY', de: 'EUR', es: 'EUR', pt: 'BRL', fr: 'EUR', it: 'EUR', zh: 'CNY', hi: 'INR' };
  let cur = BY_LANG[lang];
  if (lang !== 'he') {
    for (const l of navigator.languages || [navigator.language || '']) {
      const region = (l.split('-')[1] || '').toUpperCase();
      if (BY_REGION[region] && PRICE[BY_REGION[region]]) { cur = BY_REGION[region]; break; }
    }
  }
  window.HWM_CURRENCIES = Object.keys(PRICE);
  window.HWM_CURRENCY = { code: cur, price: PRICE[cur] };
  window.HWM_CURSYM = (code) => {
    try { return new Intl.NumberFormat(LOCALE, { style: 'currency', currency: code, currencyDisplay: 'narrowSymbol' }).formatToParts(0).find(p => p.type === 'currency').value; }
    catch { return code; }
  };

  // Moving between languages: the same page in the other language's folder (Hebrew at the root)
  const page = () => location.pathname.split('/').pop() || '';
  const urlFor = (l) => (lang === 'he' ? '' : '../') + (l === 'he' ? '' : l + '/') + page() + location.search + location.hash;
  // A place saved as "my location" or "home" keeps the words of the language it was saved in (and a family shares
  // it between phones in different languages), so show those two in the language of this page
  const PLACES = {
    "המיקום שלי": ["המיקום שלי", "My location", "موقعي", "Моё местоположение", "Η τοποθεσία μου", "Konumum", "Mein Standort", "Mi ubicación", "Minha localização", "Ma position", "La mia posizione", "我的位置", "मेरी लोकेशन"],
    "הבית": ["הבית", "Home", "البيت", "Дом", "Σπίτι", "Ev", "Zuhause", "Casa", "La maison", "家", "घर"]
  };
  window.HWM_PLACE = (name) => { const k = Object.keys(PLACES).find(x => PLACES[x].includes(name)); return k ? D[k] || k : name; };
  window.HWM_LANGS = LANGS;
  window.HWM_LANG = lang;
  window.HWM_RTL = !!RTL[lang];
  function picker() {
    document.querySelectorAll('select.lang-pick').forEach(sel => {
      sel.innerHTML = Object.entries(LANGS).map(([k, v]) => `<option value="${k}"${k === lang ? ' selected' : ''}>${v}</option>`).join('');
      sel.addEventListener('change', () => {
        try { localStorage.setItem('hwm.lang', JSON.stringify(sel.value)); } catch {}
        location.href = urlFor(sel.value);
      });
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', picker); else picker();

  // The language is the one last used, on this device. Opening the site or the installed app (from outside the
  // site: home screen, a link, a search) goes back to it; moving around the site, or choosing in the picker,
  // makes the current one the last used. A first visit with nothing remembered follows the browser's languages.
  // Search engines stay where they are.
  try {
    const chosen = JSON.parse(localStorage.getItem('hwm.lang') || 'null');
    const bot = /bot|crawl|spider|slurp|lighthouse|headless/i.test(navigator.userAgent);
    const fromSite = !!document.referrer && document.referrer.startsWith(location.origin);
    const forced = /[?&]lang=/.test(location.search);
    let want = null;
    if (chosen && LANGS[chosen]) {
      if (chosen !== lang && !fromSite && !forced) want = chosen;
    } else if (lang === 'he' && !localStorage.getItem('hwm.family') && !localStorage.getItem('hwm.loc')) {
      const prefs = (navigator.languages || [navigator.language || '']).map(l => l.slice(0, 2).toLowerCase());
      const first = prefs.find(l => LANGS[l]);
      if (first && first !== 'he') want = first;
    }
    if (want && !bot) { localStorage.setItem('hwm.lang', JSON.stringify(want)); location.replace(urlFor(want)); }
    else localStorage.setItem('hwm.lang', JSON.stringify(lang));
  } catch {}
})();
