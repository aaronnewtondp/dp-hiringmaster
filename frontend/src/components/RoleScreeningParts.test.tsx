import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Application } from '../types/index.ts';
import { b2bApp, F_QUESTIONS, roleScreening } from '../test/roleScreeningFixtures.ts';

let canHR = true;
vi.mock('../contexts/AuthContext.tsx', () => ({ useAuth: () => ({ canHR }) }));
const rerun = vi.fn();
vi.mock('../services/api.ts', () => ({
  applicationsApi: { portfolioReview: vi.fn(), rerunPortfolio: vi.fn(), rerunRoleScreening: (id: string) => rerun(id) },
}));
vi.mock('react-hot-toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));

import ResumeIQPanel from './ResumeIQPanel.tsx';
import { HrScreenResultLine, QuestionVerdict } from './RoleScreeningParts.tsx';

const mount = (a: Application) => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}><ResumeIQPanel app={a} /></QueryClientProvider>);
};
beforeEach(() => { canHR = true; rerun.mockReset(); rerun.mockResolvedValue({ data: {} }); });

describe('QuestionVerdict', () => {
  it('shows the chip, reason and the guide key for a matched question', () => {
    render(<QuestionVerdict app={b2bApp()} question={F_QUESTIONS.F3} />);
    const chip = screen.getByText('FAIL');
    expect(chip).toHaveClass('bg-red-100');
    expect(chip.getAttribute('title')).toContain('Buildings only, no industry');
    expect(screen.getByText('Buildings only.')).toBeInTheDocument();
    expect(screen.getByText('Guide answer key')).toBeInTheDocument();
  });
  it('matches by wording when the stored title drifted, and marks F6 as outside the gate', () => {
    render(<QuestionVerdict app={b2bApp()} question="Travel: This role involves... What share of your time could you spend travelling?" />);
    expect(screen.getByText('PASS')).toBeInTheDocument();
    expect(screen.getByText('(not part of the gate)')).toBeInTheDocument();
    expect(screen.getByText('(decided by rule)')).toBeInTheDocument();
  });
  it('renders nothing for a non-screening question, a null result or a failed result', () => {
    const { container, rerender } = render(<QuestionVerdict app={b2bApp()} question="Mention any relevant qualifications" />);
    expect(container).toBeEmptyDOMElement();
    rerender(<QuestionVerdict app={b2bApp({ role_screening: null })} question={F_QUESTIONS.F1} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<QuestionVerdict app={b2bApp({ role_screening: roleScreening({ status: 'failed' }) })} question={F_QUESTIONS.F1} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('HrScreenResultLine', () => {
  it('says pass to Mansi / fail, and flags two pre-call red flags', () => {
    const { rerender } = render(<HrScreenResultLine rs={roleScreening({ hrScreenResult: 'pass_to_mansi' })} />);
    expect(screen.getByText('Pass to Mansi')).toHaveClass('bg-green-100');
    rerender(<HrScreenResultLine rs={roleScreening({ redFlags: ['a', 'b'], missingQuestions: ['F2'] })} />);
    expect(screen.getByText('Fail')).toHaveClass('bg-red-100');
    expect(screen.getByText(/send to Mansi before the HR call/)).toBeInTheDocument();
    expect(screen.getByText(/No answer on file for F2/)).toBeInTheDocument();
  });
  it('renders nothing without a completed result', () => {
    const { container } = render(<HrScreenResultLine rs={null} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('ResumeIQPanel — role screening sections', () => {
  it('shows base, each deduction with its reason, the caps and the final score', () => {
    mount(b2bApp());
    const sec = screen.getByTestId('role-screening-adjustments');
    expect(within(sec).getByText('7.4')).toBeInTheDocument();
    expect(within(sec).getByText('Question F2 (FLAG)')).toBeInTheDocument();
    expect(within(sec).getByText('−0.5')).toBeInTheDocument();
    expect(within(sec).getByText('Question F3 (FAIL)')).toBeInTheDocument();
    expect(within(sec).getByText('−2')).toBeInTheDocument();
    expect(within(sec).getByText('A Fail on a gating question caps the score at 4.')).toBeInTheDocument();
    expect(within(sec).getByText('A cap lowered it.')).toBeInTheDocument();
    expect(within(sec).getByText('4.0')).toBeInTheDocument();
  });
  it('lists hits with their quote, the unverified items and the red flags', () => {
    mount(b2bApp());
    const sec = screen.getByTestId('not-hiring-check');
    expect(within(sec).getByText(/N1 — Hasn't sold to industry/)).toBeInTheDocument();
    expect(within(sec).getByText(/sold only to residential buildings/)).toBeInTheDocument();
    expect(within(sec).getByText(/Not verified/)).toBeInTheDocument();
    expect(within(sec).getByText('Not found: N8.')).toBeInTheDocument();
    expect(within(sec).getByText(/Leadership role under 18 months/)).toBeInTheDocument();
  });
  it('is completely absent for a role without a screening profile (role_screening null)', () => {
    mount(b2bApp({ role_screening: null, role_screening_profile: null }));
    expect(screen.queryByTestId('role-screening-adjustments')).not.toBeInTheDocument();
    expect(screen.queryByTestId('not-hiring-check')).not.toBeInTheDocument();
    expect(screen.queryByText(/Re-run role screening/)).not.toBeInTheDocument();
    expect(screen.getAllByRole('row')).toHaveLength(8);
  });
  it('offers Re-run before any result exists, and calls the route', async () => {
    mount(b2bApp({ role_screening: null }));
    expect(screen.getByText(/Not run yet/)).toBeInTheDocument();
    fireEvent.click(screen.getByText('Re-run role screening'));
    await waitFor(() => expect(rerun).toHaveBeenCalledWith('A0100'));
  });
  it('hides Re-run from a person outside HR-tier', () => {
    canHR = false;
    mount(b2bApp());
    expect(screen.queryByText('Re-run role screening')).not.toBeInTheDocument();
  });
  it('says a failed run applied nothing, and keeps an earlier result visible with the error', () => {
    mount(b2bApp({ role_screening: roleScreening({ status: 'failed', base: null, final: null, message: 'The reviewer was busy.' }) }));
    expect(screen.getByText(/Could not complete: The reviewer was busy\./)).toBeInTheDocument();
    mount(b2bApp({ role_screening: roleScreening({ lastError: { message: 'timeout', at: '2026-12-09T11:00:00Z' } }) }));
    expect(screen.getByText(/latest re-run did not complete \(timeout\)/)).toBeInTheDocument();
  });
  it('shows an API error toast message path without crashing', async () => {
    rerun.mockRejectedValue({ response: { data: { error: 'Application is not scored yet' } } });
    mount(b2bApp());
    fireEvent.click(screen.getByText('Re-run role screening'));
    await waitFor(() => expect(rerun).toHaveBeenCalled());
  });
});
