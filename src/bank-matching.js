export const formulaVersion = 'bank-rules-v1';

const noise = new Set(['upi', 'neft', 'rtgs', 'imps', 'transfer', 'payment', 'college', 'fee', 'fees', 'by', 'from',
  'mr', 'mrs', 'ms', 'shri', 'smt', 'dr', 'cr']);

function tokens(value) {
  return (value ?? '').normalize('NFKD').replace(/\p{Mark}/gu, '').toLowerCase().match(/[\p{Letter}\p{Number}]+/gu) ?? [];
}

function nameTokens(value) {
  return tokens(value).filter(token => !noise.has(token) && /\p{Letter}/u.test(token) && !/\p{Number}/u.test(token));
}

function compatible(left, right) {
  return left === right || ((left.length === 1 || right.length === 1) && left[0] === right[0]);
}

function namePoints(left, right) {
  if (!left.length || !right.length) return 0;
  if (left.join(' ') === right.join(' ')) return 20;
  if (left.length > 1 && right.length > 1 && compatible(left[0], right[0]) && compatible(left.at(-1), right.at(-1))
    && (left[0] === right[0] || left.at(-1) === right.at(-1))) return 18;
  if (left.some(token => token.length > 1 && right.includes(token))) return 9;
  return 0;
}

export function referenceTokens(value) {
  return (value ?? '').normalize('NFKC').toUpperCase().match(/[A-Z0-9]+(?:[-/._:][A-Z0-9]+)*/g) ?? [];
}

function narrationIDs(narration) {
  const ids = new Set(referenceTokens(narration));
  // Bank exports often join narration components with a hyphen.
  for (const match of narration.toUpperCase().matchAll(/(?:^|[^A-Z0-9])((?:STU[- ]APP|STU|APP)[- ][A-Z0-9]+(?:-[A-Z0-9]+)*)(?=$|[^A-Z0-9])/g)) {
    const parts = match[1].split(/[- ]/);
    while (parts.length > 1) {
      ids.add(parts.join('-'));
      parts.pop();
    }
  }
  return ids;
}

function daysBetween(a, b) {
  return Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000;
}

export function scoreCandidates(payment, candidates) {
  const ids = narrationIDs(payment.narration ?? '');
  const payer = nameTokens(payment.payer);
  return candidates.map(candidate => {
    const gateway = Boolean(candidate.gateway_exact);
    const reference = gateway || ids.has(candidate.application_no?.toUpperCase()) || ids.has(candidate.student_no?.toUpperCase()) ? 30 : 0;
    const amount = payment.amount_paise === candidate.balance_paise ? 40 : payment.amount_paise === candidate.total_due ? 15 : 0;
    const name = Math.max(namePoints(payer, nameTokens(candidate.full_name)), namePoints(payer, nameTokens(candidate.guardian_name)));
    const date = daysBetween(payment.value_date, candidate.due_on) <= 7 ? 10 : 0;
    return { ...candidate, score: amount + reference + name + date,
      reasons: { amount, reference, name, date, gateway_exact: gateway }, formula_version: formulaVersion };
  }).sort((left, right) => right.score - left.score
    || (left.plan_id < right.plan_id ? -1 : Number(left.plan_id > right.plan_id))
    || left.number - right.number);
}

export function automaticCandidate(ranked) {
  const [top, runnerUp] = ranked;
  return top?.score >= 90 && (!runnerUp || top.score - runnerUp.score > 15) ? top : null;
}

export function possibleAutomaticReference(payment, identities, gatewayDigests, digest) {
  return [...narrationIDs(payment.narration)].some(id => identities.has(id))
    || [payment.reference, ...referenceTokens(payment.narration)].some(value => gatewayDigests.has(digest(value)));
}
