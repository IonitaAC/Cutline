/**
 * Deterministic copy bank for `mockPlanner`.
 *
 * This is the part of the mock that has to "lie realistically" (plan §11, stated
 * for adapters but the same argument applies here). A planner that returned
 * `"caption": "TODO"` on every scene would validate, would lint clean, and would
 * tell you nothing about whether the character caps, the word budgets or the
 * footage-prompt floor are reachable in practice. So the copy is assembled from
 * the actual brief: keywords are lifted out of the prompt and dropped into
 * sentence frames, which is enough to produce text of realistic length, in the
 * right language, that visibly traces back to what was asked for.
 *
 * It is not enough to produce copy anyone would ship, and it is not trying to
 * be. The line to hold is: realistic *shape*, obviously synthetic *content*.
 *
 * Everything is a pure function of (brief, seed, cap). No clock, no Math.random.
 */
import type { Language } from '../schema/storyboard.js';
import type { Rng } from '../util/rng.js';

/* ─────────────── reading the brief ─────────────── */

const STOPWORDS: Record<Language, ReadonlySet<string>> = {
  ro: new Set([
    'a', 'ai', 'al', 'ale', 'am', 'ar', 'are', 'as', 'au', 'avea', 'aceasta', 'această',
    'aceste', 'acesta', 'acest', 'astfel', 'atat', 'atât', 'care', 'ce', 'cea', 'cel',
    'cand', 'când', 'cu', 'cum', 'daca', 'dacă', 'de', 'deci', 'deja', 'despre', 'din',
    'doar', 'dupa', 'după', 'ea', 'ei', 'el', 'ele', 'era', 'este', 'fi', 'fie', 'foarte',
    'fost', 'iar', 'in', 'în', 'intru', 'întru', 'la', 'le', 'lor', 'lui', 'mai', 'mult',
    'ne', 'noi', 'nu', 'or', 'pana', 'până', 'pe', 'pentru', 'peste', 'poate', 'pot',
    'prin', 'sa', 'să', 'sau', 'se', 'si', 'și', 'sunt', 'te', 'tot', 'toate', 'toti',
    'toți', 'tu', 'un', 'una', 'unde', 'unei', 'unor', 'unui', 'va', 'voi', 'vor',
    // Quantifiers and bare verb forms. Left in, they surface as captions like
    // "Rămân la scară" — grammatical noise that reads as a bug in the copy.
    'multe', 'multi', 'mulți', 'multă', 'catev', 'cateva', 'câteva', 'fiecare',
    'orice', 'oricine', 'oricând', 'oricand', 'ramane', 'rămâne', 'ramân', 'rămân',
    'poti', 'poți', 'face', 'facem', 'sunt', 'este', 'aceeasi', 'aceeași', 'acelasi',
    'același', 'astfel', 'apoi', 'chiar', 'insa', 'însă', 'dintre', 'catre', 'către',
    'real', 'reala', 'reală', 'reale', 'propriu', 'proprie', 'spatele', 'spate',
  ]),
  en: new Set([
    'a', 'about', 'also', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'but', 'by',
    'can', 'could', 'did', 'do', 'does', 'for', 'from', 'had', 'has', 'have', 'he',
    'her', 'his', 'how', 'if', 'in', 'into', 'is', 'it', 'its', 'just', 'more', 'most',
    'not', 'now', 'of', 'on', 'one', 'only', 'or', 'other', 'our', 'out', 'over', 'she',
    'should', 'so', 'some', 'such', 'than', 'that', 'the', 'their', 'them', 'then',
    'there', 'these', 'they', 'this', 'those', 'to', 'too', 'up', 'very', 'was', 'we',
    'were', 'what', 'when', 'where', 'which', 'while', 'who', 'will', 'with', 'would',
    'you', 'your',
    // Determiners and quantifiers. Left in, they surface as captions like
    // "Start with every" — grammatical noise that reads as a bug in the copy.
    'every', 'each', 'all', 'many', 'any', 'both', 'few', 'much', 'own', 'same',
    'under', 'behind', 'stays', 'keep', 'keeps', 'work', 'works',
  ]),
};

/**
 * Words that describe the *deliverable* rather than the subject.
 *
 * Without this, "trailer de 30 de secunde despre identitate" yields "trailer" as
 * the leading keyword and every caption is about the video instead of about the
 * thing the video is for. This was the single most visible failure of the first
 * version.
 */
const BRIEF_VOCABULARY: Record<Language, ReadonlySet<string>> = {
  ro: new Set([
    'video', 'clip', 'trailer', 'teaser', 'promo', 'spot', 'reclama', 'reclamă',
    'material', 'secunde', 'secunda', 'secundă', 'minut', 'minute', 'prezentare',
    'vreau', 'vrem', 'faci', 'facem', 'scurt', 'lung', 'rapid', 'ritm', 'stil',
    'public', 'audienta', 'audiență', 'mesaj', 'anunt', 'anunț',
  ]),
  en: new Set([
    'video', 'clip', 'trailer', 'teaser', 'promo', 'spot', 'advert', 'ad', 'seconds',
    'second', 'minute', 'minutes', 'short', 'long', 'fast', 'pace', 'style', 'make',
    'want', 'need', 'create', 'audience', 'message', 'announcement', 'cut',
  ]),
};

const FALLBACK_KEYWORDS: Record<Language, string[]> = {
  ro: ['platforma', 'produsul', 'echipa'],
  en: ['the platform', 'the product', 'the team'],
};

const DOMAIN = /\b[a-z0-9][a-z0-9-]*\.(?:ai|com|io|ro|net|org|app|dev)\b/i;

export interface Brief {
  language: Language;
  /** Content words in the order they appear, deduped. Never empty. */
  keywords: string[];
  /** First domain-looking token in the prompt, or null. */
  domain: string | null;
}

export function readBrief(prompt: string, language: Language): Brief {
  const stop = STOPWORDS[language];
  const vocabulary = BRIEF_VOCABULARY[language];

  const tokens = prompt.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}.\-]*/gu) ?? [];
  const keywords: string[] = [];
  const seen = new Set<string>();

  for (const raw of tokens) {
    const word = raw.replace(/[.\-]+$/, '');
    if (word.length < 3) continue;
    if (stop.has(word) || vocabulary.has(word)) continue;
    if (/^\d+$/.test(word)) continue;
    if (seen.has(word)) continue;
    seen.add(word);
    keywords.push(word);
  }

  if (keywords.length === 0) keywords.push(...FALLBACK_KEYWORDS[language]);

  const domain = DOMAIN.exec(prompt)?.[0]?.toLowerCase() ?? null;
  return { language, keywords, domain };
}

/**
 * Every word in a prompt, normalised the way `readBrief` normalises them.
 *
 * Exported so that anything else reading a prompt splits it identically — same
 * Unicode class, same trailing-punctuation trim, same lowercasing. One tokeniser
 * with two readers cannot drift; two tokenisers will.
 *
 * Deliberately unfiltered. An earlier version of the style selector read only
 * the words `readBrief` *discards* — `BRIEF_VOCABULARY`, the hand-curated list
 * of words describing the deliverable rather than the subject — on the theory
 * that "which profile does this brief want" is answered by exactly the words
 * copy must ignore. It is a tidy theory and it does not survive contact: that
 * set holds 25 words for one narrow job, and has no "report", no "audit", no
 * "explainer", no "launch". Briefs that plainly named their form matched
 * nothing. Widening it was the wrong repair, because it would change what every
 * caption in every video is allowed to say. The profile's own `selector.keywords`
 * is already the curated list for this question; it needs no second filter in
 * front of it.
 */
export function promptTokens(prompt: string): string[] {
  const raw = prompt.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}.\-]*/gu) ?? [];
  return [...new Set(raw.map(w => w.replace(/[.\-]+$/, '')).filter(w => w.length >= 2))];
}

/** Keyword at a position, wrapping. Scene index in, a different word out. */
export function keywordAt(brief: Brief, index: number): string {
  return brief.keywords[Math.abs(index) % brief.keywords.length]!;
}

/* ─────────────── text shaping ─────────────── */

export function capitalise(text: string): string {
  return text.length === 0 ? text : text[0]!.toUpperCase() + text.slice(1);
}

export function wordCount(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

/**
 * Trim to a character cap at a word boundary.
 *
 * The same shape as the `copy.caption-length` autofix, on purpose: a planner
 * that hands the linter text it then has to truncate is a planner that produced
 * copy nobody wrote. Doing it here means the cap is respected at the source.
 */
export function truncateTo(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let cut = text.slice(0, maxChars);
  const lastSpace = cut.lastIndexOf(' ');
  if (lastSpace > maxChars * 0.5) cut = cut.slice(0, lastSpace);
  return cut.replace(/[\s,;:–—-]+$/, '');
}

const fill = (frame: string, keyword: string): string =>
  frame.replace('{Kw}', capitalise(keyword)).replace('{kw}', keyword);

/* ─────────────── banks ─────────────── */

const CAPTIONS: Record<Language, readonly string[]> = {
  ro: [
    '{Kw}, pe scurt',
    'Despre {kw}',
    'Ce înseamnă {kw}',
    '{Kw}, verificabil',
    '{Kw} la scară',
    'Începe cu {kw}',
    'Fără compromis pe {kw}',
    '{Kw}, pas cu pas',
  ],
  en: [
    '{Kw}, in short',
    'About {kw}',
    'What {kw} means',
    '{Kw}, verified',
    '{Kw} at scale',
    'Start with {kw}',
    'No trade-offs on {kw}',
    '{Kw}, step by step',
  ],
};

/**
 * Footage prompts. Every frame is at least twelve words before the keyword is
 * substituted, which is what `gen.prompt-quality` asks for, and every one names
 * subject, camera movement, lighting and background — the four things a
 * generative video model is actually steered by.
 */
const FOOTAGE: Record<Language, readonly string[]> = {
  ro: [
    'Plan detaliat pe un ecran care afișează {kw}, lumină rece de studio, mișcare lentă de cameră spre dreapta, fundal întunecat',
    'Cadru larg dintr-un spațiu de lucru modern cu ecrane care arată {kw}, mișcare foarte lentă de dolly, contrast ridicat, fundal neutru',
    'Grafică abstractă cu noduri conectate care pulsează sincron ca referință pentru {kw}, fundal negru, accente de culoare rece, mișcare lentă',
    'Mâini care lucrează pe o interfață tactilă ce afișează {kw}, lumină caldă laterală, adâncime mică de câmp, mișcare lentă de cameră',
    'Prim-plan pe o suprafață de sticlă pe care apare {kw}, particule fine de lumină, cameră care se apropie foarte lent, fundal închis',
    'Portret filmat cu lumină controlată de studio în timp ce în spate se derulează {kw}, cameră aproape statică, fundal uniform',
  ],
  en: [
    'Close-up of a display showing {kw}, cold studio light, slow dolly move to the right, dark background, shallow depth of field',
    'Wide shot of a modern workspace with screens showing {kw}, very slow camera move, high contrast, neutral background, no people',
    'Abstract graphic of connected nodes pulsing in sync as a reference for {kw}, black background, cool accent colour, slow motion',
    'Hands working a touch interface that displays {kw}, warm side light, shallow depth of field, slow camera move, dark room',
    'Macro shot of a glass surface where {kw} appears, fine light particles, camera moving in very slowly, dark frame, cold light',
    'Portrait under controlled studio light while {kw} scrolls on a screen behind, almost static camera, even background, high contrast',
  ],
};

export interface StatPair {
  headline: string;
  support?: string;
}

/**
 * A stat, in two forms.
 *
 * `solo` is what to show when the profile has no room for a support line.
 * `corporate-clean` allows two words across a whole stat-punch, so the pair
 * "0" over "clones without consent" collapses to a bare "0" — which means
 * nothing. The number needs its noun; the sentence under it is what goes.
 */
interface StatEntry extends StatPair {
  support: string;
  solo: string;
}

const STATS: Record<Language, readonly StatEntry[]> = {
  ro: [
    { headline: '3.2M', support: 'avatare generate', solo: '3.2M avatare' },
    { headline: '100%', support: 'trasabil, de la cap la cap', solo: '100% trasabil' },
    { headline: '0', support: 'clone fără consimțământ', solo: '0 clone' },
    { headline: '12 limbi', support: 'din aceeași sursă', solo: '12 limbi' },
    { headline: 'sub 60s', support: 'până la primul clip', solo: 'sub 60s' },
    { headline: '24/7', support: 'disponibil oricând', solo: '24/7' },
  ],
  en: [
    { headline: '3.2M', support: 'avatars generated', solo: '3.2M avatars' },
    { headline: '100%', support: 'traceable end to end', solo: '100% traceable' },
    { headline: '0', support: 'clones without consent', solo: '0 clones' },
    { headline: '12', support: 'languages, one source', solo: '12 languages' },
    { headline: 'under 60s', support: 'to the first clip', solo: 'under 60s' },
    { headline: '24/7', support: 'available on demand', solo: '24/7' },
  ],
};

const TAGLINES: Record<Language, readonly string[]> = {
  ro: ['{Kw}, pentru oameni', 'Începe cu {kw}', '{Kw}, fără compromisuri'],
  en: ['{Kw}, built for people', 'Start with {kw}', '{Kw}, without trade-offs'],
};

const CTA_FALLBACK: Record<Language, string> = { ro: 'Află mai mult', en: 'Learn more' };

/** Voice-over frames, shortest first. The longest that fits the budget wins. */
const VO_FRAMES: Record<Language, readonly string[]> = {
  ro: [
    '{Kw} rămâne la om, nu la platformă.',
    'Construim infrastructura care leagă {kw} de persoana reală din spatele lui.',
    'Construim infrastructura care leagă {kw} de persoana reală din spatele lui, iar fiecare utilizare rămâne înregistrată.',
  ],
  en: [
    '{Kw} stays with the person, not with the platform.',
    'We build the infrastructure that ties {kw} to the real person behind it.',
    'We build the infrastructure that ties {kw} to the real person behind it, and every use stays recorded.',
  ],
};

/* ─────────────── the deck ─────────────── */

/**
 * Draws copy without repeating itself.
 *
 * The first version picked from each bank at random per scene, and a fourteen
 * scene trailer came out with "pas cu pas" on two shots and the same stat-punch
 * twice. Repeated copy inside one storyboard is a defect a reviewer sees
 * immediately, and no lint rule catches it because each scene is individually
 * fine.
 *
 * So the deck deals rather than samples: the seed decides where in each bank to
 * start, and every draw takes the next entry. Nothing repeats until the bank is
 * exhausted. Stateful, therefore order-dependent — which is safe here for the
 * same reason the seeded RNG is: the scene build order is itself deterministic.
 */
export class CopyDeck {
  readonly #brief: Brief;
  readonly #start: Record<string, number>;
  #captions = 0;
  #footage = 0;
  #stats = 0;

  constructor(brief: Brief, rng: Rng) {
    this.#brief = brief;
    // Drawn once, in a fixed order, so the deck's whole future is fixed here.
    this.#start = {
      caption: Math.floor(rng.next() * CAPTIONS[brief.language].length),
      footage: Math.floor(rng.next() * FOOTAGE[brief.language].length),
      stat: Math.floor(rng.next() * STATS[brief.language].length),
      tagline: Math.floor(rng.next() * TAGLINES[brief.language].length),
    };
  }

  #deal<T>(bank: readonly T[], name: string, drawn: number): T {
    return bank[(this.#start[name]! + drawn) % bank.length]!;
  }

  /** Keywords follow the scene, not the deck: caption and footage should agree. */
  keyword(sceneIndex: number): string {
    return keywordAt(this.#brief, sceneIndex);
  }

  title(maxChars: number): string {
    // Keywords keep the order they appeared in, so consecutive ones usually read
    // as the phrase the brief already wrote. Take as many as the cap allows.
    for (const n of [3, 2, 1]) {
      const candidate = capitalise(this.#brief.keywords.slice(0, n).join(' '));
      if (candidate.length <= maxChars) return candidate;
    }
    return truncateTo(capitalise(this.#brief.keywords[0]!), maxChars);
  }

  kicker(maxChars: number): string {
    return truncateTo((this.#brief.domain ?? this.#brief.keywords[0]!).toUpperCase(), maxChars);
  }

  caption(sceneIndex: number, maxChars: number): string {
    const frame = this.#deal(CAPTIONS[this.#brief.language], 'caption', this.#captions++);
    const trimmed = truncateTo(fill(frame, this.keyword(sceneIndex)), maxChars);
    // A cap tight enough to leave a fragment is better served by the bare keyword.
    return trimmed.length >= 4
      ? trimmed
      : truncateTo(capitalise(this.keyword(sceneIndex)), maxChars);
  }

  footagePrompt(sceneIndex: number): string {
    const frame = this.#deal(FOOTAGE[this.#brief.language], 'footage', this.#footage++);
    return fill(frame, this.keyword(sceneIndex));
  }

  stat(headlineMax: number, supportMax: number, wordBudget: number): StatPair {
    const entry = this.#deal(STATS[this.#brief.language], 'stat', this.#stats++);

    if (wordCount(entry.headline) + wordCount(entry.support) <= wordBudget) {
      return {
        headline: truncateTo(entry.headline, headlineMax),
        support: truncateTo(entry.support, supportMax),
      };
    }
    // No room for the support line: fall back to the self-contained form, and
    // to the bare number only if even that does not fit.
    const solo = wordCount(entry.solo) <= wordBudget ? entry.solo : entry.headline;
    return { headline: truncateTo(solo, headlineMax) };
  }

  tagline(maxChars: number): string {
    const frame = this.#deal(TAGLINES[this.#brief.language], 'tagline', 0);
    return truncateTo(fill(frame, this.keyword(0)), maxChars);
  }

  cta(maxChars: number): string {
    return truncateTo(this.#brief.domain ?? CTA_FALLBACK[this.#brief.language], maxChars);
  }

  /** Longest frame within the word budget, or null when nothing fits. */
  voiceOver(sceneIndex: number, maxWords: number): string | null {
    const keyword = this.keyword(sceneIndex);
    let best: string | null = null;

    for (const frame of VO_FRAMES[this.#brief.language]) {
      const text = fill(frame, keyword);
      if (wordCount(text) <= maxWords) best = text;
    }
    return best;
  }
}
