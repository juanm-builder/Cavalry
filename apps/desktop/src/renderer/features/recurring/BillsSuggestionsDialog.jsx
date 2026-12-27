import React from 'react';
import { CavalryIcon } from '../../shared/CavalryIcon.jsx';
import { manageDialogFocus } from '../../shared/ModalFocus.jsx';
import { PrivateValue } from '../../shared/PrivateValue.jsx';
import { renderInBody } from '../../shared/render-in-body.js';
import { useModalDismiss } from '../../shared/use-modal-dismiss.js';

export function BillsSuggestionsDialog({
  candidates,
  hiddenCount,
  onDismiss,
  onRestore,
  onReview,
  onClose
}) {
  const dismiss = useModalDismiss(onClose);
  const groups = [
    ['Repeated charges', candidates.filter((item) => item.transactionCount > 1)],
    [
      'Single charges · Check how often they repeat',
      candidates.filter((item) => !(item.transactionCount > 1))
    ]
  ];
  return renderInBody(
    <div className="modal-backdrop" data-modal-backdrop="true" onMouseDown={dismiss}>
      <div
        className="modal-card bills-dialog bills-suggestions"
        role="dialog"
        aria-modal="true"
        aria-labelledby="bills-suggestions-title"
        ref={manageDialogFocus}
      >
        <div className="bill-form-header">
          <h3 id="bills-suggestions-title">Possible recurring charges</h3>
          <button
            className="btn btn-icon"
            aria-label="Close suggestions"
            type="button"
            onClick={onClose}
          >
            <CavalryIcon name="close" />
          </button>
        </div>
        {candidates.length ? (
          <p>Review each suggestion before Cavalry adds anything.</p>
        ) : (
          <p role="status">
            {hiddenCount ? 'All suggestions dismissed.' : 'No new recurring charges found'}
          </p>
        )}
        {groups.map(
          ([title, items]) =>
            items.length > 0 && (
              <section key={title}>
                <h4>{title}</h4>
                {items.map((item) => (
                  <article key={item.id}>
                    <CavalryIcon name={item.kind === 'subscription' ? 'sync' : 'receipt_long'} />
                    <PrivateValue as="div">
                      <strong>{item.name}</strong>
                      <small>
                        {item.frequency || 'Monthly'} · {item.transactionCount} similar charge
                        {item.transactionCount === 1 ? '' : 's'}
                      </small>
                      <small>{item.confidenceLabel || 'Possible recurring'}</small>
                    </PrivateValue>
                    <PrivateValue as="b" amount>
                      {item.amountCopy}
                    </PrivateValue>
                    <PrivateValue
                      as="button"
                      type="button"
                      className="btn"
                      aria-label={`Review ${item.name} recurring suggestion`}
                      onClick={() => onReview(item)}
                    >
                      Review
                    </PrivateValue>
                    <PrivateValue
                      as="button"
                      type="button"
                      className="btn btn-icon"
                      aria-label={`Dismiss ${item.name} suggestion`}
                      onClick={() => onDismiss(item.id)}
                    >
                      <CavalryIcon name="close" />
                    </PrivateValue>
                  </article>
                ))}
              </section>
            )
        )}
        {hiddenCount > 0 && (
          <button type="button" className="btn" onClick={onRestore}>
            Show dismissed ({hiddenCount})
          </button>
        )}
      </div>
    </div>
  );
}
