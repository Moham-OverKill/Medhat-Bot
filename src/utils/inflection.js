/**
 * Lightweight, dependency-free English noun inflection and custom display-name validation utilities.
 * Designed for custom currency names and loot/reward category names across Discord UI surfaces.
 */

const INVARIANT_UPPERCASE_ACRONYMS = new Set([
  'XP', 'RP', 'GP', 'SP', 'CP', 'VP', 'LP', 'BP', 'HP', 'MP', 'AP', 'DP', 'EP'
]);

export const UNCOUNTABLE_TERMS = new Set([
  'gold', 'silver', 'bronze', 'platinum', 'copper', 'cash', 'money', 'currency', 'wealth',
  'xp', 'exp', 'mana', 'energy', 'stamina', 'loot', 'treasure', 'dust', 'ash', 'sand',
  'luck', 'magic', 'power', 'karma', 'fame', 'honor', 'honour', 'glory', 'prestige',
  'influence', 'rep', 'aura', 'dice', 'yen', 'won', 'baht', 'robux', 'zeny', 'gil',
  'mora', 'beli', 'lapis'
]);

const IRREGULAR_SINGULAR_TO_PLURAL = {
  person: 'people',
  child: 'children',
  man: 'men',
  woman: 'women',
  tooth: 'teeth',
  foot: 'feet',
  mouse: 'mice',
  ox: 'oxen',
  quiz: 'quizzes',
  topaz: 'topazes',
  waltz: 'waltzes',
  crisis: 'crises',
  oasis: 'oases',
  basis: 'bases',
  thesis: 'theses',
  axis: 'axes',
  leaf: 'leaves',
  wolf: 'wolves',
  knife: 'knives',
  life: 'lives',
  elf: 'elves',
  thief: 'thieves',
  loaf: 'loaves',
  half: 'halves',
  calf: 'calves',
  shelf: 'shelves',
  self: 'selves'
};

const IRREGULAR_PLURAL_TO_SINGULAR = Object.fromEntries(
  Object.entries(IRREGULAR_SINGULAR_TO_PLURAL).map(([s, p]) => [p, s])
);

const SINGULAR_S_STEM_WORDS = new Set([
  'bonus', 'status', 'lotus', 'cactus', 'atlas', 'chaos', 'lens', 'iris',
  'virus', 'walrus', 'nexus', 'focus', 'radius', 'genius', 'canvas',
  'compass', 'gas', 'bus', 'plus', 'bias'
]);

const SINGULAR_S_PLURAL_TO_SINGULAR = Object.fromEntries(
  Array.from(SINGULAR_S_STEM_WORDS, w => [`${w}es`, w])
);

const SILENT_E_ES_PLURALS = {
  caches: 'cache',
  niches: 'niche',
  avalanches: 'avalanche',
  mustaches: 'mustache',
  moustaches: 'moustache',
  prizes: 'prize',
  sizes: 'size',
  cases: 'case',
  bases: 'base',
  vases: 'vase',
  phases: 'phase',
  houses: 'house',
  horses: 'horse',
  courses: 'course',
  sources: 'source',
  curses: 'curse',
  purses: 'purse',
  nurses: 'nurse',
  verses: 'verse',
  axes: 'axe',
  cookies: 'cookie',
  brownies: 'brownie',
  zombies: 'zombie',
  pixies: 'pixie',
  genies: 'genie',
  rookies: 'rookie',
  smoothies: 'smoothie',
  hoodies: 'hoodie',
  movies: 'movie',
  calories: 'calorie',
  ties: 'tie',
  pies: 'pie',
  dies: 'die'
};

const PREPOSITIONS = new Set(['of', 'in', 'for', 'with']);
const LOWERCASE_CONNECTORS = new Set(['of', 'in', 'for', 'with', 'and', 'the']);

/**
 * Capitalize lowercase UI display words while preserving intentional casing (iGold, XP, BOX, V-Bucks)
 * and lowercase prepositions inside phrases (Bag of Gems).
 */
export function toDisplayLabel(term) {
  if (!term || typeof term !== 'string') return '';
  const tokens = term.trim().replace(/\s+/g, ' ').split(' ');
  return tokens.map((token, idx) => {
    if (!token) return token;
    if (INVARIANT_UPPERCASE_ACRONYMS.has(token.toUpperCase())) {
      return token.toUpperCase();
    }
    if (idx > 0 && LOWERCASE_CONNECTORS.has(token.toLowerCase())) {
      return token.toLowerCase();
    }
    if (token.includes('-')) {
      return token.split('-').map(part => {
        if (!part || /^[a-z][A-Z]/.test(part)) return part;
        return /^[a-z]/.test(part) ? part[0].toUpperCase() + part.slice(1) : part;
      }).join('-');
    }
    if (/^[a-z][A-Z]/.test(token)) return token;
    if (/^[a-z]/.test(token)) return token[0].toUpperCase() + token.slice(1);
    return token;
  }).join(' ');
}

/**
 * Lowercase ordinary English words for mid-sentence prose while preserving
 * uppercase gaming acronyms (XP, GP), camelCase branding (iGold), and initialisms (V-Bucks).
 */
export function toInlineLabel(term) {
  if (!term || typeof term !== 'string') return '';
  const tokens = term.trim().replace(/\s+/g, ' ').split(' ');
  return tokens.map((token) => {
    if (!token) return token;
    if (INVARIANT_UPPERCASE_ACRONYMS.has(token.toUpperCase())) {
      return token.toUpperCase();
    }
    if (/^[a-z][A-Z]/.test(token)) {
      return token;
    }
    if (token.includes('-')) {
      const parts = token.split('-');
      const hasBrandedPrefix = parts.length > 1 && parts[0].length <= 2 && /^[A-Z]+$/.test(parts[0]) && /^[A-Z]/.test(parts[1] || '');
      if (hasBrandedPrefix) {
        return parts.map((p, idx) => (idx === 0 ? p.toUpperCase() : toDisplayLabel(p))).join('-');
      }
      return parts.map(p => (INVARIANT_UPPERCASE_ACRONYMS.has(p.toUpperCase()) ? p.toUpperCase() : (/^[a-z][A-Z]/.test(p) ? p : p.toLowerCase()))).join('-');
    }
    return token.toLowerCase();
  }).join(' ');
}

function matchWordCase(template, target) {
  if (!template || !target) return target;
  if (template.length > 1 && template === template.toUpperCase() && /[A-Z]/.test(template)) {
    return target.toUpperCase();
  }
  const first = template[0];
  if (first >= 'A' && first <= 'Z') {
    return target[0].toUpperCase() + target.slice(1).toLowerCase();
  }
  return target.toLowerCase();
}

function appendMatchedSuffix(word, suffix) {
  const isAllUpper = word.length > 1 && word === word.toUpperCase() && /[A-Z]/.test(word);
  return word + (isAllUpper ? suffix.toUpperCase() : suffix.toLowerCase());
}

function analyzeHeadWord(word) {
  if (!word || typeof word !== 'string') return { singular: word, plural: word };
  if (!/[a-zA-Z]$/.test(word)) return { singular: word, plural: word };

  const upper = word.toUpperCase();
  if (INVARIANT_UPPERCASE_ACRONYMS.has(upper)) {
    return { singular: word, plural: word };
  }

  const lower = word.toLowerCase();
  if (UNCOUNTABLE_TERMS.has(lower)) {
    return { singular: word, plural: word };
  }

  // Exact hyphenated or multi-part word check on the final sub-token if hyphenated (e.g., V-Bucks -> V-Buck / V-Bucks)
  const hyphenIdx = word.lastIndexOf('-');
  if (hyphenIdx > 0 && hyphenIdx < word.length - 1) {
    const prefix = word.slice(0, hyphenIdx + 1);
    const tail = analyzeHeadWord(word.slice(hyphenIdx + 1));
    return { singular: prefix + tail.singular, plural: prefix + tail.plural };
  }

  if (IRREGULAR_SINGULAR_TO_PLURAL[lower]) {
    return {
      singular: word,
      plural: matchWordCase(word, IRREGULAR_SINGULAR_TO_PLURAL[lower])
    };
  }
  if (IRREGULAR_PLURAL_TO_SINGULAR[lower]) {
    return {
      singular: matchWordCase(word, IRREGULAR_PLURAL_TO_SINGULAR[lower]),
      plural: word
    };
  }
  if (SINGULAR_S_PLURAL_TO_SINGULAR[lower]) {
    return {
      singular: matchWordCase(word, SINGULAR_S_PLURAL_TO_SINGULAR[lower]),
      plural: word
    };
  }
  if (SILENT_E_ES_PLURALS[lower]) {
    return {
      singular: matchWordCase(word, SILENT_E_ES_PLURALS[lower]),
      plural: word
    };
  }
  if (SINGULAR_S_STEM_WORDS.has(lower) || /ss$/i.test(word)) {
    return {
      singular: word,
      plural: appendMatchedSuffix(word, 'es')
    };
  }

  // Already-plural patterns
  if (/(x|ch|sh|ss|zz)es$/i.test(word) && word.length > 3) {
    const stem = word.slice(0, -2);
    return {
      singular: stem.length >= 2 ? stem : word,
      plural: word
    };
  }
  if (/[^aeiou]ies$/i.test(word) && word.length > 3) {
    const stem = word.slice(0, -3);
    const isAllUpper = word === word.toUpperCase();
    return {
      singular: stem.length >= 1 ? stem + (isAllUpper ? 'Y' : 'y') : word,
      plural: word
    };
  }
  if (/s$/i.test(word) && word.length > 2) {
    const stem = word.slice(0, -1);
    return {
      singular: stem.length >= 2 ? stem : word,
      plural: word
    };
  }

  // Singular -> Plural generation
  if (/[^aeiou]y$/i.test(word) && word.length >= 2) {
    const stem = word.slice(0, -1);
    return {
      singular: word,
      plural: appendMatchedSuffix(stem, 'ies')
    };
  }
  if (/(x|ch|sh|z)$/i.test(word)) {
    return {
      singular: word,
      plural: appendMatchedSuffix(word, 'es')
    };
  }

  return {
    singular: word,
    plural: appendMatchedSuffix(word, 's')
  };
}

function inflectPhrase(term, mode, fallback = '') {
  try {
    const clean = typeof term === 'string' ? term.trim().replace(/\s+/g, ' ') : '';
    if (!clean) return fallback || '';

    const tokens = clean.split(' ');
    let headIdx = tokens.length - 1;
    for (let i = 1; i < tokens.length - 1; i++) {
      if (PREPOSITIONS.has(tokens[i].toLowerCase())) {
        headIdx = i - 1;
        break;
      }
    }

    const headWord = tokens[headIdx];
    const forms = analyzeHeadWord(headWord);
    const nextWord = mode === 'singular' ? forms.singular : forms.plural;
    if (!nextWord) return clean;

    tokens[headIdx] = nextWord;
    return tokens.join(' ');
  } catch {
    return typeof term === 'string' && term.trim() ? term.trim() : (fallback || '');
  }
}

/**
 * Convert a single or multi-word English term to its singular form.
 */
export function toSingular(term, fallback = '') {
  return inflectPhrase(term, 'singular', fallback);
}

/**
 * Convert a single or multi-word English term to its plural form.
 */
export function toPlural(term, fallback = '') {
  return inflectPhrase(term, 'plural', fallback);
}

/**
 * Return singular for count === 1 (or -1), and plural for all other counts (including 0).
 */
export function inflectByCount(count, term, fallback = '') {
  const numericCount = Number(count);
  const useSingular = Number.isFinite(numericCount) && Math.abs(numericCount) === 1;
  return useSingular ? toSingular(term, fallback) : toPlural(term, fallback);
}

/**
 * Validate admin-supplied custom currency or category display names.
 */
export function validateCustomDisplayName(raw, { maxLength = 20, label = 'Name' } = {}) {
  if (typeof raw === 'string' && /[\r\n\t\0]/.test(raw)) {
    return {
      valid: false,
      cleaned: raw.trim(),
      error: `❌ **Invalid ${label}**: Mentions, formatting symbols, and special tags are not allowed in the ${label.toLowerCase()}.`,
      reason: 'Avoid @mentions, formatting symbols, and line breaks.'
    };
  }
  const cleaned = typeof raw === 'string' ? raw.trim().replace(/\s+/g, ' ') : '';
  if (!cleaned) {
    return {
      valid: false,
      cleaned: '',
      error: `❌ **Invalid ${label}**: ${label} cannot be empty.`,
      reason: 'Enter a name before saving.'
    };
  }

  if (/@(everyone|here)|[<>*_`~|\\]/i.test(cleaned)) {
    return {
      valid: false,
      cleaned,
      error: `❌ **Invalid ${label}**: Mentions, formatting symbols, and special tags are not allowed in the ${label.toLowerCase()}.`,
      reason: 'Avoid @mentions and formatting symbols in the name.'
    };
  }

  if (cleaned.length < 2) {
    return {
      valid: false,
      cleaned,
      error: `❌ **Invalid ${label}**: Must be at least 2 characters long.`,
      reason: 'Name must be at least 2 characters.'
    };
  }

  if (cleaned.length > maxLength) {
    return {
      valid: false,
      cleaned,
      error: `❌ **Invalid ${label}**: Cannot be longer than ${maxLength} characters (received ${cleaned.length}).`,
      reason: `Name max length is ${maxLength} characters (got ${cleaned.length}).`
    };
  }

  const letters = cleaned.match(/\p{L}/gu) || [];
  const nonSpaceLen = cleaned.replace(/\s+/g, '').length;
  if (letters.length < 2 || letters.length * 2 < nonSpaceLen) {
    return {
      valid: false,
      cleaned,
      error: `❌ **Invalid ${label}**: Please enter a word using letters (put icons/symbols in the Emoji field instead).`,
      reason: 'Use letters for the name — put icons in Emoji.'
    };
  }

  return { valid: true, cleaned };
}
