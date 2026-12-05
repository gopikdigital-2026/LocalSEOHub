import {
  formatGSCCount,
  formatGSCCtr,
  formatGSCDate,
  formatGSCPosition,
  resolveGSCStatsView,
  summarizeGSCDaily,
  type GSCStats,
  type GSCTopEntry,
  type GSCTotals,
} from '../reality-engine/gscStats';
import type { ActionCandidate, ActionCopy, SourceSnapshot } from './types';
import type { ActionRule } from './rules';

export const GSC_SOURCE = 'search_console_stats';
export const GSC_RULE_PREFIX = 'gsc_';

/*
 * Thresholds over the synced 28-day period. They are deliberately conservative:
 * - MIN_PROPERTY_IMPRESSIONS: below this the property has too little data to judge anything.
 * - LOW_CTR: an item needs MIN_ITEM_IMPRESSIONS_LOW_CTR impressions AND an average position on the first
 *   page (<= FIRST_PAGE_POSITION); a low CTR further down is expected and is not treated as a problem.
 * - NEAR_TOP: a query with MIN_ITEM_IMPRESSIONS_NEAR_TOP impressions whose average position is just
 *   outside the top results (NEAR_TOP_MIN < position <= NEAR_TOP_MAX).
 * - MAX_DATA_AGE_DAYS: the period must have ended at most this many days ago.
 */
export const GSC_THRESHOLDS = {
  MIN_PROPERTY_IMPRESSIONS: 100,
  MIN_ITEM_IMPRESSIONS_LOW_CTR: 200,
  FIRST_PAGE_POSITION: 10,
  LOW_CTR: 0.02,
  MIN_ITEM_IMPRESSIONS_NEAR_TOP: 100,
  NEAR_TOP_MIN: 3,
  NEAR_TOP_MAX: 15,
  GENERAL_MIN_QUERIES: 3,
  MAX_DATA_AGE_DAYS: 14,
} as const;

export interface GSCSignal {
  siteUrl: string;
  rangeStart: string;
  rangeEnd: string;
  totals: GSCTotals;
  queries: GSCTopEntry[];
  pages: GSCTopEntry[];
}

const DAY_MS = 86_400_000;

// Only a fresh period of the selected property becomes 'connected'; no_data, failures without
// earlier data, old periods and newer no_data results never feed recommendations.
export function toGSCSnapshot(stats: GSCStats | null, now: Date = new Date()): SourceSnapshot | null {
  if (!stats) return null;
  const latest = stats.latestRun;
  const lastSyncAt = latest ? latest.finishedAt ?? latest.startedAt : null;
  const view = resolveGSCStatsView(stats, now.getTime());
  const base = { sourceType: GSC_SOURCE, lastSyncAt, metadata: {} };
  if (view.kind !== 'data' || !stats.dataRun) return { ...base, status: view.kind };
  if (view.stale?.reason === 'no_data') return { ...base, status: 'no_data' };
  const age = (now.getTime() - Date.parse(`${stats.dataRun.rangeEnd}T00:00:00Z`)) / DAY_MS;
  if (!(age <= GSC_THRESHOLDS.MAX_DATA_AGE_DAYS)) return { ...base, status: 'stale' };
  const signal: GSCSignal = {
    siteUrl: stats.siteUrl,
    rangeStart: stats.dataRun.rangeStart,
    rangeEnd: stats.dataRun.rangeEnd,
    totals: summarizeGSCDaily(stats.daily),
    queries: stats.queries,
    pages: stats.pages,
  };
  return { ...base, status: 'connected', metadata: { signal } };
}

export const gscUnavailableSnapshot = (): SourceSnapshot => ({ sourceType: GSC_SOURCE, status: 'unavailable', lastSyncAt: null, metadata: {} });

export const isGSCRule = (ruleId: string) => ruleId.startsWith(GSC_RULE_PREFIX);

// Stable short key so each query or page keeps its own action and cooldown.
function itemKey(item: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < item.length; i++) {
    h ^= item.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

const ctrOf = (e: GSCTopEntry) => (e.impressions > 0 ? e.clicks / e.impressions : 0);

const byImpressions = (a: GSCTopEntry, b: GSCTopEntry) => b.impressions - a.impressions || a.item.localeCompare(b.item);

export function lowCtr(e: GSCTopEntry): boolean {
  const t = GSC_THRESHOLDS;
  return e.position !== null && e.impressions >= t.MIN_ITEM_IMPRESSIONS_LOW_CTR && e.position <= t.FIRST_PAGE_POSITION && ctrOf(e) < t.LOW_CTR;
}

export function nearTop(e: GSCTopEntry): boolean {
  const t = GSC_THRESHOLDS;
  return e.position !== null && e.impressions >= t.MIN_ITEM_IMPRESSIONS_NEAR_TOP && e.position > t.NEAR_TOP_MIN && e.position <= t.NEAR_TOP_MAX;
}

function pageLabel(url: string, siteUrl: string): string {
  try {
    const u = new URL(url);
    const site = siteUrl.startsWith('sc-domain:') ? null : new URL(siteUrl);
    const path = u.pathname.replace(/\/+$/, '') || '/';
    return site && site.host === u.host ? path : `${u.host}${path === '/' ? '' : path}`;
  } catch {
    return url;
  }
}

type Lang = 'es' | 'en';

function period(s: GSCSignal, lang: Lang): string {
  const from = formatGSCDate(s.rangeStart, lang);
  const to = formatGSCDate(s.rangeEnd, lang, true);
  return lang === 'es' ? `Entre el ${from} y el ${to}` : `Between ${from} and ${to}`;
}

function stats(e: GSCTopEntry, lang: Lang): string {
  const imp = formatGSCCount(e.impressions, lang);
  const clicks = formatGSCCount(e.clicks, lang);
  const ctr = formatGSCCtr(ctrOf(e), lang);
  const pos = formatGSCPosition(e.position, lang);
  return lang === 'es'
    ? `apareció ${imp} veces en Google y recibió ${clicks} clics (${ctr} de las veces que se mostró), con una posición media de ${pos}`
    : `it appeared ${imp} times on Google and got ${clicks} clicks (${ctr} of the times it was shown), with an average position of ${pos}`;
}

const SOURCE_ES = 'Datos de Google Search Console de tu propiedad seleccionada.';
const SOURCE_EN = 'Google Search Console data from your selected property.';
const NO_GUARANTEE_ES = 'Puede ayudar a que más personas elijan tu web, aunque Google no garantiza un aumento de clics.';
const NO_GUARANTEE_EN = 'It can help more people choose your website, although Google does not guarantee more clicks.';

function candidate(
  ruleId: string,
  field: string,
  impact: ActionCandidate['impact'],
  effortMinutes: number,
  evidence: ActionCandidate['evidence'],
  es: ActionCopy,
  en: ActionCopy,
): ActionCandidate {
  return {
    ruleId, actionType: 'other', category: 'visibility', sourceType: 'VERIFIED_FINDING',
    sourceReference: `gsc_top_items.${field}`, impact, effortMinutes, cta: 'review', ctaTo: '/fuentes',
    evidence, copy: { es, en },
  };
}

function entryEvidence(s: GSCSignal, e: GSCTopEntry): ActionCandidate['evidence'] {
  return {
    item: e.item, impressions: e.impressions, clicks: e.clicks,
    ctr: Number(ctrOf(e).toFixed(4)), position: e.position === null ? null : Number(e.position.toFixed(1)),
    range_start: s.rangeStart, range_end: s.rangeEnd,
  };
}

export function evaluateGSCSignal(s: GSCSignal): ActionCandidate[] {
  const t = GSC_THRESHOLDS;
  if (s.totals.impressions < t.MIN_PROPERTY_IMPRESSIONS) return [];
  const out: ActionCandidate[] = [];

  const page = s.pages.filter(lowCtr).sort(byImpressions)[0];
  if (page) {
    const label = pageLabel(page.item, s.siteUrl);
    out.push(candidate(`gsc_page_low_clicks:${itemKey(page.item)}`, 'page', 'medium', 20, entryEvidence(s, page),
      {
        title: label === '/' ? 'Tu página principal aparece en Google, pero recibe pocos clics' : `Tu página «${label}» aparece en Google, pero recibe pocos clics`,
        description: 'Revisa el título y la descripción con los que aparece en Google y comprueba que el contenido responde a lo que busca la gente. Explica con claridad qué ofreces y dónde.',
        reason: `${period(s, 'es')} esta página ${stats(page, 'es')}. ${SOURCE_ES}`,
        value: NO_GUARANTEE_ES,
      },
      {
        title: label === '/' ? 'Your home page shows up on Google but gets few clicks' : `Your page "${label}" shows up on Google but gets few clicks`,
        description: 'Review the title and description it shows on Google and check the content answers what people are looking for. Explain clearly what you offer and where.',
        reason: `${period(s, 'en')} this page: ${stats(page, 'en')}. ${SOURCE_EN}`,
        value: NO_GUARANTEE_EN,
      }));
  }

  const lowQueries = s.queries.filter(lowCtr).sort(byImpressions);
  // The page finding already asks to review title and description; one such request is enough.
  const query = page ? undefined : lowQueries[0];
  if (query) {
    out.push(candidate(`gsc_query_low_ctr:${itemKey(query.item)}`, 'query', 'medium', 20, entryEvidence(s, query),
      {
        title: `Mejora cómo apareces en Google al buscar «${query.item}»`,
        description: `Cuando buscan «${query.item}», tu web sale en la primera página de Google, pero pocas personas hacen clic. Revisa el título y la descripción de la página de tu web que trata este tema para que expliquen mejor lo que ofreces.`,
        reason: `${period(s, 'es')} esta búsqueda ${stats(query, 'es')}. ${SOURCE_ES}`,
        value: NO_GUARANTEE_ES,
      },
      {
        title: `Improve how you appear on Google for "${query.item}"`,
        description: `When people search "${query.item}", your website is on Google's first page, but few people click. Review the title and description of the page about this topic so they explain better what you offer.`,
        reason: `${period(s, 'en')} this search: ${stats(query, 'en')}. ${SOURCE_EN}`,
        value: NO_GUARANTEE_EN,
      }));
  }

  // Stored queries and pages are independent aggregates, so query actions never name a page.
  const low = new Set(lowQueries.map((q) => q.item));
  const near = s.queries.filter((q) => nearTop(q) && !low.has(q.item)).sort(byImpressions);
  if (near.length >= t.GENERAL_MIN_QUERIES) {
    const top = near.slice(0, 3);
    const list = (lang: Lang) => top.map((q) => `«${q.item}» (${formatGSCCount(q.impressions, lang)} ${lang === 'es' ? 'apariciones, posición media' : 'appearances, average position'} ${formatGSCPosition(q.position, lang)})`).join('; ');
    out.push(candidate('gsc_queries_near_top', 'query', 'low', 30,
      { items: top.map((q) => q.item).join(' | '), count: near.length, range_start: s.rangeStart, range_end: s.rangeEnd },
      {
        title: 'Varias búsquedas te muestran cerca de los primeros resultados de Google',
        description: 'Tu web ya aparece para estas búsquedas, aunque no entre los primeros resultados. Revisa que tu web hable con claridad de estos temas: qué ofreces, en qué zona y cómo contactar.',
        reason: `${period(s, 'es')}: ${list('es')}. Search Console no indica qué página aparece en cada búsqueda. ${SOURCE_ES}`,
        value: 'Un contenido más completo puede ayudarte a subir posiciones, aunque el resultado depende de Google.',
      },
      {
        title: 'Several searches show you close to the top Google results',
        description: 'Your website already shows up for these searches, though not among the top results. Check your website clearly covers these topics: what you offer, where and how to get in touch.',
        reason: `${period(s, 'en')}: ${list('en')}. Search Console does not say which page appears for each search. ${SOURCE_EN}`,
        value: 'More complete content can help you move up, although the result depends on Google.',
      }));
  } else if (near[0]) {
    const q = near[0];
    out.push(candidate(`gsc_query_near_top:${itemKey(q.item)}`, 'query', 'medium', 30, entryEvidence(s, q),
      {
        title: `Estás cerca de los primeros resultados al buscar «${q.item}»`,
        description: `Tu web aparece de media en la posición ${formatGSCPosition(q.position, 'es')} cuando buscan «${q.item}». Revisa el contenido de tu web sobre este tema para que responda con claridad a esa búsqueda: tus servicios, tu zona y la información práctica que necesita un cliente.`,
        reason: `${period(s, 'es')} esta búsqueda ${stats(q, 'es')}. Search Console no indica qué página aparece en esta búsqueda. ${SOURCE_ES}`,
        value: 'Un contenido más completo puede ayudarte a subir posiciones, aunque el resultado depende de Google.',
      },
      {
        title: `You are close to the top results for "${q.item}"`,
        description: `Your website shows up at an average position of ${formatGSCPosition(q.position, 'en')} when people search "${q.item}". Review your content on this topic so it clearly answers that search: your services, your area and the practical details a customer needs.`,
        reason: `${period(s, 'en')} this search: ${stats(q, 'en')}. Search Console does not say which page appears for this search. ${SOURCE_EN}`,
        value: 'More complete content can help you move up, although the result depends on Google.',
      }));
  }
  return out;
}

export const searchConsoleFindings: ActionRule = {
  id: 'gsc_findings',
  // A full new 28-day period must pass before the same item is suggested again.
  cooldownDays: 28,
  evaluate(ctx) {
    const snap = ctx.sources.find((s) => s.sourceType === GSC_SOURCE && s.status === 'connected');
    const signal = snap?.metadata.signal as GSCSignal | undefined;
    return signal ? evaluateGSCSignal(signal) : [];
  },
};
