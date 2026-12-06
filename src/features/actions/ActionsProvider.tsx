import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useBusiness } from '../business-memory/BusinessContext';
import { loadSources } from '../reality-engine/repositories';
import { loadGSCStats } from '../reality-engine/gscStatsRepository';
import { gscUnavailableSnapshot, toGSCSnapshot } from './gscRules';
import {
  trackRecommendationCompleted,
  trackRecommendationDismissed,
  trackRecommendationGenerated,
  trackRecommendationStarted,
} from '../../services/analytics/v2Analytics';
import { loadMilestones } from '../activation/repository';
import { advanceActivation } from '../activation/service';
import type { ActivationEvent, Milestones } from '../activation/milestones';
import { ActionsContext, type ActionsContextValue } from './ActionsContext';
import { canMarkDone, openActions } from './engine';
import { useI18n } from '../../lib/i18n';
import { syncActions, transitionAction, loadActions } from './repository';
import { hideSatisfiedProfileActions } from './readOnlyView';
import type { BusinessAction, SourceSnapshot } from './types';
import { useBilling } from '../billing/BillingContext';
import { PremiumRequiredError } from '../billing/model';

function fingerprint(updatedAt: string, sources: SourceSnapshot[]): string {
  return [updatedAt, ...sources.map((s) => `${s.sourceType}:${s.status}:${s.lastSyncAt ?? ''}`).sort()].join('|');
}

// Search Console is optional: when it cannot be read, the other sources still drive the actions.
async function loadGSCSnapshot(businessId: string): Promise<SourceSnapshot | null> {
  try {
    return toGSCSnapshot(await loadGSCStats(businessId));
  } catch {
    return gscUnavailableSnapshot();
  }
}

async function loadSourceSnapshots(businessId: string): Promise<SourceSnapshot[]> {
  const [rows, gsc] = await Promise.all([loadSources(businessId), loadGSCSnapshot(businessId)]);
  const snapshots: SourceSnapshot[] = rows.map((s) => (
    s.source_type === 'google_business'
      ? { sourceType: s.source_type, status: s.status, lastSyncAt: s.verified_at, metadata: s.verified_profile ?? {} }
      : { sourceType: s.source_type, status: s.status, lastSyncAt: s.last_sync_at, metadata: s.metadata ?? {} }
  ));
  return gsc ? [...snapshots, gsc] : snapshots;
}

export default function ActionsProvider({ children }: { children: React.ReactNode }) {
  const { currentBusiness, userId } = useBusiness();
  const { hasPremium, error: billingError, refresh: refreshBilling } = useBilling();
  const billingSettled = hasPremium !== null || billingError;
  const canWrite = hasPremium === true;
  const { lang } = useI18n();
  const [actions, setActions] = useState<BusinessAction[]>([]);
  const [recentlyResolved, setRecentlyResolved] = useState<BusinessAction[]>([]);
  const [loading, setLoading] = useState(false);
  const [readyFor, setReadyFor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [milestones, setMilestones] = useState<Milestones | null>(null);
  const [firstSuccess, setFirstSuccess] = useState<BusinessAction | null>(null);
  const lastSynced = useRef<string | null>(null);
  const inFlight = useRef<Promise<void> | null>(null);
  const milestonesRef = useRef<Milestones>({});
  const latestBusinessId = useRef<string | null>(null);
  latestBusinessId.current = currentBusiness?.id ?? null;

  const activate = useCallback(async (event: ActivationEvent, action: BusinessAction | null = null) => {
    if (!userId || !currentBusiness?.onboarding_completed) return [];
    try {
      const res = await advanceActivation(userId, currentBusiness, milestonesRef.current, event, action);
      milestonesRef.current = res.milestones;
      setMilestones(res.milestones);
      return res.added;
    } catch (err) {
      if (import.meta.env.DEV) console.error('[activation] milestone save failed:', err);
      return [];
    }
  }, [userId, currentBusiness]);

  const run = useCallback(async (force: boolean) => {
    if (!currentBusiness?.onboarding_completed || !billingSettled) return;
    // Wait for a running sync instead of reusing it: it may have read data from before the latest save.
    while (inFlight.current) await inFlight.current;
    const job = (async () => {
      setLoading(true);
      try {
        if (!canWrite) {
          // Without a trial or subscription nothing is written; filled profile gaps are only hidden on screen.
          const businessId = currentBusiness.id;
          const saved = await loadActions(businessId);
          let visible = saved;
          try {
            visible = hideSatisfiedProfileActions(currentBusiness, await loadSourceSnapshots(businessId), saved);
          } catch {
            visible = saved;
          }
          if (latestBusinessId.current !== businessId) return;
          setActions(visible);
          lastSynced.current = null;
          setError(null);
          return;
        }
        const sources = await loadSourceSnapshots(currentBusiness.id);
        const fp = fingerprint(currentBusiness.updated_at, sources);
        if (!force && fp === lastSynced.current) return;
        const result = await syncActions(currentBusiness, sources);
        lastSynced.current = fp;
        result.inserted.forEach(trackRecommendationGenerated);
        if (result.resolved.length > 0) setRecentlyResolved(result.resolved);
        setActions(result.actions);
        setError(null);
        void activate({ type: 'recommendations_available', count: openActions(result.actions).length });
      } catch {
        // A trial that ended mid-session makes the server reject writes; show the locked view, not a failure.
        const billing = await refreshBilling();
        if (billing && !billing.hasPremium) {
          setError(null);
          return;
        }
        setError(lang === 'en'
          ? 'We could not load your actions. Please try again in a few seconds.'
          : 'No hemos podido cargar tus acciones. Inténtalo de nuevo en unos segundos.');
      } finally {
        setLoading(false);
        setReadyFor(currentBusiness.id);
        inFlight.current = null;
      }
    })();
    inFlight.current = job;
    return job;
  }, [currentBusiness, activate, billingSettled, canWrite, lang, refreshBilling]);

  useEffect(() => {
    if (!currentBusiness) {
      setActions([]);
      setMilestones(null);
      milestonesRef.current = {};
      lastSynced.current = null;
      return;
    }
    run(false);
  }, [currentBusiness, run]);

  const businessKey = currentBusiness?.id ?? null;
  useEffect(() => {
    if (!userId || !businessKey) return;
    let active = true;
    loadMilestones(userId, businessKey)
      .then((m) => { if (active) { milestonesRef.current = m; setMilestones(m); } })
      .catch(() => { if (active) setMilestones(null); });
    return () => { active = false; };
  }, [userId, businessKey]);

  const replace = (updated: BusinessAction) =>
    setActions((prev) => prev.map((a) => (a.id === updated.id ? updated : a)));

  const transition = useCallback(async (action: BusinessAction, to: 'IN_PROGRESS' | 'COMPLETED' | 'DISMISSED') => {
    if (!canWrite) throw new PremiumRequiredError();
    if (to === 'COMPLETED' && !canMarkDone(action)) throw new Error('resolves_with_data');
    let updated: BusinessAction;
    try {
      updated = await transitionAction(action.id, to);
    } catch (err) {
      const billing = await refreshBilling();
      if (billing && !billing.hasPremium) throw new PremiumRequiredError();
      throw err;
    }
    replace(updated);
    if (updated.status !== to) return;
    if (to === 'IN_PROGRESS') {
      trackRecommendationStarted(updated);
      void activate({ type: 'action_started', action: updated }, updated);
    }
    if (to === 'COMPLETED') {
      trackRecommendationCompleted(updated);
      const added = await activate({ type: 'action_completed', action: updated }, updated);
      if (added.includes('first_action_completed')) setFirstSuccess(updated);
    }
    if (to === 'DISMISSED') trackRecommendationDismissed(updated);
    if (to !== 'IN_PROGRESS') await run(true);
  }, [run, activate, canWrite, refreshBilling]);

  const value = useMemo<ActionsContextValue>(() => ({
    actions,
    loading,
    ready: readyFor !== null && readyFor === businessKey,
    error,
    locked: hasPremium === false,
    milestones,
    firstSuccess,
    clearFirstSuccess: () => setFirstSuccess(null),
    recentlyResolved,
    clearRecentlyResolved: () => setRecentlyResolved([]),
    ensureFresh: () => run(false),
    refresh: () => run(true),
    start: (a) => transition(a, 'IN_PROGRESS'),
    complete: (a) => transition(a, 'COMPLETED'),
    dismiss: (a) => transition(a, 'DISMISSED'),
  }), [actions, loading, readyFor, businessKey, error, hasPremium, milestones, firstSuccess, recentlyResolved, run, transition]);

  return <ActionsContext.Provider value={value}>{children}</ActionsContext.Provider>;
}
