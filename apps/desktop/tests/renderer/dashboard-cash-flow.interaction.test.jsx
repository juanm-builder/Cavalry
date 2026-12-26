import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { DashboardCashFlow } from '../../src/renderer/features/dashboard/DashboardCashFlow.jsx';
import { HIDDEN_AMOUNT } from '../../src/renderer/shared/amount-privacy.js';

const points = [
  { key: 'a', label: 'January', tick: 'Jan', inflow: 0, outflow: 0, net: 0, running: 0, count: 0 },
  {
    key: 'b',
    label: 'February',
    tick: 'Feb',
    inflow: 3,
    outflow: 18,
    net: -15,
    running: -15,
    count: 2
  },
  { key: 'c', label: 'March', tick: 'Mar', inflow: 25, outflow: 0, net: 25, running: 10, count: 1 }
];

function setup(overrides = {}) {
  const onDetails = vi.fn();
  const { container } = render(
    <DashboardCashFlow
      points={points}
      period="yearly"
      formatMoney={(amount) => '$' + amount.toFixed(2)}
      onDetails={onDetails}
      {...overrides}
    />
  );
  const slider = screen.getByRole('slider', { name: 'Explore cash flow by date' });
  vi.spyOn(slider, 'getBoundingClientRect').mockReturnValue({ left: 50, width: 200 });
  return { slider, container, onDetails };
}

describe('Dashboard cash flow', () => {
  it('tracks the nearest date across the plot and opens details at the last inspected point', () => {
    const { slider, onDetails } = setup();
    fireEvent.pointerMove(slider, { clientX: 51, clientY: 95 });
    expect(screen.getByRole('tooltip').textContent).toContain('No records');
    fireEvent.pointerMove(slider, { clientX: 140, clientY: 5 });
    const tip = within(screen.getByRole('tooltip'));
    expect(tip.getByText('February')).toBeTruthy();
    expect(tip.getByText('+$3.00')).toBeTruthy();
    expect(tip.getByText('−$18.00').style.color).toBe('var(--minus)');
    expect(tip.getAllByText('−$15.00')).toHaveLength(2);
    fireEvent.pointerLeave(slider, { pointerType: 'mouse' });
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(slider.value).toBe('2');
    fireEvent.click(screen.getByRole('button', { name: 'Monthly details' }));
    expect(onDetails).toHaveBeenCalledWith(1);
  });

  it('keeps a tap visible until the next outside press and hides amounts in accessible text', () => {
    const { slider, container } = setup({ hidden: true });
    fireEvent.pointerDown(slider, { pointerType: 'touch', clientX: 150 });
    fireEvent.pointerLeave(slider, { pointerType: 'touch' });
    expect(screen.getByRole('tooltip').textContent).toContain(HIDDEN_AMOUNT);
    expect(slider.getAttribute('aria-valuetext')).toBe('February, Amounts hidden');
    expect(container.innerHTML).not.toContain('$');
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('supports a single day without invalid coordinates or a fabricated trend', () => {
    const { slider, container, onDetails } = setup({
      period: 'weekly',
      points: points.slice(0, 1)
    });
    fireEvent.pointerMove(slider, { clientX: 215 });
    expect(container.innerHTML).not.toMatch(/NaN|Infinity/);
    expect(slider.value).toBe('0');
    fireEvent.keyDown(slider, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Daily details' }));
    expect(onDetails).toHaveBeenCalledWith(0);
  });
});
