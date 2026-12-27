import {
  findInstitutionById,
  isTimeDepositSubtype,
  resolveInstitution
} from '@cavalry/finance-core';

function asText(value) {
  return String(value ?? '').trim();
}

export function accountTypeLabel(account) {
  if (isTimeDepositSubtype(account?.subtype)) return 'Time Deposit';
  const knownLabels = {
    bank: 'Bank Account',
    cash: 'Cash',
    checking: 'Checking',
    credit_card: 'Credit Card',
    investment: 'Investment',
    loan: 'Loan',
    other_asset: 'Other Asset',
    savings: 'Savings',
    wallet: 'E-Wallet'
  };
  const normalizedSubtype = asText(account?.subtype)
    .toLowerCase()
    .replace(/[-\s]+/g, '_');
  if (knownLabels[normalizedSubtype]) return knownLabels[normalizedSubtype];
  const contextualLabels = {
    bank: 'Bank Account',
    cash: 'Cash',
    wallet: 'E-Wallet',
    credit_card: 'Credit Card',
    investment: 'Investment',
    liability: 'Liability'
  };
  const contextKind = accountContextKind(account);
  if (contextualLabels[contextKind]) return contextualLabels[contextKind];
  if (account?.group === 'liability') return 'Liability';
  const subtype = asText(account?.subtype).replace(/[_-]+/g, ' ');
  if (!subtype) return 'Asset Account';
  return subtype.replace(/\b\w/g, (character) => character.toUpperCase());
}

export function accountContextKind(account) {
  const subtype = asText(account?.subtype)
    .toLowerCase()
    .replace(/[-\s]+/g, '_');
  const group = asText(account?.group).toLowerCase();
  if (['bank', 'savings', 'checking'].includes(subtype)) return 'bank';
  if (subtype === 'cash') return 'cash';
  if (['wallet', 'e_wallet', 'ewallet'].includes(subtype)) return 'wallet';
  if (['credit_card', 'card'].includes(subtype)) return 'credit_card';
  if (['investment', 'time_deposit'].includes(subtype)) return 'investment';
  if (group === 'liability' || ['loan', 'liability'].includes(subtype)) return 'liability';
  const institution =
    findInstitutionById(asText(account?.institutionId)) ||
    resolveInstitution(asText(account?.institution)) ||
    resolveInstitution(asText(account?.name));
  if (institution?.type === 'e_wallet') return 'wallet';
  if (institution?.type === 'bank' || institution?.type === 'digital_bank') return 'bank';
  if (/(^|\s)cash($|\s)|petty cash/i.test(asText(account?.name))) return 'cash';
  return 'asset';
}
