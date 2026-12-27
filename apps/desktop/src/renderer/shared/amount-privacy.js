export const HIDDEN_AMOUNT = '••••';

// Match formatted money, including compact chart labels and locale-specific
// separators. Dates, counts, percentages and currency names alone stay visible.
const CURRENCY_CODES =
  'AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BHD BIF BMD BND BOB BRL BSD BTN BWP BYN BZD CAD CDF CHF CLP CNY COP CRC CUC CUP CVE CZK DJF DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GEL GHS GIP GMD GNF GTQ GYD HKD HNL HRK HTG HUF IDR ILS INR IQD IRR ISK JMD JOD JPY KES KGS KHR KMF KPW KRW KWD KYD KZT LAK LBP LKR LRD LSL LYD MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MYR MZN NAD NGN NIO NOK NPR NZD OMR PAB PEN PGK PHP PKR PLN PYG QAR RON RSD RUB RWF SAR SBD SCR SDG SEK SGD SHP SLE SLL SOS SRD SSP STN SVC SYP SZL THB TJS TMT TND TOP TRY TTD TWD TZS UAH UGX USD UYU UZS VES VND VUV WST XAF XCD XCG XDR XOF XPF XSU YER ZAR ZMW ZWG ZWL'
    .split(' ')
    .join('|');
// Intl can use an ISO code, a regional symbol (A$, CN¥, $ US) or a
// non-symbol abbreviation (F CFA). Include directional marks with the amount.
const code = `(?:${CURRENCY_CODES})`;
const region = '(?:US|CA|AU|NZ|HK|NT|SG|CN|JP|UK|MX|EC|A|R|C)';
const symbol = String.raw`(?:${region}\p{Sc}|\p{Sc}(?:[ \u00a0\u202f]?${region}\b)?|FCFA|F[ \u00a0\u202f]CFA|CFPF?|FCFP|Cg\.)`;
const number = String.raw`\p{Nd}+(?:[.,\u066b\u066c'’\u00a0\u202f]\p{Nd}+| \p{Nd}{3}(?!\p{Nd}))*(?:[kKmMbBtT](?![a-zA-Z]))?`;
const marks = String.raw`[\u061c\u200e\u200f]*`;
const gap = String.raw`[\s\u061c\u200e\u200f]*`;
const sign = String.raw`(?:[+−-]${gap})?`;
// Bound the outside of an ISO code while allowing PHP25 and 25USD.
const prefix = String.raw`(?:\b${code}|${symbol})`;
const suffix = String.raw`(?:${code}\b|${symbol})`;
const price = `${marks}${sign}(?:${prefix}${gap}${sign}${number}|${number}${gap}${suffix})${marks}`;
const MONEY_PATTERN = new RegExp(String.raw`(?:\(${price}\)|${price})`, 'gu');

// Odd runs are amounts. Keep their positions so inline text and repeated
// amounts have independent reveal targets.
const MONEY_RUNS = new RegExp(`(${MONEY_PATTERN.source})`, 'gu');
export function financialTextRuns(value) {
  return value.split(MONEY_RUNS);
}

/** Display-only redaction; never use this for saved values, exports or commands. */
export function maskFinancialText(value, replacement = HIDDEN_AMOUNT) {
  return typeof value === 'string' ? value.replace(MONEY_PATTERN, replacement) : value;
}
