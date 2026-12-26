import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useAmountVisibility } from '../../app/AmountVisibilityProvider.jsx';
import { HIDDEN_AMOUNT } from '../../shared/amount-privacy.js';
import { Icon } from './DashboardElements.jsx';
import './cash-flow.css';

function timelineTicks(length, period) {
  if (length <= 7) return Array.from({ length }, (_, index) => index);
  const step = period === 'yearly' ? 2 : Math.max(2, Math.round(length / 5));
  const ticks = [0];
  const first = period === 'yearly' ? step : step - 1;
  for (let index = first; index < length - 1 - step / 2; index += step) ticks.push(index);
  return [...ticks, length - 1];
}

function plotCoordinates(points) {
  const values = points.map((point) => point.running);
  const high = Math.max(0, ...values);
  const low = Math.min(0, ...values);
  const y = (value) => (high === low ? 50 : 6 + ((high - value) * 88) / (high - low));
  const x = (index) => (points.length === 1 ? 50 : (index * 100) / (points.length - 1));
  return { x, y, baseline: y(0) };
}

function FlowLine({ points, ticks, plot }) {
  const id = useId();
  const { x, y, baseline } = plot;
  const line = points
    .map((point, i) => `${i === 0 ? 'M' : 'L'}${x(i) * 6} ${y(point.running)}`)
    .join(' ');

  // Clip the same path on either side of zero so crossings meet exactly.
  return (
    <svg aria-hidden="true" viewBox="0 0 600 100" preserveAspectRatio="none">
      <defs>
        <clipPath id={`${id}-up`}>
          <rect x="-4" y="-3" width="608" height={baseline + 3} />
        </clipPath>
        <clipPath id={`${id}-down`}>
          <rect x="-4" y={baseline} width="608" height={104 - baseline} />
        </clipPath>
        <linearGradient id={`${id}-green`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#29ac7b" stopOpacity=".24" />
          <stop offset="1" stopColor="#29ac7b" stopOpacity=".035" />
        </linearGradient>
        <linearGradient id={`${id}-red`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#c73634" stopOpacity=".035" />
          <stop offset="1" stopColor="#c73634" stopOpacity=".18" />
        </linearGradient>
      </defs>
      {ticks.map((i) => (
        <path
          key={i}
          d={`M${x(i) * 6} 2V100`}
          stroke="var(--hair)"
          vectorEffect="non-scaling-stroke"
          strokeDasharray="2 3"
        />
      ))}
      <path
        d={`M0 ${baseline}H600`}
        stroke="#9cafc5"
        vectorEffect="non-scaling-stroke"
        strokeDasharray="4 3"
      />
      {points.length > 1 &&
        [true, false].map((up) => (
          <g key={String(up)} clipPath={`url(#${id}-${up ? 'up' : 'down'})`}>
            <path
              d={`${line} L600 ${baseline} L0 ${baseline} Z`}
              fill={`url(#${id}-${up ? 'green' : 'red'})`}
            />
            <path
              d={line}
              fill="none"
              stroke={up ? '#129263' : '#d04945'}
              strokeWidth="2.3"
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
            />
          </g>
        ))}
    </svg>
  );
}

function FlowTooltip({ point, rows, position }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const bubble = ref.current;
    const chart = bubble.parentElement;
    const bounds = chart.closest('.dashboard-home') || chart;
    function place() {
      const rect = chart.getBoundingClientRect();
      const container = bounds.getBoundingClientRect();
      const px = (position * rect.width) / 100;
      const left = container.left - rect.left + 7;
      const right = container.right - rect.left - 7;
      const width = bubble.offsetWidth;
      let dx = px + 20;
      let dy = (rect.height - bubble.offsetHeight) / 2;
      if (dx + width > Math.min(right, rect.width + 14) && px - 20 - width >= left) {
        dx = px - width - 20;
      }
      if (dx < left || dx + width > right) {
        dx = Math.max(left, Math.min(right - width, px - width / 2));
        dy = -bubble.offsetHeight - 9;
      }
      bubble.style.left = `${Math.round(dx)}px`;
      bubble.style.top = `${Math.round(dy)}px`;
    }
    place();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(place);
    observer.observe(chart);
    observer.observe(bubble);
    return () => observer.disconnect();
  }, [position]);

  return (
    <div className="dh-flow-tip" role="tooltip" ref={ref}>
      <div className="dh-flow-title">
        <strong>{point.label}</strong>
        {point.count === 0 && <span>No records</span>}
      </div>
      {rows.map(({ title, tone, text }) => (
        <div
          className={title === 'Net flow' ? 'dh-flow-row dh-flow-net' : 'dh-flow-row'}
          key={title}
        >
          <span>{title}</span>
          <span style={{ color: tone }}>{text}</span>
        </div>
      ))}
    </div>
  );
}

function FlowPlot({ points, period, hidden, formatMoney, onDetails }) {
  const last = points.length - 1;
  const [active, setActive] = useState(false);
  const [selected, setSelected] = useState(last);
  const probe = useRef(null);
  const index = active ? selected : last;
  const point = points[index];
  const plot = plotCoordinates(points);
  const ticks = timelineTicks(points.length, period);
  const position = plot.x(index);
  const rows = [
    ['Money in', point.inflow],
    ['Money out', -point.outflow],
    ['Net flow', point.net],
    ['Running total', point.running]
  ].map(([title, value]) => ({
    title,
    tone: hidden || !value ? undefined : value < 0 ? 'var(--minus)' : 'var(--plus)',
    text: hidden
      ? HIDDEN_AMOUNT
      : (value < 0 ? '−' : value > 0 ? '+' : '') + formatMoney(Math.abs(value))
  }));

  useEffect(() => {
    if (!active) return;
    const dismiss = (event) => {
      if (event.target !== probe.current) setActive(false);
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [active]);

  function preview(i) {
    setSelected(i);
    setActive(true);
  }

  function hover(event) {
    const { left, width } = event.currentTarget.getBoundingClientRect();
    const fraction = (event.clientX - left) / Math.max(width, 1);
    preview(Math.round(Math.max(0, Math.min(1, fraction)) * last));
  }

  function openDetails(index) {
    setActive(false);
    onDetails(index);
  }

  const description = [point.label];
  if (point.count === 0) description.push('No records');
  if (hidden) description.push('Amounts hidden');
  else description.push(...rows.map(({ title, text }) => `${title} ${text}`));

  return (
    <section className="dh-curve" aria-label="Cash flow" data-dashboard-module="flows">
      <div className="dh-curve-head">
        <span>Running total</span>
        <button
          className="action"
          type="button"
          aria-haspopup="dialog"
          onClick={() => openDetails(selected)}
        >
          {period === 'yearly' ? 'Monthly' : 'Daily'} details
          <Icon name="open" />
        </button>
      </div>
      <div className="dh-flow-plot">
        {!hidden && (
          <span className="dh-flow-zero" style={{ top: `${plot.baseline}%` }}>
            {formatMoney(0).replace(/\.0+$/, '')}
          </span>
        )}
        <FlowLine points={points} ticks={ticks} plot={plot} />
        {ticks.map((i) => (
          <span
            aria-hidden="true"
            className="dh-flow-tick"
            data-edge={last === 0 ? undefined : i === 0 ? 'start' : i === last ? 'end' : undefined}
            key={points[i].key}
            style={{ left: `${plot.x(i)}%` }}
          >
            {points[i].tick}
          </span>
        ))}
        {active && <span className="dh-flow-track" style={{ left: `${position}%` }} />}
        <span
          className="dh-flow-dot"
          style={{
            left: `${position}%`,
            top: `${plot.y(point.running)}%`,
            color: point.running < 0 ? 'var(--minus)' : 'var(--plus)'
          }}
        />
        {active && <FlowTooltip point={point} rows={rows} position={position} />}
        <input
          ref={probe}
          className="dh-flow-probe"
          aria-label="Explore cash flow by date"
          aria-valuetext={description.join(', ')}
          type="range"
          min="0"
          max={last}
          value={index}
          onPointerEnter={hover}
          onPointerMove={hover}
          onPointerDown={hover}
          onPointerLeave={(event) => {
            if (event.pointerType !== 'touch') setActive(false);
          }}
          onPointerCancel={() => setActive(false)}
          onFocus={(event) => {
            if (event.currentTarget.matches(':focus-visible'))
              preview(event.currentTarget.valueAsNumber);
          }}
          onBlur={() => setActive(false)}
          onChange={(event) => preview(event.currentTarget.valueAsNumber)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') setActive(false);
            if (event.key === 'Enter') {
              event.preventDefault();
              openDetails(index);
            }
          }}
        />
      </div>
    </section>
  );
}

export function DashboardCashFlow({ points, period, hidden, formatMoney, onDetails }) {
  const { amountsHidden } = useAmountVisibility();
  if (!points.length) return null;
  return (
    <FlowPlot
      key={`${period}:${points[0].key}:${points.length}`}
      points={points}
      period={period}
      hidden={hidden || amountsHidden}
      formatMoney={formatMoney}
      onDetails={onDetails}
    />
  );
}
