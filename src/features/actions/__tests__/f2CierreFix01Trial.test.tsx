// @vitest-environment jsdom
import { act as reactAct, useContext } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BusinessRecord } from '../../business-memory/businessRecord';
import type { BusinessAction } from '../types';

const env = vi.hoisted(() => ({
  hasPremium: true as boolean | null,
  serverPremium: false,
  refresh: vi.fn(),
  loadActions: vi.fn(),
  syncActions: vi.fn(),
  transitionAction: vi.fn(),
}));

const BIZ = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const business: BusinessRecord = {
  id: BIZ, user_id: 'u', name: 'N', category: 'C', city: 'X',
  website: '', phone: '', schedule: '', target_audience: '', services: [],
  primary_goal: 'more_reviews', secondary_goals: [],
  onboarding_completed: true, onboarding_completed_at: '2026-01-01T00:00:00Z', legacy_memory_migrated_at: null,
  created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
};
const action = {
  id: 'a1', businessId: BIZ, userId: 'u', ruleId: 'create_weekly_post', actionType: 'create_content', category: 'content',
  title: 't', description: 'd', reason: 'r', sourceType: 'GENERAL_BEST_PRACTICE', sourceReference: '', priority: 'MEDIUM',
  score: 40, impact: 'medium', effortMinutes: 10, status: 'PENDING', dueDate: null, metadata: {},
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', startedAt: null, completedAt: null, dismissedAt: null,
} as BusinessAction;

vi.mock('../../../lib/supabase', () => ({ supabase: {} }));
vi.mock('../../business-memory/BusinessContext', () => ({ useBusiness: () => ({ currentBusiness: business, userId: 'u' }) }));
vi.mock('../../billing/BillingContext', () => ({ useBilling: () => ({ hasPremium: env.hasPremium, error: false, refresh: env.refresh }) }));
vi.mock('../../../lib/i18n', () => ({ useI18n: () => ({ lang: 'es' }) }));
vi.mock('../../activation/repository', () => ({ loadMilestones: async () => ({}) }));
vi.mock('../../activation/service', () => ({ advanceActivation: async () => ({ milestones: {}, added: [] }) }));
vi.mock('../../../services/analytics/v2Analytics', () => ({
  trackRecommendationCompleted: vi.fn(), trackRecommendationDismissed: vi.fn(), trackRecommendationGenerated: vi.fn(), trackRecommendationStarted: vi.fn(),
}));
vi.mock('../../reality-engine/repositories', () => ({ loadSources: async () => [] }));
vi.mock('../../reality-engine/gscStatsRepository', () => ({ loadGSCStats: async () => { throw new Error('n/a'); } }));
vi.mock('../repository', () => ({ loadActions: env.loadActions, syncActions: env.syncActions, transitionAction: env.transitionAction }));

import ActionsProvider from '../ActionsProvider';
import { ActionsContext, type ActionsContextValue } from '../ActionsContext';
import { PremiumRequiredError } from '../../billing/model';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('F2-CIERRE-FIX01 · D5 trial ends mid-session', () => {
  let host: HTMLDivElement;
  let root: Root;
  let ctx: ActionsContextValue;
  function Probe() { ctx = useContext(ActionsContext); return null; }
  const render = async () => {
    await reactAct(async () => { root.render(<ActionsProvider><Probe /></ActionsProvider>); });
    await reactAct(async () => { await new Promise((r) => setTimeout(r, 0)); });
  };

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    env.hasPremium = true;
    env.serverPremium = false;
    env.refresh.mockReset().mockImplementation(async () => {
      env.hasPremium = env.serverPremium;
      return { hasPremium: env.serverPremium };
    });
    env.loadActions.mockReset().mockResolvedValue([action]);
    env.syncActions.mockReset().mockRejectedValue(new Error('new row violates row-level security policy'));
    env.transitionAction.mockReset().mockRejectedValue(new Error('new row violates row-level security policy'));
  });
  afterEach(() => { reactAct(() => root.unmount()); host.remove(); });

  it('11a. a rejected sync after the trial ended shows the locked view, not a generic error', async () => {
    await render();
    expect(env.refresh).toHaveBeenCalled();
    expect(ctx.error).toBeNull();
    await render();
    expect(ctx.locked).toBe(true);
    expect(ctx.actions).toEqual([action]);
    expect(env.loadActions).toHaveBeenCalled();
  });

  it('11b. a rejected action change after the trial ended raises the premium-required error', async () => {
    env.syncActions.mockResolvedValue({ actions: [action], inserted: [], resolved: [] });
    await render();
    await expect(ctx.complete(action)).rejects.toBeInstanceOf(PremiumRequiredError);
  });

  it('11c. with the trial still active, a real failure keeps the generic error', async () => {
    env.serverPremium = true;
    await render();
    expect(ctx.error).toMatch(/No hemos podido cargar tus acciones/);
    expect(ctx.locked).toBe(false);
    env.syncActions.mockResolvedValue({ actions: [action], inserted: [], resolved: [] });
    await reactAct(async () => { await ctx.refresh(); });
    await expect(ctx.complete(action)).rejects.not.toBeInstanceOf(PremiumRequiredError);
  });
});
