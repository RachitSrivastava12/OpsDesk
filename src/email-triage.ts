// Deterministic triage of inbound email before it may become a ticket or start the agent.
//
// The header-level filters in parseGmailMessage remove obviously automated mail (bulk, lists,
// bounces, auto-replies). This second layer looks at what a message is ABOUT, because in all-incoming
// mode plenty of non-support mail carries no automation headers: sign-in links and one-time codes,
// job applications and coding assessments, newsletters sent from personal tools, personal mail.
//
// It is deliberately rule-based, not an LLM call: the verdict gates autonomous actions, so it must not
// be steerable by the (untrusted) email text, must cost nothing, and must be explainable in the audit
// log. Verdicts:
//   - not_support: high-confidence non-support mail. Never becomes a ticket.
//   - uncertain:   no support signal at all. In all-incoming mode it is not imported; in label mode
//                  (a human or filter chose the mail) it becomes a ticket for a human, without an agent run.
//   - support:     the sender is a known customer, or the text is about orders, refunds, shipping...

export type TriageVerdict = 'support' | 'not_support' | 'uncertain';

export interface TriageInput {
  subject: string;
  body: string;
  fromEmail: string;
  /** The sender is already a customer of this workspace (e.g. imported from Shopify). */
  knownCustomer: boolean;
}

export interface TriageResult {
  verdict: TriageVerdict;
  reason: string;
}

/** Sign-in links, one-time codes, account security notices. */
const AUTH_SUBJECT =
  /\b(sign[- ]?in|log[- ]?in)\b.{0,30}\b(link|code|request|attempt|alert|to your account)\b|\bmagic link\b|\b(verification|security|confirmation|access|login|one[- ]time|2fa|otp) (code|pin|link)\b|\bverify your (email|e-mail|account|identity|address)\b|\bconfirm your (email|e-mail|account|address|sign[- ]?up|subscription)\b|\b(reset|change) your password\b|\bpassword reset\b|\bnew (sign[- ]?in|login|device)\b|\btwo[- ]factor\b|\b2-step\b|\bsecurity alert\b|\bactivate your account\b|\bwelcome to\b/i;
const AUTH_BODY = /\b(this|the) (link|code) (will )?(expires?|is valid) (in|for|after)\b|\bif you did(n't| not) (request|try to sign in|sign up|create)\b|\byour (one[- ]time|verification|security|login) (code|password) is\b/i;

/** Recruiting and hiring mail: applications, assessments, interviews. */
const RECRUITING =
  /\b(coding|online|technical|skills?) (assessment|challenge|test)\b|\btake[- ]home (assignment|test|challenge)\b|\b(job|your) application\b|\bapplication (received|status|update|for)\b|\binterview (invitation|invite|request|scheduled|confirmation)\b|\binvitation to interview\b|\bcandidate\b|\brecruit(er|ing|ment)\b|\bhiring (team|manager|process)\b|\bjob (offer|opportunit(y|ies)|alert)\b|\bwe('re| are) hiring\b|\bposition of\b/i;
const RECRUITING_SENDER = /@([a-z0-9-]+\.)*(greenhouse\.io|greenhouse-mail\.io|lever\.co|hire\.lever\.co|myworkday\.com|workday\.com|ashbyhq\.com|smartrecruiters\.com|hackerrank\.com|hackerrankforwork\.com|codility\.com|codesignal\.com|testgorilla\.com|hirevue\.com|icims\.com|jobvite\.com|linkedin\.com|indeed\.com|wellfound\.com|glassdoor\.com)$/i;

/** Newsletters and marketing without list headers (e.g. sent from a personal mail tool). */
const NEWSLETTER_SUBJECT = /\b(newsletter|weekly (digest|roundup|update)|monthly (digest|roundup|update)|daily digest|this week in|issue #?\d+|webinar|% off\b|sale ends|limited time offer|free trial)\b/i;
const UNSUBSCRIBE_BODY = /\bunsubscribe\b|\bmanage (your )?(email )?preferences\b|\bupdate your (email )?preferences\b|\bopt[- ]out\b/i;

/** Signals that a message is a customer-support request for this store. */
const SUPPORT_TERMS =
  /\b(orders?|ordered|refunds?|refunded|return(s|ed|ing)?|cancel(led|ed|lation|ling)?|ship(ping|ped|ment)|deliver(y|ed)|track(ing)?|package|parcel|purchase[ds]?|bought|charged?|payment|paid|invoice|receipt|exchange|damaged|broken|defective|faulty|wrong (item|size|colou?r|product)|missing (item|items|parts?|package)|never (arrived|received|came)|has(n't| not) arrived|where is my|warranty|replacement|my money back|chargeback|out of stock|backorder(ed)?|discount code|promo code|checkout|cart|size chart|sizing)\b/i;
const ORDER_REFERENCE = /(^|\s)#\d{3,10}\b|\b[A-Z]{2,5}-\d{3,8}\b|\border (number|no\.?|#|id)\b/i;

export function triageSupportEmail(input: TriageInput): TriageResult {
  const subject = input.subject ?? '';
  const body = (input.body ?? '').slice(0, 5_000);
  const text = `${subject}\n${body}`;
  const orderRef = ORDER_REFERENCE.test(text);

  // High-confidence non-support first: these are never customer requests, even from a customer.
  if (AUTH_SUBJECT.test(subject) || (AUTH_BODY.test(body) && !orderRef)) return { verdict: 'not_support', reason: 'sign-in link, verification code or account security notice' };
  if (RECRUITING_SENDER.test(input.fromEmail)) return { verdict: 'not_support', reason: 'recruiting or job platform sender' };
  if (RECRUITING.test(subject) || (RECRUITING.test(body) && !SUPPORT_TERMS.test(subject) && !orderRef)) return { verdict: 'not_support', reason: 'job application, interview or assessment' };
  if (NEWSLETTER_SUBJECT.test(subject) && !orderRef) return { verdict: 'not_support', reason: 'newsletter or marketing email' };
  if (UNSUBSCRIBE_BODY.test(body) && /https?:\/\//i.test(body) && !orderRef) return { verdict: 'not_support', reason: 'newsletter or marketing email (unsubscribe link)' };

  if (input.knownCustomer) return { verdict: 'support', reason: 'sender is a known customer' };
  if (orderRef) return { verdict: 'support', reason: 'mentions an order' };
  if (SUPPORT_TERMS.test(text)) return { verdict: 'support', reason: 'mentions orders, refunds, shipping or payments' };
  return { verdict: 'uncertain', reason: 'not recognised as a support request (no order, refund, shipping or payment topic, and the sender is not a known customer)' };
}
