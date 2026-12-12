import React from 'react';
import { PrivateValue } from '../../shared/PrivateValue.jsx';
import { CavalryIcon } from '../../shared/CavalryIcon.jsx';
import { formatMoney } from './category-route-utils.js';

export function CategoryPreview({ name, icon, color, onChange }) {
  return (
    <div className="category-create-preview" style={{ '--category-color': color }}>
      <span className="category-preview-icon">
        <CavalryIcon name={icon} />
      </span>
      <PrivateValue as="strong">{name || 'New Category'}</PrivateValue>
      {onChange ? (
        <button onClick={onChange} type="button">
          Change
        </button>
      ) : null}
    </div>
  );
}

export function CategoryCreationPreview({ name, icon, color, currency, type }) {
  return (
    <section className="category-live-preview" style={{ '--category-color': color }}>
      <div className="category-live-preview-heading">
        <span>Preview</span>
        <small>Updates as you customize</small>
      </div>
      <div className="category-live-preview-card">
        <span className="category-live-preview-icon">
          <CavalryIcon name={icon} />
        </span>
        <div>
          <PrivateValue as="strong">{name.trim() || 'Your category'}</PrivateValue>
          <PrivateValue as="b">{formatMoney(0, currency)}</PrivateValue>
        </div>
        <PrivateValue as="span" className="category-live-preview-type">
          {type.charAt(0).toUpperCase() + type.slice(1)}
        </PrivateValue>
        <div className="category-live-preview-progress">
          <span />
        </div>
        <small>0 transactions</small>
      </div>
    </section>
  );
}
