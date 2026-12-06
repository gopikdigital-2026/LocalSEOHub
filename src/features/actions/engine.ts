import type { Recommendation, ImpactLevel } from '../../domain/types';
import type { DataOrigin } from '../../domain/dataIntegrity';
import type { BusinessRecord } from '../business-memory/businessRecord';
import type { GoalId, TimelineEvent } from '../business-memory/types';
import { AVAILABLE_GOALS } from '../business-memory/engine';
import { ACTION_RULES, type EvaluationContext } from './rules';
import { GSC_SOURCE, isGSCRule } from './gscRules';
import type {
  ActionCandidate,
  ActionCategory,
  ActionCopy,
  ActionCta,
  ActionPriority,
  ActionSourceType,
  BusinessAction,
  ScoredCandidate,
  SourceSnapshot,
} from './types';

const DAY_MS = 24 * 60 * 60 * 1000;
export const DISMISS_COOLDOWN_DAYS = 30;
export const TODAY_LIMIT = 3;

const IMPACT_POINTS: Record<ImpactLevel, number> = { high: 30, medium: 20, low: 10 };

export const SOURCE_POINTS: Record<ActionSourceType, number> = {
  VERIFIED_FINDING: 25,
  SOURCE_REQUIRED: 20,
  BUSINESS_PROFILE: 15,
  GOAL_BASED: 15,
  FOLLOW_UP: 10,
  GENERAL_BEST_PRACTICE: 5,
};

const GOAL_CATEGORIES: Record<GoalId, ActionCategory[]> = {
  more_calls: ['content', 'profile'],
  more_bookings: ['content', 'profile'],
  more_reviews: ['reputation'],
  better_reputation: ['reputation'],
  better_local_seo: ['visibility', 'profile'],
  more_web_visits: ['visibility', 'profile'],
  more_followers: ['content'],
};

const DUE_DAYS: Record<ActionPriority, number> = { HIGH: 2, MEDIUM: 5, LOW: 7 };

const isOpen = (a: BusinessAction) => a.status === 'PENDING' || a.status === 'IN_PROGRESS';

export function evaluateBusinessState(
  business: BusinessRecord,
  sources: SourceSnapshot[],
  history: BusinessAction[],
  now: Date = new Date(),
): ScoredCandidate[] {
  const ctx: EvaluationContext = { business, sources, history, now };
  const goals = [business.primary_goal, ...business.secondary_goals].filter((g): g is GoalId => Boolean(g));
  return ACTION_RULES.flatMap((rule) =>
    rule.evaluate(ctx).map((c) => scoreCandidate({ ...c, cooldownDays: rule.cooldownDays }, goals)),
  );
}

// Transparent additive score: impact + evidence strength + goal match + quick win.
export function scoreCandidate(
  c: ActionCandidate & { cooldownDays: number },
  goals: GoalId[],
): ScoredCandidate {
  let score = IMPACT_POINTS[c.impact] + SOURCE_POINTS[c.sourceType];
  const goalMatch = goals.some((g) =>
    GOAL_CATEGORIES[g]?.includes(c.category) ||
    AVAILABLE_GOALS.find((d) => d.id === g)?.relatedActions.includes(c.actionType),
  );
  if (goalMatch) score += 15;
  if (c.effortMinutes <= 10) score += 5;
  return { ...c, score, priority: priorityFor(score) };
}

export function priorityFor(score: number): ActionPriority {
  if (score >= 55) return 'HIGH';
  if (score >= 35) return 'MEDIUM';
  return 'LOW';
}

function daysSince(iso: string | null, now: Date): number {
  return iso ? (now.getTime() - new Date(iso).getTime()) / DAY_MS : Infinity;
}

export function dedupCandidates(
  candidates: ScoredCandidate[],
  existing: BusinessAction[],
  now: Date = new Date(),
): ScoredCandidate[] {
  const seen = new Set<string>();
  return candidates.filter((c) => {
    if (seen.has(c.ruleId)) return false;
    seen.add(c.ruleId);
    const same = existing.filter((a) => a.ruleId === c.ruleId);
    if (same.some(isOpen)) return false;
    if (same.some((a) => a.status === 'COMPLETED' && daysSince(a.completedAt, now) < c.cooldownDays)) return false;
    if (same.some((a) => a.status === 'DISMISSED' && !a.metadata.auto_closed && daysSince(a.dismissedAt, now) < DISMISS_COOLDOWN_DAYS)) return false;
    return true;
  });
}

export function prioritize<T extends { score: number; ruleId: string }>(items: T[]): T[] {
  return [...items].sort((a, b) => b.score - a.score || a.ruleId.localeCompare(b.ruleId));
}

export interface SyncPlan {
  toInsert: ScoredCandidate[];
  toResolve: { action: BusinessAction; status: 'COMPLETED' | 'DISMISSED' }[];
}

const SELF_RESOLVING: ActionSourceType[] = ['BUSINESS_PROFILE', 'SOURCE_REQUIRED', 'VERIFIED_FINDING'];

// Data gaps and findings close only when the data changes; a click must never mark them done.
// Search Console findings ask for work whose effect only shows weeks later, so the owner can close them.
export function canMarkDone(action: BusinessAction): boolean {
  return !SELF_RESOLVING.includes(action.sourceType) || isGSCRule(action.ruleId);
}

export type ActionOutcome = 'executed' | 'data_completed' | 'dismissed' | 'open';

export function actionOutcome(action: BusinessAction): ActionOutcome {
  if (action.status === 'COMPLETED') return action.metadata.resolved_by === 'condition_met' ? 'data_completed' : 'executed';
  if (action.status === 'DISMISSED') return 'dismissed';
  return 'open';
}

// A Search Console finding that stops firing means the data moved, not that the owner did the work.
function autoCloseStatus(action: BusinessAction): 'COMPLETED' | 'DISMISSED' {
  if (isGSCRule(action.ruleId)) return 'DISMISSED';
  return SELF_RESOLVING.includes(action.sourceType) ? 'COMPLETED' : 'DISMISSED';
}

type SourceGate = 'hold' | 'dismiss' | null;

const hasFreshData = (s: SourceSnapshot) => s.sourceType === 'google_business'
  ? Boolean(s.lastSyncAt)
  : typeof s.metadata.analysis === 'object' && s.metadata.analysis !== null && 'https' in s.metadata.analysis;

// Without fresh data from its source a finding is neither proven fixed nor still valid:
// a syncing or failing source keeps it open, a removed source discards it without counting as done.
function sourceGate(ruleId: string, sources: SourceSnapshot[]): SourceGate {
  const find = (type: string) => sources.find((s) => s.sourceType === type);
  const gone = (s?: SourceSnapshot) => !s || s.status === 'disconnected';
  if (ruleId.startsWith('gbp_') || ruleId.startsWith('website_')) {
    const s = find(ruleId.startsWith('gbp_') ? 'google_business' : 'website');
    if (gone(s)) return 'dismiss';
    return s && s.status === 'connected' && hasFreshData(s) ? null : 'hold';
  }
  if (ruleId === 'connect_google_business_profile') return find('google_business')?.status === 'syncing' ? 'hold' : null;
  if (ruleId.startsWith('fix_source_connection:')) {
    const s = find(ruleId.slice('fix_source_connection:'.length));
    if (gone(s)) return 'dismiss';
    return s?.status === 'syncing' ? 'hold' : null;
  }
  return null;
}

// Open actions whose trigger no longer holds are closed: data gaps that were filled count as done.
export function planSync(
  business: BusinessRecord,
  sources: SourceSnapshot[],
  existing: BusinessAction[],
  now: Date = new Date(),
): SyncPlan {
  const candidates = evaluateBusinessState(business, sources, existing, now);
  const firing = new Set(candidates.map((c) => c.ruleId));
  // A failed read of Search Console says nothing about the findings, so they stay as they are.
  const gscUnreadable = sources.some((s) => s.sourceType === GSC_SOURCE && s.status === 'unavailable');
  const toResolve: SyncPlan['toResolve'] = [];
  for (const action of existing) {
    if (!isOpen(action) || firing.has(action.ruleId) || (gscUnreadable && isGSCRule(action.ruleId))) continue;
    const gate = sourceGate(action.ruleId, sources);
    if (gate === 'hold') continue;
    toResolve.push({ action, status: gate === 'dismiss' ? 'DISMISSED' : autoCloseStatus(action) });
  }
  return { toInsert: prioritize(dedupCandidates(candidates, existing, now)), toResolve };
}

export function dueDateFor(priority: ActionPriority, now: Date = new Date()): string {
  return new Date(now.getTime() + DUE_DAYS[priority] * DAY_MS).toISOString().slice(0, 10);
}

export function openActions(actions: BusinessAction[]): BusinessAction[] {
  return prioritize(actions.filter(isOpen));
}

export function selectTodayActions(actions: BusinessAction[], limit = TODAY_LIMIT): BusinessAction[] {
  const open = openActions(actions);
  const started = open.filter((a) => a.status === 'IN_PROGRESS');
  const ordered = [...started, ...open.filter((a) => a.status === 'PENDING')];
  const picked = ordered.slice(0, limit);
  // Today must always offer something doable without connecting a source.
  const doable = (a: BusinessAction) => a.sourceType !== 'SOURCE_REQUIRED';
  if (picked.length > 0 && !picked.some(doable)) {
    const swap = ordered.slice(limit).find(doable);
    if (swap) picked[picked.length - 1] = swap;
  }
  return picked;
}

// ─── Presentation helpers ───────────────────────────────────────────────────

export type ActionLang = 'es' | 'en';

export function localizeAction(action: BusinessAction, lang: ActionLang): ActionCopy {
  const copy = (action.metadata.copy as Record<string, ActionCopy> | undefined)?.[lang];
  if (copy) return copy;
  return { title: action.title, description: action.description, reason: action.reason, value: String(action.metadata.value ?? '') };
}

export function actionOrigin(sourceType: ActionSourceType): DataOrigin {
  switch (sourceType) {
    case 'VERIFIED_FINDING': return 'real';
    case 'BUSINESS_PROFILE':
    case 'GOAL_BASED':
    case 'FOLLOW_UP': return 'user_provided';
    case 'SOURCE_REQUIRED': return 'unavailable';
    // Findings come from a connected source (Google profile or analysed website).
    case 'GENERAL_BEST_PRACTICE': return 'general';
  }
}

const CTA_LABELS: Record<ActionLang, Record<ActionCta, string>> = {
  es: { start: 'Empezar', prepare: 'Preparar', complete: 'Completar', connect: 'Conectar', review: 'Revisar' },
  en: { start: 'Start', prepare: 'Prepare', complete: 'Complete', connect: 'Connect', review: 'Review' },
};

export function ctaLabel(action: BusinessAction, lang: ActionLang): string {
  const cta = (action.metadata.cta as ActionCta | undefined) ?? 'start';
  return CTA_LABELS[lang][cta] ?? CTA_LABELS[lang].start;
}

export const PRIORITY_LABELS: Record<ActionLang, Record<ActionPriority, string>> = {
  es: { HIGH: 'Alta', MEDIUM: 'Media', LOW: 'Baja' },
  en: { HIGH: 'High', MEDIUM: 'Medium', LOW: 'Low' },
};

// Profile and source actions are done in the app; everything else opens an execution checklist.
export function actionTarget(action: BusinessAction): string {
  const to = action.metadata.cta_to;
  return typeof to === 'string' && to.startsWith('/') ? to : `/ejecutar/${action.id}`;
}

export function actionToRecommendation(action: BusinessAction, lang: ActionLang = 'es'): Recommendation {
  const copy = localizeAction(action, lang);
  const verified = action.sourceType === 'VERIFIED_FINDING';
  return {
    id: action.id,
    businessId: action.businessId,
    title: copy.title,
    summary: copy.description,
    explanation: copy.description,
    reason: copy.reason,
    source: action.sourceReference,
    sourceType: verified ? 'google_business' : action.sourceType === 'GENERAL_BEST_PRACTICE' ? 'internal' : 'manual',
    sourceUpdatedAt: null,
    confidence: verified ? 'verified' : 'estimated',
    impact: action.impact,
    estimatedTimeMinutes: action.effortMinutes,
    status: action.status === 'COMPLETED' ? 'completed' : action.status === 'DISMISSED' ? 'dismissed' : action.status === 'IN_PROGRESS' ? 'in_progress' : 'new',
    actionType: action.actionType,
    createdAt: action.createdAt,
    dataMode: verified ? 'real' : 'estimated',
  };
}

// ─── History & reporting ────────────────────────────────────────────────────

export function withActionHistory<S extends { timeline: TimelineEvent[] }>(state: S, actions: BusinessAction[]): S {
  const fromActions = actionsToTimeline(actions);
  const ids = new Set(fromActions.map((e) => e.id));
  const timeline = [...fromActions, ...state.timeline.filter((e) => !ids.has(e.id))]
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  return { ...state, timeline };
}

export function actionsToTimeline(actions: BusinessAction[]): TimelineEvent[] {
  return actions
    .filter((a) => actionOutcome(a) === 'executed' && a.completedAt)
    .map((a) => ({
      id: `action-${a.id}`,
      type: 'action_completed' as const,
      title: a.title,
      timestamp: a.completedAt as string,
      actionType: a.actionType,
      impact: a.impact,
      durationMinutes: a.effortMinutes,
    }));
}

export interface ActionReport {
  executedThisWeek: number;
  dataCompletedThisWeek: number;
  dismissedThisWeek: number;
  pending: number;
  executedMinutesThisWeek: number;
  pendingMinutes: number;
  weeklyProgress: number | null;
  byCategory: { category: ActionCategory; executed: number; dataCompleted: number; pending: number }[];
  nextAction: BusinessAction | null;
  /** Activity in the categories that serve the primary goal. It is effort, not a measured result. */
  goalActivity: { goal: GoalId; closed: number; pending: number } | null;
}

export function weekStart(now: Date = new Date()): Date {
  const d = new Date(now);
  const offset = (d.getDay() + 6) % 7;
  d.setDate(d.getDate() - offset);
  d.setHours(0, 0, 0, 0);
  return d;
}

// Single source for progress shown on Hoy, Plan and Informes: this week's closures vs what is still open.
export function buildActionReport(actions: BusinessAction[], now: Date = new Date(), goal: GoalId | null = null): ActionReport {
  const start = weekStart(now).getTime();
  const inWeek = (at: string | null) => at !== null && new Date(at).getTime() >= start;
  const executed = actions.filter((a) => actionOutcome(a) === 'executed' && inWeek(a.completedAt));
  const dataCompleted = actions.filter((a) => actionOutcome(a) === 'data_completed' && inWeek(a.completedAt));
  const dismissed = actions.filter((a) => a.status === 'DISMISSED' && !a.metadata.auto_closed && inWeek(a.dismissedAt));
  const pending = actions.filter(isOpen);
  const done = executed.length + dataCompleted.length;
  const categories = Array.from(new Set([...executed, ...dataCompleted, ...pending].map((a) => a.category)));
  const minutes = (list: BusinessAction[]) => list.reduce((sum, a) => sum + a.effortMinutes, 0);
  return {
    executedThisWeek: executed.length,
    dataCompletedThisWeek: dataCompleted.length,
    dismissedThisWeek: dismissed.length,
    pending: pending.length,
    executedMinutesThisWeek: minutes(executed),
    pendingMinutes: minutes(pending),
    weeklyProgress: done + pending.length > 0 ? Math.round((done / (done + pending.length)) * 100) : null,
    byCategory: categories.map((category) => ({
      category,
      executed: executed.filter((a) => a.category === category).length,
      dataCompleted: dataCompleted.filter((a) => a.category === category).length,
      pending: pending.filter((a) => a.category === category).length,
    })),
    nextAction: selectTodayActions(actions, 1)[0] ?? null,
    goalActivity: goal && GOAL_CATEGORIES[goal]
      ? {
          goal,
          closed: [...executed, ...dataCompleted].filter((a) => GOAL_CATEGORIES[goal].includes(a.category)).length,
          pending: pending.filter((a) => GOAL_CATEGORIES[goal].includes(a.category)).length,
        }
      : null,
  };
}

export const CATEGORY_LABELS: Record<ActionLang, Record<ActionCategory, string>> = {
  es: { profile: 'Perfil', goals: 'Objetivos', content: 'Contenido', reputation: 'Reputación', visibility: 'Visibilidad', data: 'Datos', follow_up: 'Seguimiento' },
  en: { profile: 'Profile', goals: 'Goals', content: 'Content', reputation: 'Reputation', visibility: 'Visibility', data: 'Data', follow_up: 'Follow-up' },
};
