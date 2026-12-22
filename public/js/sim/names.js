// Plate naming helpers: pronounceable seeded names for procedural plates, roman-numeral
// names for rift children ("African II"), and the golden-ratio hue sequence.

const ONSETS = [
  'b', 'c', 'd', 'f', 'g', 'h', 'k', 'l', 'm', 'n', 'p', 'r', 's', 't', 'v', 'z',
  'br', 'dr', 'kr', 'tr', 'th', 'st', 'sh', 'gr', 'cal', 'mor', 'vel', 'ash', 'tal', 'or',
];
const VOWELS = ['a', 'e', 'i', 'o', 'u', 'a', 'e', 'o', 'ae', 'ia', 'ei', 'ou', 'y'];
const CODAS = ['', '', '', 'n', 'r', 's', 'l', 'th', 'nd', 'rk', 'st', 'x', 'm', 'ra', 'ri', 'is', 'on', 'ar'];
const GOLDEN = 0.6180339887498949;

/**
 * Seeded generator of unique pronounceable names ("Varenth", "Oskari").
 * @param {{next: () => number}} rng
 */
export function createNameGenerator(rng) {
  const used = new Set();
  const pick = (arr) => arr[Math.floor(rng.next() * arr.length)];
  function one() {
    const syllables = rng.next() < 0.55 ? 2 : 3;
    let s = rng.next() < 0.2 ? pick(VOWELS) : '';
    for (let k = 0; k < syllables; k++) s += pick(ONSETS) + pick(VOWELS);
    s += pick(CODAS);
    s = s.replace(/(.)\1\1+/g, '$1$1').slice(0, 11);
    return s.charAt(0).toUpperCase() + s.slice(1);
  }
  return function nextName() {
    for (let attempt = 0; attempt < 50; attempt++) {
      const name = one();
      if (name.length >= 4 && !used.has(name)) { used.add(name); return name; }
    }
    const fallback = `Plate ${used.size + 1}`;
    used.add(fallback);
    return fallback;
  };
}

/** Roman numeral for 1..3999. */
export function toRoman(n) {
  const table = [[1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'],
    [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']];
  let out = '';
  let v = Math.max(1, Math.min(3999, Math.floor(n)));
  for (const [value, sym] of table) {
    while (v >= value) { out += sym; v -= value; }
  }
  return out;
}

/** Base name of a plate: strips a parenthetical and a trailing roman numeral ("African (Nubia) II" -> "African"). */
export function baseName(name) {
  return String(name).replace(/\s*\([^)]*\)\s*/g, ' ').replace(/\s+[IVXLCDM]+$/, '').trim() || String(name);
}

/** Next hue of the golden-ratio sequence (0..1). */
export function nextHue(hue) {
  return (hue + GOLDEN) % 1;
}
