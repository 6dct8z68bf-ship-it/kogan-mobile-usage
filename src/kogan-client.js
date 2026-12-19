'use strict';

const { HttpSession } = require('./http-session');
const { createTranslator } = require('./i18n');
const { maskPhoneNumber } = require('./mask');
const { parseDashboardUsage } = require('./parse-dashboard');

const ORIGIN = 'https://accounts.koganmobile.com.au';
const LOGIN_URL = `${ORIGIN}/customer/login`;
const USAGE_URL = `${ORIGIN}/service/usage`;

class KoganError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'KoganError';
    this.code = code;
    this.details = details || null;
  }
}

function translator(input) {
  if (typeof input === 'function') return input;
  const lang = typeof input === 'string' ? input : input && input.lang;
  return createTranslator(lang);
}

/** Pull the CSRF token out of a rendered page. */
function extractCsrf(html) {
  const patterns = [
    /name=["']csrfToken["'][^>]*value=["']([^"']+)["']/i,
    /value=["']([^"']+)["'][^>]*name=["']csrfToken["']/i,
    /["']csrfToken["']\s*:\s*["']([^"']+)["']/i,
  ];
  for (const re of patterns) {
    const m = re.exec(html);
    if (m) return m[1];
  }
  return null;
}

/** Collect the red inline error messages a failed sign-in renders. */
function extractLoginError(html) {
  const re = /<p\b[^>]*class=["'][^"']*\berror\b[^"']*["'][^>]*>([\s\S]*?)<\/p>/gi;
  const messages = [];
  let m;
  while ((m = re.exec(html)) !== null) {
    const text = m[1].replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    if (text) messages.push(text);
  }
  return messages.join(' / ');
}

function isLoginPage(html) {
  return /id=["']login-form["']/.test(html) || /Sign In to your Kogan Mobile/i.test(html);
}

/** F5 BIG-IP ASM rejection page, e.g. when a line has no active service. */
function isWafBlockPage(html) {
  return /The requested URL was rejected/i.test(String(html || ''));
}

/** The F5 support ID printed on a rejection page, or null. */
function extractSupportId(html) {
  const m = /support ID is:\s*([A-Za-z0-9-]+)/i.exec(String(html || ''));
  return m ? m[1] : null;
}

function assertNotBlocked(page, t, extra) {
  if (!isWafBlockPage(page.body)) return;
  const supportId = extractSupportId(page.body);
  throw new KoganError('WAF_BLOCKED', t('wafBlocked', supportId || '?'), {
    url: page.url,
    status: page.status,
    supportId,
    ...(extra || {}),
  });
}

/** 0400000001 -> 040****001, so logs never print a full phone number. */
function maskMsisdn(msisdn) {
  return maskPhoneNumber(msisdn);
}

/**
 * Sign in with a phone number and a PIN.
 *
 * Kogan Mobile has no OTP or 2FA: fetch the sign-in page for its csrfToken,
 * then POST the form. Cookies are kept by the session so later requests stay
 * authenticated.
 */
async function login(session, { msisdn, pin, lang, t: tInput }) {
  const t = translator(tInput || lang);

  const page = await session.request(LOGIN_URL);
  assertNotBlocked(page, t, { stage: 'login-get' });
  if (page.status !== 200) {
    throw new KoganError('LOGIN_PAGE_ERROR', t('loginPageError', page.status));
  }

  const csrf = extractCsrf(page.body);
  if (!csrf) {
    throw new KoganError('LOGIN_PAGE_CHANGED', t('loginPageChanged'));
  }

  const result = await session.postForm(
    LOGIN_URL,
    { csrfToken: csrf, user_name: msisdn, user_password: pin },
    { Referer: LOGIN_URL, Origin: ORIGIN }
  );
  assertNotBlocked(result, t, { stage: 'login-post' });
  if (result.status >= 400) {
    throw new KoganError('LOGIN_PAGE_ERROR', t('loginPageError', result.status), {
      url: result.url,
      status: result.status,
    });
  }

  // Being sent back to the sign-in page means wrong credentials or a block.
  if (isLoginPage(result.body) && new URL(result.url).pathname.startsWith('/customer/login')) {
    const message = extractLoginError(result.body);
    const label = maskMsisdn(msisdn);
    throw new KoganError(
      'LOGIN_FAILED',
      message ? t('loginFailedWithMessage', label, message) : t('loginFailedDefault', label),
      { url: result.url }
    );
  }

  return result;
}

/**
 * Fetch the usage page HTML.
 * months: 1 / 3 / 6; type: All / SMSMMS / Data / Calls
 */
async function fetchUsageHtml(session, { months = 1, type = 'Data', lang, t: tInput } = {}) {
  const t = translator(tInput || lang);

  const page = await session.request(USAGE_URL);
  assertNotBlocked(page, t, { stage: 'usage-get' });
  if (page.status !== 200) {
    throw new KoganError('USAGE_HTTP_ERROR', t('usageHttpError', page.status), {
      url: page.url,
      status: page.status,
    });
  }
  if (isLoginPage(page.body)) {
    throw new KoganError('SESSION_LOST', t('sessionLost'));
  }

  const csrf = extractCsrf(page.body);
  if (!csrf) {
    throw new KoganError('USAGE_PAGE_CHANGED', t('usagePageChanged'));
  }

  const result = await session.postForm(
    USAGE_URL,
    {
      csrfToken: csrf,
      'usage-history-form[type]': type,
      'usage-history-form[months]': String(months),
    },
    { Referer: USAGE_URL, Origin: ORIGIN }
  );
  assertNotBlocked(result, t, { stage: 'usage-post' });
  if (result.status >= 400) {
    throw new KoganError('USAGE_HTTP_ERROR', t('usageHttpError', result.status), {
      url: result.url,
      status: result.status,
    });
  }

  if (isLoginPage(result.body)) {
    throw new KoganError('SESSION_LOST', t('sessionLostAfterQuery'));
  }

  return result.body;
}

/**
 * Convenience wrapper: new session -> sign in -> fetch the usage page.
 *
 * `dashboard` is parsed from the page the sign-in POST lands on
 * (/customer/summary). The usage fetch throws on failure; the dashboard is
 * attached to that error so the caller can fall back to the current plan
 * total instead of failing the whole run.
 */
async function fetchUsageForAccount({ msisdn, pin, months, type, logger = () => {}, lang }) {
  const t = createTranslator(lang);
  const session = new HttpSession({ baseUrl: `${ORIGIN}/`, logger });
  const loginResult = await login(session, { msisdn, pin, t });
  logger(t('loginSuccess'));
  const dashboard = parseDashboardUsage(loginResult && loginResult.body);
  try {
    const html = await fetchUsageHtml(session, { months, type, t });
    logger(t('usageFetched'));
    return { html, session, msisdn, dashboard };
  } catch (err) {
    if (err && typeof err === 'object') err.dashboard = dashboard;
    throw err;
  }
}

module.exports = {
  KoganError,
  login,
  fetchUsageHtml,
  fetchUsageForAccount,
  extractCsrf,
  extractLoginError,
  isLoginPage,
  isWafBlockPage,
  extractSupportId,
  maskMsisdn,
  LOGIN_URL,
  USAGE_URL,
  ORIGIN,
};
