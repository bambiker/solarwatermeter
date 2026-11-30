# Translating the site

Hebrew is the source language. `i18n/source.json` lists every text on the site (`key`) with where it appears (`ctx`).
A language is one file, `i18n/<lang>.json`: a JSON object mapping **each key, copied exactly** to its translation.
`python3 tools/build_i18n.py build` then makes `i18n/<lang>.js` and the pages in `<lang>/`.
`python3 tools/check_i18n.py <lang>` checks a file; it must report 0 problems.

After changing texts in the code: `node tools/i18n_mark.cjs family.js index.html contact.html` (marks new Hebrew
strings), `python3 tools/build_i18n.py extract`, translate the new keys in every language, then `build`.

## What the site is
"מד דוד שמש" is a free web app for homes with a **solar water heater** (a roof tank heated by solar collectors,
with an **electric heating element as backup** – common in Israel, Cyprus, Greece, Turkey, India, Brazil, China…).
It looks at today's sun and clouds and predicts how many hot showers the tank has for each family member tonight,
and how many minutes to switch on the electric element before each shower. Families log each shower ("hot to the
end" / "ran out during" / "no hot water") and the site learns their tank and their habits. Tone: friendly, short,
plain everyday language, addressed to the family (informal "you" where the language has it, e.g. du / tu / ты / sen).

## Rules
1. **Keys are copied byte for byte** (including spaces, line breaks, `<br/>`, emoji). Never translate or edit a key.
2. **Placeholders** `{0}`, `{1}`… stand for values filled in by the code (numbers, names, times, or whole pieces of
   HTML). Keep every one; you may reorder them to fit the grammar. Read `ctx` to see what each one is.
3. **HTML**: keep every tag and attribute exactly as it is (`<b>`, `<span dir="ltr">`, `class`, `href`, `data-*`…).
   Translate only the visible text, and the values of `aria-label`, `title`, `alt`, `placeholder`, `data-who2`.
   `href="faq.html#savings"` and similar links stay unchanged.
4. **Fragments**: some keys are pieces joined by the code (e.g. `' · ממתין לשליחה'`, `'ל־{0}'`). Keep their leading
   and trailing spaces and punctuation; use `ctx` to see the sentence they belong to.
5. Hebrew gender forms like `מתקלח/ת`, `התקלח/ה` → one neutral form.
6. Abbreviations: קוט״ש = kWh, דק׳ = min, ש׳ = h, נק׳ = pts, טמפ׳ = temperature, מע״מ = VAT/sales tax, ₪ only where
   it is literally a shekel amount of an Israeli example.
7. Terms: דוד שמש = solar water heater; הדוד / הדוד החשמלי / להדליק את הדוד = the electric heating element (switch
   it on to heat the water) – use the word people in that language really use (English: "the electric heater" /
   "the booster"; Hindi: गीज़र is the everyday word for a water heater; Greek: θερμοσίφωνας / αντίσταση…).
   קולטים = solar collectors. מאיץ חימום = a "heating accelerator" (a small inner tank that the element heats
   first) – translate descriptively. יישוב = town / city. Switcher is an Israeli smart-switch brand: keep the
   name where it appears as an example ("a smart boiler switch, like Switcher").
8. Facts about Israel (law requiring solar heaters, Israeli tariffs, apartment buildings) stay facts about Israel –
   say "in Israel" where the Hebrew assumes it.
9. Numbers, °C, liters, 24-hour times stay as they are. Western digits everywhere.
10. Keep it about as short as the Hebrew – it is a phone screen.
11. **Plurals**: where a word must agree with a number, write `{N|form1|form2|…}` – the word for the number in
   `{N}`, its forms in the order of the language's plural categories (zero, one, two, few, many, other – only those the
   language has). Russian: `{0} {0|душ|душа|душей|душа}` (one | few | many | other) → 1 душ, 3 душа, 5 душей, 0.5 душа.
   The site picks the form with the browser's plural rules (`Intl.PluralRules`).
