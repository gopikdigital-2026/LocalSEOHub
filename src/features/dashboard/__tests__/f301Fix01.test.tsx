// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BusinessAction } from '../../actions/types';

const env = vi.hoisted(() => ({
  locked: false,
  navigate: vi.fn(),
  start: vi.fn(),
  complete: vi.fn(),
  dismiss: vi.fn(),
  auth: { session: null as unknown, loading: true },
  workspaceProps: null as null | { onCompleted?: () => void },
}));

const BIZ = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const business = {
  id: BIZ, user_id: 'u', name: 'N', category: 'C', city: 'X', website: '', phone: '', schedule: '', target_audience: '',
  services: ['s'], primary_goal: 'more_reviews', secondary_goals: [], onboarding_completed: true,
  onboarding_completed_at: '2026-01-01T00:00:00Z', legacy_memory_migrated_at: null,
  created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
};
const action = {
  id: 'a1', businessId: BIZ, userId: 'u', ruleId: 'create_weekly_post', actionType: 'create_content', category: 'content',
  title: 't', description: 'd', reason: 'r', sourceType: 'GENERAL_BEST_PRACTICE', sourceReference: '', priority: 'MEDIUM',
  score: 40, impact: 'medium', effortMinutes: 10, status: 'PENDING', dueDate: null, metadata: {},
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', startedAt: null, completedAt: null, dismissedAt: null,
} as BusinessAction;

vi.mock('../../../lib/supabase', () => ({ supabase: {} }));
vi.mock('react-router-dom', () => ({
  useNavigate: () => env.navigate, useParams: () => ({ recommendationId: 'a1' }), Link: ({ children }: { children: unknown }) => children,
}));
vi.mock('../../../lib/i18n', () => ({ useI18n: () => ({ lang: 'es' }) }));
vi.mock('../../business-memory/BusinessContext', () => ({
  useBusiness: () => ({ currentBusiness: business, businessId: BIZ, loading: false, error: null, updateBusiness: vi.fn() }),
}));
vi.mock('../../business-memory/repository', () => ({ createMemoryRepository: () => ({ load: () => ({ profile: { name: 'N', category: 'C', city: 'X' } }) }) }));
vi.mock('../../reality-engine/repositories', () => ({ loadSources: async () => [] }));
vi.mock('../../actions/ActionsContext', () => ({
  useActions: () => ({
    actions: [action], loading: false, error: null, ready: true, milestones: {}, firstSuccess: null, clearFirstSuccess: vi.fn(),
    ensureFresh: vi.fn(), refresh: vi.fn(), start: env.start, complete: env.complete, dismiss: env.dismiss, locked: env.locked,
  }),
}));
vi.mock('../../actions/repository', () => ({ getAction: vi.fn() }));
vi.mock('../../../services/analytics/v2Analytics', () => ({
  trackRecommendationViewed: vi.fn(), trackWorkspaceOpen: vi.fn(), trackWorkspaceClose: vi.fn(),
  trackOnboardingStarted: vi.fn(), trackOnboardingStepCompleted: vi.fn(),
}));
vi.mock('../../billing/BillingNotices', () => ({ PaywallNotice: () => null, PlanCard: () => null, TrialStartCard: () => null }));
vi.mock('../../billing/BillingContext', () => ({ useBilling: () => ({ status: null, hasPremium: false, refresh: vi.fn() }) }));
vi.mock('../../activation/ActivationNotices', () => ({ FirstPlanIntro: () => null, FirstSuccessNotice: () => null }));
vi.mock('../../weekly-content/WeeklyContentCard', () => ({ default: () => null }));
vi.mock('../../prepared-replies/PreparedRepliesCard', () => ({ default: () => null }));
vi.mock('../../today-intelligence/TodayPriorities', () => ({ default: () => null }));
vi.mock('../DashboardHeader', () => ({ default: () => null }));
vi.mock('../BusinessHealthCard', () => ({ default: () => null }));
vi.mock('../AIInsights', () => ({ default: () => null }));
vi.mock('../CompetitorAlerts', () => ({ default: () => null }));
vi.mock('../GrowthTimeline', () => ({ default: () => null }));
vi.mock('../QuickActions', () => ({ default: () => null }));
vi.mock('../BusinessSnapshot', () => ({ default: () => null }));
vi.mock('../../improvement/ImprovementPanel', () => ({ default: () => null }));
vi.mock('../../execution/workspaces', () => {
  const capture = (p: { onCompleted?: () => void }) => { env.workspaceProps = p; return null; };
  return { ReviewWorkspace: capture, PostWorkspace: capture, ProfileWorkspace: capture, ContentWorkspace: capture };
});
vi.mock('../../../hooks/useAuth', () => ({ useAuth: () => env.auth }));
vi.mock('../../first-value/repository', () => ({
  createFirstValueRepository: () => ({ load: () => new Promise(() => {}), save: vi.fn() }),
  createDefaultState: vi.fn(),
}));
vi.mock('../../../App', () => ({ getPendingBusinessName: () => null }));

const { default: TodayPage } = await import('../../../app-v2/routes/TodayPage');
const { default: ExecutionPage } = await import('../../execution/ExecutionPage');
const { default: FirstValueFlow } = await import('../../first-value/FirstValueFlow');

let root: Root;
let host: HTMLDivElement;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function render(el: React.ReactElement) {
  await act(async () => { root.render(el); });
  await act(async () => { await Promise.resolve(); });
}
const card = () => host.querySelector('[data-testid="today-action"]') as HTMLElement;
const buttons = () => Array.from(card().querySelectorAll('button'));
const byText = (t: string) => buttons().find((b) => b.textContent?.includes(t)) as HTMLButtonElement;
const dismissBtn = () => card().querySelector('button[aria-label="Descartar"]') as HTMLButtonElement;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  env.locked = false;
  env.navigate.mockReset();
  env.start.mockReset().mockResolvedValue(undefined);
  env.complete.mockReset().mockResolvedValue(undefined);
  env.dismiss.mockReset().mockResolvedValue(undefined);
  env.workspaceProps = null;
  env.auth = { session: null, loading: true };
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe('F3-01-FIX01 · D1 Hoy read-only missions', () => {
  it('premium: main CTA keeps its label, starts the mission, then navigates', async () => {
    await render(<TodayPage />);
    const cta = buttons()[0];
    expect(cta.textContent).not.toContain('Ver');
    await act(async () => { cta.click(); });
    expect(env.start).toHaveBeenCalledTimes(1);
    expect(env.navigate).toHaveBeenCalledWith('/ejecutar/a1');
  });

  it('expired trial: CTA reads "Ver" and opens the detail without starting it', async () => {
    env.locked = true;
    await render(<TodayPage />);
    const cta = buttons()[0];
    expect(cta.textContent).toContain('Ver');
    await act(async () => { cta.click(); });
    expect(env.start).not.toHaveBeenCalled();
    expect(env.complete).not.toHaveBeenCalled();
    expect(env.dismiss).not.toHaveBeenCalled();
    expect(env.navigate).toHaveBeenCalledWith('/ejecutar/a1');
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it('expired trial: the detail opens without writes and offers no manual completion', async () => {
    env.locked = true;
    await render(<ExecutionPage />);
    expect(env.workspaceProps).not.toBeNull();
    expect(env.workspaceProps?.onCompleted).toBeUndefined();
    expect(env.start).not.toHaveBeenCalled();
    expect(env.complete).not.toHaveBeenCalled();
  });

  it('premium: the detail still offers manual completion', async () => {
    await render(<ExecutionPage />);
    expect(typeof env.workspaceProps?.onCompleted).toBe('function');
  });
});

describe('F3-01-FIX01 · D4 blocked buttons', () => {
  it('expired trial: complete and dismiss are disabled and never write', async () => {
    env.locked = true;
    await render(<TodayPage />);
    const done = byText('Marcar como completada');
    expect(done.disabled).toBe(true);
    expect(dismissBtn().disabled).toBe(true);
    await act(async () => { done.click(); dismissBtn().click(); });
    expect(env.complete).not.toHaveBeenCalled();
    expect(env.dismiss).not.toHaveBeenCalled();
  });

  it('premium: complete and dismiss stay enabled and work', async () => {
    await render(<TodayPage />);
    expect(byText('Marcar como completada').disabled).toBe(false);
    await act(async () => { byText('Marcar como completada').click(); });
    await act(async () => { dismissBtn().click(); });
    expect(env.complete).toHaveBeenCalledTimes(1);
    expect(env.dismiss).toHaveBeenCalledTimes(1);
  });
});

describe('F3-01-FIX01 · D3 onboarding session message', () => {
  it('while the session is restoring it shows loading, not "Sesión no disponible"', async () => {
    env.auth = { session: null, loading: true };
    await render(<FirstValueFlow />);
    expect(host.textContent).not.toContain('Sesión no disponible');
    expect(host.textContent).toContain('Cargando');
  });

  it('with no session at all it still shows the sign-in prompt', async () => {
    env.auth = { session: null, loading: false };
    await render(<FirstValueFlow />);
    expect(host.textContent).toContain('Sesión no disponible');
  });

  it('with a restored session it goes past the session check', async () => {
    env.auth = { session: { user: { id: 'u', user_metadata: {} } }, loading: false };
    await render(<FirstValueFlow />);
    expect(host.textContent).not.toContain('Sesión no disponible');
  });
});
