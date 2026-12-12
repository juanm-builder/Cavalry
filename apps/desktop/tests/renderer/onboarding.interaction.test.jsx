import React from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { GuidedTourModal } from '../../src/renderer/features/onboarding/GuidedTourModal.jsx';
import { SetupChecklistPanel } from '../../src/renderer/features/onboarding/SetupChecklist.jsx';

describe('Onboarding', () => {
  it('keeps one tour step tabbable and moves keyboard focus with the active step', async () => {
    const user = userEvent.setup();
    const onSkip = vi.fn();
    const onComplete = vi.fn();
    render(<GuidedTourModal onSkip={onSkip} onComplete={onComplete} />);

    expect(document.activeElement).toBe(screen.getByRole('dialog'));
    const steps = within(screen.getByRole('group', { name: 'Tour steps' })).getAllByRole('button');
    expect(steps.filter((step) => step.tabIndex === 0)).toEqual([steps[0]]);
    steps[0].focus();
    await user.keyboard('{ArrowRight}');
    expect(document.activeElement).toBe(steps[1]);
    expect(steps[1].getAttribute('aria-current')).toBe('step');
    expect(steps[0].tabIndex).toBe(-1);
    await user.keyboard('{ArrowLeft}{ArrowLeft}');
    expect(document.activeElement).toBe(steps[0]);
    await user.click(steps.at(-1));
    await user.click(screen.getByRole('button', { name: 'Start setup' }));
    expect(onComplete).toHaveBeenCalledOnce();
    expect(onSkip).not.toHaveBeenCalled();
  });

  it('announces setup progress and restores focus when the guide closes', () => {
    render(<button type="button">Open guide</button>);
    const open = screen.getByRole('button', { name: 'Open guide' });
    open.focus();
    const guide = render(
      <SetupChecklistPanel
        checklist={{
          completedCount: 1,
          totalCount: 2,
          items: [
            { id: 'account', label: 'Add an account', complete: true },
            { id: 'entry', label: 'Add a transaction', complete: false }
          ]
        }}
      />
    );
    expect(document.activeElement).toBe(screen.getByRole('dialog', { name: 'Setup guide' }));
    const progress = screen.getByRole('progressbar', { name: 'Setup progress' });
    expect(progress.getAttribute('aria-valuetext')).toBe('1 of 2 completed');
    expect(screen.getByRole('button', { name: /Add an account.*completed/ })).not.toBeNull();
    guide.unmount();
    expect(document.activeElement).toBe(open);
  });

  it('leaves Escape to a modal opened over the setup guide', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <SetupChecklistPanel
        checklist={{ completedCount: 0, totalCount: 1, items: [] }}
        onClose={onClose}
      />
    );
    const modal = render(<section aria-modal="true" role="dialog" />);
    await user.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();
    modal.unmount();
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledOnce();
  });
});
