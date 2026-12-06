import { Router, Request, Response } from 'express';
import { redactError } from '../utils/redact.js';
import { getAccountHolder } from '../services/plaidIdentityService.js';
import {
  Configuration,
  PlaidApi,
  PlaidEnvironments,
  Products,
  CountryCode,
  type LinkTokenCreateRequest,
  type ItemPublicTokenExchangeRequest,
  type AccountsBalanceGetRequest,
  type AccountsGetRequest,
  type TransactionsRecurringGetRequest,
  type TransactionsGetRequest,
  type InvestmentsHoldingsGetRequest,
  type InvestmentsRefreshRequest,
  type LiabilitiesGetRequest,
  type AccountBase,
} from 'plaid';
import { getRedisClient, CacheService, CacheKeys } from '../config/redis.js';
import { requireWalletMatch } from '../middleware/auth.js';
import { memberStore } from '../services/memberStore.js';
import { noteActivation } from '../services/command/activation.js';
import { plaidTokenStore } from '../services/plaidTokenStore.js';

const router = Router();

// Optional cache for balances (reduces Plaid API calls; fails open if Redis unavailable)
let cacheServicePromise: Promise<CacheService | null> | null = null;
async function getCacheService(): Promise<CacheService | null> {
  if (cacheServicePromise !== null) return cacheServicePromise;
  cacheServicePromise = getRedisClient()
    .then((client) => new CacheService(client))
    .catch(() => null);
  return cacheServicePromise;
}

const MAX_PLAID_ITEMS_PER_WALLET = parseInt(process.env.MAX_PLAID_ITEMS_PER_WALLET || '10', 10);
// Sent on all /accounts/balance/get calls. Required for some institutions/account types (e.g. Capital One non-depository),
// ignored by institutions that do not need it.
const PLAID_BALANCE_MIN_LAST_UPDATED_DATETIME = '2000-01-01T00:00:00Z';

async function ensurePlaidTokenStore(res: Response): Promise<boolean> {
  if (!plaidTokenStore.isConfigured()) {
    res.status(503).json({
      error: 'Plaid token store not configured',
      message: 'Set DATABASE_URL and PLAID_TOKEN_MASTER_KEY (or PLAID_TOKEN_KEYRING_JSON)',
    });
    return false;
  }

  try {
    await plaidTokenStore.ensureReady();
    return true;
  } catch (error) {
    console.error('Plaid token store initialization error:', error);
    res.status(503).json({
      error: 'Plaid token store unavailable',
      message: error instanceof Error ? error.message : 'Could not initialize Plaid token store',
    });
    return false;
  }
}

function normalizeWalletAddress(walletAddress: string): string {
  return walletAddress.trim().toLowerCase();
}

function resolveRawAuthSubject(req: Request): string {
  const profileUuid = req.auth?.profileUuid?.trim();
  if (profileUuid) return profileUuid;

  const walletAddress = req.auth?.walletAddress?.trim().toLowerCase();
  if (walletAddress) return walletAddress;

  throw new Error('Authenticated subject missing');
}

type PlaidScopeContext = {
  memberId: number | null;
  walletAddresses: string[];
  cacheKey: string;
};

async function resolvePlaidScopeContext(req: Request, walletAddress: string): Promise<PlaidScopeContext> {
  const normalizedWallet = normalizeWalletAddress(walletAddress);
  const walletScope = new Set<string>([normalizedWallet]);
  const legacyCacheKey = `wallet:${normalizedWallet}`;

  if (!memberStore.isConfigured()) {
    return { memberId: null, walletAddresses: [...walletScope], cacheKey: legacyCacheKey };
  }

  const canonicalAuthSubject = await memberStore.resolveCanonicalAuthSubject({
    authSubject: resolveRawAuthSubject(req),
    profileUuid: req.auth?.profileUuid ?? null,
    walletAddress: req.auth?.walletAddress ?? null,
    email: req.auth?.email ?? null,
  });

  if (!canonicalAuthSubject) {
    return { memberId: null, walletAddresses: [...walletScope], cacheKey: legacyCacheKey };
  }

  const [member, wallets] = await Promise.all([
    memberStore.getMemberByAuthSubject(canonicalAuthSubject),
    memberStore.listWalletsByAuthSubject(canonicalAuthSubject),
  ]);

  if (member?.primaryWallet) {
    walletScope.add(normalizeWalletAddress(member.primaryWallet));
  }

  for (const linkedWallet of wallets ?? []) {
    walletScope.add(normalizeWalletAddress(linkedWallet.walletAddress));
  }

  const walletAddresses = [...walletScope];
  if (member?.id && plaidTokenStore.isConfigured()) {
    await plaidTokenStore.attachMemberId(member.id, walletAddresses);
  }

  return {
    memberId: member?.id ?? null,
    walletAddresses,
    cacheKey: member?.id ? `member:${member.id}` : legacyCacheKey,
  };
}

async function resolveAuthorizedPlaidScope(req: Request, res: Response, walletAddress: string): Promise<PlaidScopeContext | null> {
  const scope = await resolvePlaidScopeContext(req, walletAddress);
  if (scope.memberId != null) {
    return scope;
  }
  if (!requireWalletMatch(req, res, walletAddress, 'walletAddress')) {
    return null;
  }
  return scope;
}

async function getScopedPlaidItems(scope: PlaidScopeContext) {
  if (scope.memberId != null) {
    return plaidTokenStore.getItemsForMember(scope.memberId, scope.walletAddresses);
  }
  return plaidTokenStore.getItems(scope.walletAddresses);
}

async function deleteScopedPlaidItem(scope: PlaidScopeContext, itemId: string): Promise<void> {
  if (scope.memberId != null) {
    await plaidTokenStore.deleteItemForMember(scope.memberId, itemId, scope.walletAddresses);
    return;
  }
  await plaidTokenStore.deleteItem(scope.walletAddresses, itemId);
}

async function deleteAllScopedPlaidItems(scope: PlaidScopeContext): Promise<void> {
  if (scope.memberId != null) {
    await plaidTokenStore.deleteAllItemsForMember(scope.memberId, scope.walletAddresses);
    return;
  }
  await plaidTokenStore.deleteAllItems(scope.walletAddresses);
}

async function invalidatePlaidCaches(scope: PlaidScopeContext): Promise<void> {
  const cacheService = await getCacheService();
  if (!cacheService) {
    return;
  }

  const cacheKeys = new Set<string>([scope.cacheKey]);
  for (const walletAddress of scope.walletAddresses) {
    cacheKeys.add(`wallet:${normalizeWalletAddress(walletAddress)}`);
  }

  await Promise.all(
    [...cacheKeys].flatMap((scopeKey) => [
      cacheService.del(CacheKeys.plaidBalances(scopeKey)),
      cacheService.del(CacheKeys.plaidRecurringTransactions(scopeKey)),
      cacheService.del(CacheKeys.plaidSpend(scopeKey)),
      cacheService.del(CacheKeys.plaidRecentTransactions(scopeKey)),
      cacheService.del(CacheKeys.plaidHistoricalTransactions(scopeKey)),
      cacheService.del(CacheKeys.plaidInvestmentsHoldings(scopeKey)),
      cacheService.del(CacheKeys.plaidLiabilities(scopeKey)),
      cacheService.del(CacheKeys.plaidInvestmentAccounts(scopeKey)),
    ])
  );
}

export function getPlaidClient(): PlaidApi | null {
  const clientId = process.env.PLAID_CLIENT_ID;
  const secret = process.env.PLAID_SECRET;
  const env = process.env.PLAID_ENV || 'sandbox';

  if (!clientId || !secret) {
    return null;
  }

  const basePath =
    env === 'production'
      ? PlaidEnvironments.production
      : PlaidEnvironments.sandbox;

  const configuration = new Configuration({
    basePath,
    baseOptions: {
      headers: {
        'PLAID-CLIENT-ID': clientId,
        'PLAID-SECRET': secret,
      },
    },
  });

  return new PlaidApi(configuration);
}

type PlaidErrorInfo = {
  status?: number;
  code?: string;
  message?: string;
  type?: string;
};

function getPlaidErrorInfo(error: unknown): PlaidErrorInfo {
  const err = error as {
    response?: {
      status?: number;
      data?: {
        error_code?: string;
        error_message?: string;
        display_message?: string | null;
        error_type?: string;
      };
    };
    message?: string;
  };

  const code = err.response?.data?.error_code;
  const message =
    err.response?.data?.display_message ||
    err.response?.data?.error_message ||
    err.message;

  return {
    status: err.response?.status,
    code,
    message,
    type: err.response?.data?.error_type,
  };
}

function isRedirectUriError(info: PlaidErrorInfo): boolean {
  const code = (info.code || '').toLowerCase();
  const message = (info.message || '').toLowerCase();
  return (
    code.includes('redirect') ||
    message.includes('redirect_uri') ||
    message.includes('redirect uri')
  );
}

/**
 * POST /api/plaid/link-token
 * Create a Link token for Plaid Link (keyed by wallet address)
 * Body: { walletAddress: string }
 */
router.post('/link-token', async (req: Request, res: Response) => {
  try {
    const client = getPlaidClient();
    if (!client) {
      return res.status(503).json({
        error: 'Plaid not configured',
        message: 'PLAID_CLIENT_ID and PLAID_SECRET must be set',
      });
    }

    const { walletAddress } = req.body as { walletAddress?: string };
    if (!walletAddress || typeof walletAddress !== 'string') {
      return res.status(400).json({
        error: 'Missing walletAddress',
        message: 'Request body must include walletAddress',
      });
    }
    if (!(await ensurePlaidTokenStore(res))) return;
    const plaidScope = await resolveAuthorizedPlaidScope(req, res, walletAddress);
    if (!plaidScope) return;

    const redirectUri = process.env.PLAID_REDIRECT_URI?.trim();
    // The live UI only uses Transactions (+ recurring/spend, which derive from it) and Auth. Investments
    // and Liabilities are approved on the Plaid account but currently surfaced only in the legacy
    // brokerage view (/legacy/brokerage), so we don't request them by default — it just adds scopes to
    // the Link consent screen and pulls data nothing shows. Flip PLAID_ENABLE_INVESTMENTS=true /
    // PLAID_ENABLE_LIABILITIES=true the day the new UI surfaces that data.
    const optionalProducts: Products[] = [];
    if (process.env.PLAID_ENABLE_INVESTMENTS === 'true') optionalProducts.push(Products.Investments);
    if (process.env.PLAID_ENABLE_LIABILITIES === 'true') optionalProducts.push(Products.Liabilities);
    /*
     * Identity: the account holder's legal name and address, from the bank.
     *
     * Optional rather than required, deliberately. As a required product, Link refuses any
     * institution that does not support Identity — trading the KYC screen's convenience for members
     * who cannot connect their bank at all, which is the wrong way round. As optional it is
     * initialised where available and simply absent elsewhere, and the verification screen already
     * has the path for that: name and address are shown with "Not right? Change it", so a member at
     * an institution without Identity types what a member at one confirms.
     *
     * It is what makes that screen two fields instead of six, and it fixes a second thing:
     * withdrawals were sending Plaid's account NICKNAME to Bridge as the account owner's name.
     *
     * Billed per item. PLAID_DISABLE_IDENTITY=true turns it off, which costs the prefill and
     * restores the old owner-name fallback.
     */
    if (process.env.PLAID_DISABLE_IDENTITY !== 'true') optionalProducts.push(Products.Identity);
    const baseRequest: LinkTokenCreateRequest = {
      client_name: 'Protocol Contracts',
      language: 'en',
      country_codes: [CountryCode.Us],
      user: { client_user_id: walletAddress.toLowerCase() },
      // Transactions (spend insights) + Auth (account/routing for ACH bill pay & bank↔bank transfers).
      products: [Products.Transactions, Products.Auth],
      // Optional: brokerage/investment + liabilities (credit/loans) when institution + account support them
      ...(optionalProducts.length ? { optional_products: optionalProducts } : {}),
    };
    const requestWithRedirect: LinkTokenCreateRequest = redirectUri
      ? { ...baseRequest, redirect_uri: redirectUri }
      : baseRequest;

    let response;
    try {
      response = await client.linkTokenCreate(requestWithRedirect);
    } catch (linkTokenError) {
      const plaidError = getPlaidErrorInfo(linkTokenError);
      // Fallback: if redirect URI is misconfigured, retry without it so non-OAuth institutions still work.
      if (redirectUri && isRedirectUriError(plaidError)) {
        console.warn(
          'Plaid linkTokenCreate redirect_uri rejected; retrying without redirect_uri',
          plaidError
        );
        response = await client.linkTokenCreate(baseRequest);
      } else {
        throw linkTokenError;
      }
    }

    const linkToken = response.data.link_token;

    res.json({ link_token: linkToken });
  } catch (error: unknown) {
    const plaidError = getPlaidErrorInfo(error);
    const status = plaidError.status && plaidError.status >= 400 && plaidError.status < 600
      ? plaidError.status
      : 500;
    console.error('Plaid linkTokenCreate error:', plaidError);
    res.status(status).json({
      error: 'Failed to create link token',
      message: plaidError.message ?? 'Unknown error',
      plaid_error_code: plaidError.code,
      plaid_error_type: plaidError.type,
    });
  }
});

/**
 * POST /api/plaid/exchange-token
 * Exchange public token for access token and add to wallet's linked items (supports multiple institutions).
 * Body: { walletAddress: string, publicToken: string }
 */
router.post('/exchange-token', async (req: Request, res: Response) => {
  try {
    const client = getPlaidClient();
    if (!client) {
      return res.status(503).json({
        error: 'Plaid not configured',
        message: 'PLAID_CLIENT_ID and PLAID_SECRET must be set',
      });
    }

    const { walletAddress, publicToken } = req.body as {
      walletAddress?: string;
      publicToken?: string;
    };
    if (!walletAddress || !publicToken) {
      return res.status(400).json({
        error: 'Missing parameters',
        message: 'Request body must include walletAddress and publicToken',
      });
    }
    if (!(await ensurePlaidTokenStore(res))) return;
    const plaidScope = await resolveAuthorizedPlaidScope(req, res, walletAddress);
    if (!plaidScope) return;

    const request: ItemPublicTokenExchangeRequest = {
      public_token: publicToken,
    };
    const response = await client.itemPublicTokenExchange(request);
    const accessToken = response.data.access_token;
    const itemId = response.data.item_id;
    const key = walletAddress.toLowerCase();
    const existing = await getScopedPlaidItems(plaidScope);
    const alreadyExists = existing.some((item) => item.item_id === itemId);
    if (!alreadyExists && existing.length >= MAX_PLAID_ITEMS_PER_WALLET) {
      return res.status(400).json({
        error: 'Too many linked institutions',
        message: `Maximum ${MAX_PLAID_ITEMS_PER_WALLET} institutions can be linked per Clear account`,
      });
    }
    await plaidTokenStore.upsertItem(key, itemId, accessToken, plaidScope.memberId);
    // a bank account connected: the first activates the member (in the background)
    noteActivation({ memberId: plaidScope.memberId, wallet: key }, 'bank');

    // Invalidate balance cache so next fetch (or client refresh) returns all linked accounts
    await invalidatePlaidCaches(plaidScope);

    res.json({ success: true });
  } catch (error: unknown) {
    const err = error as { response?: { data?: unknown }; message?: string };
    console.error('Plaid exchange token error:', err.response?.data ?? err.message);
    res.status(500).json({
      error: 'Failed to exchange token',
      message: err.message ?? 'Unknown error',
    });
  }
});

/** Account in balance response; item_id identifies which linked institution (for optional per-item disconnect) */
type BalanceAccount = {
  account_id: string;
  name: string;
  mask?: string;
  current: number | null;
  available: number | null;
  limit: number | null;
  item_id?: string;
  /** Plaid account type: depository, credit, loan, investment, other */
  type?: string;
  /** Plaid account subtype e.g. checking, savings, credit card, brokerage */
  subtype?: string;
};

/** Response shape for GET /api/plaid/balances (with optional cached flag) */
const balancesResponse = (body: {
  accounts: BalanceAccount[];
  totalBankBalance: number;
  linked: boolean;
  cached?: boolean;
}) => body;

type LiabilityAccountPayload = {
  account_id: string;
  item_id: string;
  liability_type: 'credit' | 'mortgage' | 'student';
  apr_percentage: number | null;
  is_overdue: boolean | null;
  last_payment_amount: number | null;
  last_payment_date: string | null;
  last_statement_balance: number | null;
  minimum_payment_amount: number | null;
  next_payment_due_date: string | null;
  origination_principal_amount: number | null;
  loan_term: string | null;
};

type InvestmentAccountSummaryPayload = {
  account_id: string;
  item_id: string;
  name: string;
  mask?: string;
  subtype?: string;
  current: number | null;
  available: number | null;
  iso_currency_code: string | null;
  holdings_count: number;
  holdings_value: number;
  security_types: string[];
};

type PendingTransactionLike = {
  transaction_id?: string;
  account_id?: string;
  date?: string | null;
  authorized_date?: string | null;
  amount?: number | string | null;
  merchant_name?: string | null;
  name?: string | null;
  original_description?: string | null;
  iso_currency_code?: string | null;
};

function parseRefreshFlag(value: unknown): boolean {
  return value === '1' || value === 'true';
}

function formatLocalDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function parseDayFromDate(dateStr: string | null | undefined): number | null {
  if (!dateStr || typeof dateStr !== 'string' || dateStr.length < 10) return null;
  const day = Number.parseInt(dateStr.slice(8, 10), 10);
  if (!Number.isFinite(day) || Number.isNaN(day)) return null;
  return day;
}

function isDateWithinRange(dateStr: string | null | undefined, startDate: string, endDate: string): boolean {
  if (!dateStr || typeof dateStr !== 'string' || dateStr.length < 10) return false;
  return dateStr >= startDate && dateStr <= endDate;
}

const RECURRING_FALLBACK_LOOKBACK_DAYS = 210;
const RECURRING_FALLBACK_MAX_TRANSACTIONS = 2000;
const MIN_RECURRING_FALLBACK_OCCURRENCES = 3;
const RECURRING_TRANSFER_NAME_HINTS = [
  'transfer',
  'xfer',
  'zelle',
  'venmo',
  'cash app',
  'cashapp',
  'to savings',
  'from savings',
  'to checking',
  'from checking',
  'internal transfer',
];
const RECURRING_PAYROLL_NAME_HINTS = [
  'payroll',
  'salary',
  'paycheck',
  'direct deposit',
  'dir dep',
  'dd',
  'ach credit',
];
const PAYROLL_EMPLOYER_STOP_WORDS = new Set([
  'payroll',
  'salary',
  'paycheck',
  'direct',
  'deposit',
  'dep',
  'ach',
  'credit',
  'payment',
  'pmt',
  'wages',
  'earning',
  'earnings',
  'corp',
  'inc',
  'llc',
  'co',
  'company',
  'the',
]);

type RecurringFallbackTransactionLike = {
  transaction_id?: string;
  account_id?: string;
  date?: string | null;
  authorized_date?: string | null;
  amount?: number | string | null;
  merchant_name?: string | null;
  name?: string | null;
  original_description?: string | null;
  iso_currency_code?: string | null;
  pending?: boolean;
  personal_finance_category?: {
    primary?: string | null;
    detailed?: string | null;
  } | null;
};

function normalizeRecurringDescriptor(value: string): string {
  return value
    .toLowerCase()
    .replace(/\d+/g, ' ')
    .replace(/[^a-z]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenizeRecurringDescriptor(value: string): string[] {
  const normalized = normalizeRecurringDescriptor(value);
  if (!normalized) return [];
  return normalized.split(' ').filter(Boolean);
}

function toTitleCase(value: string): string {
  return value
    .split(' ')
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

function normalizePayrollEmployerName(value: string): string {
  const tokens = tokenizeRecurringDescriptor(value).filter(
    (token) => token.length > 1 && !PAYROLL_EMPLOYER_STOP_WORDS.has(token)
  );
  if (tokens.length === 0) return '';
  return Array.from(new Set(tokens)).sort().join(' ');
}

function hashStableString(input: string): string {
  let hash = 0;
  for (let i = 0; i < input.length; i += 1) {
    hash = (hash * 31 + input.charCodeAt(i)) >>> 0;
  }
  return String(hash);
}

function parseLocalDateOnly(dateStr: string | null | undefined): Date | null {
  if (!dateStr || typeof dateStr !== 'string' || dateStr.length < 10) return null;
  const [year, month, day] = dateStr.slice(0, 10).split('-').map(Number);
  if (![year, month, day].every((part) => Number.isFinite(part))) return null;
  const parsed = new Date(year, month - 1, day);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed;
}

function pickRecurringCadenceDays(intervalDays: number[]): number | null {
  if (intervalDays.length < 2) return null;
  const cadenceCandidates: Array<{ days: number; tolerance: number }> = [
    { days: 7, tolerance: 2 },   // weekly
    { days: 14, tolerance: 3 },  // bi-weekly
    { days: 15, tolerance: 3 },  // semi-monthly
    { days: 30, tolerance: 5 },  // monthly
  ];

  let best: { days: number; matches: number } | null = null;
  for (const candidate of cadenceCandidates) {
    const matches = intervalDays.filter((value) => Math.abs(value - candidate.days) <= candidate.tolerance).length;
    const ratio = matches / intervalDays.length;
    if (matches < 2 || ratio < 0.6) continue;
    if (!best || matches > best.matches) {
      best = { days: candidate.days, matches };
    }
  }

  return best?.days ?? null;
}

function isLikelyTransferInflow(tx: RecurringFallbackTransactionLike, normalizedDescriptor: string): boolean {
  const categoryText =
    `${tx.personal_finance_category?.primary ?? ''} ${tx.personal_finance_category?.detailed ?? ''}`.toLowerCase();
  if (categoryText.includes('transfer')) return true;
  return RECURRING_TRANSFER_NAME_HINTS.some((hint) => normalizedDescriptor.includes(hint));
}

function isSalaryLikeInflow(tx: RecurringFallbackTransactionLike, normalizedDescriptor: string): boolean {
  const categoryText =
    `${tx.personal_finance_category?.primary ?? ''} ${tx.personal_finance_category?.detailed ?? ''}`.toLowerCase();
  if (
    categoryText.includes('income') ||
    categoryText.includes('salary') ||
    categoryText.includes('wage') ||
    categoryText.includes('payroll')
  ) {
    return true;
  }
  return RECURRING_PAYROLL_NAME_HINTS.some((hint) => normalizedDescriptor.includes(hint));
}

async function fetchTransactionsForRange(params: {
  client: PlaidApi;
  accessToken: string;
  startDate: string;
  endDate: string;
  maxTransactions?: number;
}): Promise<RecurringFallbackTransactionLike[]> {
  const { client, accessToken, startDate, endDate, maxTransactions = RECURRING_FALLBACK_MAX_TRANSACTIONS } = params;
  const transactions: RecurringFallbackTransactionLike[] = [];
  let offset = 0;
  const count = 500;
  let totalTransactions = 0;

  do {
    const request: TransactionsGetRequest = {
      access_token: accessToken,
      start_date: startDate,
      end_date: endDate,
      options: { count, offset },
    };
    const response = await client.transactionsGet(request);
    const batch = (response.data.transactions ?? []) as RecurringFallbackTransactionLike[];
    transactions.push(...batch);
    totalTransactions = response.data.total_transactions ?? 0;
    offset += batch.length;
    if (batch.length === 0) break;
  } while (offset < totalTransactions && offset < maxTransactions);

  return transactions;
}

function detectFallbackRecurringInflows(params: {
  transactions: RecurringFallbackTransactionLike[];
  itemId: string;
  now: Date;
  currentYear: number;
  currentMonth: number;
}): RecurringStreamPayload[] {
  const { transactions, itemId, now, currentYear, currentMonth } = params;
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  type GroupEntry = {
    date: Date;
    amount: number;
    iso: string | null;
    name: string;
    isSalaryLike: boolean;
    employerName: string;
  };

  const groups = new Map<string, GroupEntry[]>();

  for (const tx of transactions) {
    if (tx.pending) continue;

    const signedAmount = Number(tx.amount);
    if (!Number.isFinite(signedAmount) || signedAmount >= 0) continue; // Plaid: inflow is negative

    const dateStr = tx.date ?? tx.authorized_date ?? null;
    const txDate = parseLocalDateOnly(dateStr);
    if (!txDate || txDate > today) continue;

    const name = tx.merchant_name || tx.name || tx.original_description || 'Deposit';
    const normalizedDescriptor = normalizeRecurringDescriptor(name);
    if (!normalizedDescriptor) continue;
    if (isLikelyTransferInflow(tx, normalizedDescriptor)) continue;
    const salaryLike = isSalaryLikeInflow(tx, normalizedDescriptor);
    const employerName = salaryLike ? normalizePayrollEmployerName(name) : '';
    const salaryGroupKey = employerName || normalizedDescriptor;
    const key = `${tx.account_id ?? 'unknown'}:${salaryLike ? `salary:${salaryGroupKey}` : `income:${normalizedDescriptor}`}`;
    const current = groups.get(key) ?? [];
    current.push({
      date: txDate,
      amount: Math.abs(signedAmount),
      iso: tx.iso_currency_code ?? null,
      name,
      isSalaryLike: salaryLike,
      employerName,
    });
    groups.set(key, current);
  }

  const fallbackStreams: RecurringStreamPayload[] = [];

  for (const [groupKey, entries] of groups.entries()) {
    if (entries.length < MIN_RECURRING_FALLBACK_OCCURRENCES) continue;

    const uniqueByDay = new Map<string, GroupEntry>();
    for (const entry of entries) {
      const dayKey = formatLocalDate(entry.date);
      const existing = uniqueByDay.get(dayKey);
      if (!existing || entry.amount > existing.amount) {
        uniqueByDay.set(dayKey, entry);
      }
    }

    const ordered = Array.from(uniqueByDay.values()).sort((a, b) => a.date.getTime() - b.date.getTime());
    if (ordered.length < MIN_RECURRING_FALLBACK_OCCURRENCES) continue;

    const intervals: number[] = [];
    for (let i = 1; i < ordered.length; i += 1) {
      const prev = ordered[i - 1].date.getTime();
      const next = ordered[i].date.getTime();
      intervals.push(Math.round((next - prev) / (24 * 60 * 60 * 1000)));
    }

    const cadenceDays = pickRecurringCadenceDays(intervals);
    if (!cadenceDays) continue;

    const lastDate = new Date(ordered[ordered.length - 1].date);
    const nextDate = new Date(lastDate);
    nextDate.setDate(nextDate.getDate() + cadenceDays);
    while (nextDate < today) {
      nextDate.setDate(nextDate.getDate() + cadenceDays);
    }

    if (nextDate.getFullYear() !== currentYear || nextDate.getMonth() !== currentMonth) continue;

    const recent = ordered.slice(-Math.min(3, ordered.length));
    const avgAmount = recent.reduce((sum, entry) => sum + entry.amount, 0) / recent.length;
    if (!Number.isFinite(avgAmount) || avgAmount <= 0) continue;

    const latest = ordered[ordered.length - 1];
    const displayName =
      latest.isSalaryLike && latest.employerName
        ? `Salary · ${toTitleCase(latest.employerName)}`
        : latest.isSalaryLike
          ? 'Salary'
          : latest.name;
    fallbackStreams.push({
      stream_id: `fallback-inflow-${itemId}-${hashStableString(groupKey)}`,
      name: displayName,
      amount: avgAmount,
      day: nextDate.getDate(),
      iso_currency_code: latest.iso,
    });
  }

  return fallbackStreams.sort((a, b) => a.day - b.day);
}

function preferredAprPercentage(aprs: Array<{ apr_type: string; apr_percentage: number }> | null | undefined): number | null {
  if (!aprs || aprs.length === 0) return null;
  const purchase = aprs.find((apr) => apr.apr_type === 'purchase_apr');
  return purchase?.apr_percentage ?? aprs[0]?.apr_percentage ?? null;
}

function asFiniteNumber(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && !Number.isNaN(value) ? value : null;
}

function pickFirstFiniteNumber(...values: Array<number | null | undefined>): number | null {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value) && !Number.isNaN(value)) {
      return value;
    }
  }
  return null;
}

function isLiabilityLikeSubtype(subtype: string): boolean {
  return (
    subtype.includes('credit') ||
    subtype.includes('loan') ||
    subtype.includes('mortgage') ||
    subtype.includes('student')
  );
}

function isLiabilityLikeAccountType(accountType?: string | null, accountSubtype?: string | null): boolean {
  const type = (accountType ?? '').toLowerCase();
  const subtype = (accountSubtype ?? '').toLowerCase();
  return type === 'credit' || type === 'loan' || isLiabilityLikeSubtype(subtype);
}

function shouldIncludeInCashBalance(accountType?: string | null, accountSubtype?: string | null): boolean {
  const type = (accountType ?? '').toLowerCase();
  const subtype = (accountSubtype ?? '').toLowerCase();

  // Explicitly exclude liability-style and investment accounts from "cash".
  if (type === 'credit' || type === 'loan' || type === 'investment') return false;
  // Guard against type/subtype mismatches where subtype still signals liability.
  if (isLiabilityLikeSubtype(subtype)) return false;
  // Depository is always cash-like.
  if (type === 'depository') return true;
  // Fallback for institutions that omit/misclassify type but provide subtype.
  if (subtype === 'checking' || subtype === 'savings' || subtype === 'money market' || subtype === 'cash management') {
    return true;
  }
  return false;
}

/**
 * /accounts/get fallback can omit liability balance fields (limit/available) for some institutions.
 * Try to enrich missing liability balance fields from /liabilities/get before deriving available credit.
 */
async function enrichLiabilityBalancesFromLiabilities(
  client: PlaidApi,
  accessToken: string,
  accounts: AccountBase[],
): Promise<AccountBase[]> {
  const shouldEnrich = accounts.some((acc) => {
    if (!isLiabilityLikeAccountType(acc.type, acc.subtype)) return false;
    const balances = acc.balances;
    return (
      asFiniteNumber(balances?.current) == null ||
      asFiniteNumber(balances?.available) == null ||
      asFiniteNumber(balances?.limit) == null
    );
  });

  if (!shouldEnrich) return accounts;

  try {
    const request: LiabilitiesGetRequest = { access_token: accessToken };
    const response = await client.liabilitiesGet(request);
    const liabilityAccounts = response.data.accounts ?? [];
    if (liabilityAccounts.length === 0) return accounts;

    const byId = new Map(liabilityAccounts.map((account) => [account.account_id, account]));
    return accounts.map((acc) => {
      if (!isLiabilityLikeAccountType(acc.type, acc.subtype)) return acc;
      const liabilityAccount = byId.get(acc.account_id);
      if (!liabilityAccount) return acc;

      const existingBalances = acc.balances ?? liabilityAccount.balances;
      if (!existingBalances) return acc;

      const resolvedCurrent = pickFirstFiniteNumber(
        asFiniteNumber(acc.balances?.current),
        asFiniteNumber(liabilityAccount.balances?.current),
      );
      const resolvedAvailable = pickFirstFiniteNumber(
        asFiniteNumber(acc.balances?.available),
        asFiniteNumber(liabilityAccount.balances?.available),
      );
      const resolvedLimit = pickFirstFiniteNumber(
        asFiniteNumber(acc.balances?.limit),
        asFiniteNumber(liabilityAccount.balances?.limit),
      );

      return {
        ...acc,
        balances: {
          ...existingBalances,
          current: resolvedCurrent,
          available: resolvedAvailable,
          limit: resolvedLimit,
        },
      };
    });
  } catch (err: unknown) {
    const info = getPlaidErrorInfo(err);
    if (info.code === 'ITEM_LOGIN_REQUIRED' || info.code === 'INVALID_ACCESS_TOKEN') {
      throw err;
    }
    if (
      info.code === 'PRODUCTS_NOT_SUPPORTED' ||
      info.code === 'PRODUCT_NOT_READY' ||
      info.code === 'RATE_LIMIT_EXCEEDED' ||
      info.status === 429
    ) {
      return accounts;
    }
    console.warn('Plaid liabilities fallback for balances failed:', info);
    return accounts;
  }
}

/**
 * For some institutions, /accounts/get fallback can omit `available` for liability accounts.
 * In that case derive available credit using Plaid's documented relationship:
 * available ~= limit - current - pending_outflows + pending_inflows
 * where pending transaction amounts are signed (outflows positive, inflows negative),
 * so: limit - current - pendingSigned.
 */
async function applyDerivedLiabilityAvailable(
  client: PlaidApi,
  accessToken: string,
  accounts: AccountBase[],
): Promise<AccountBase[]> {
  const targetAccountIds = new Set(
    accounts
      .filter((acc) => {
        const available = acc.balances?.available;
        const limit = acc.balances?.limit;
        const current = acc.balances?.current;
        const needsDerivation =
          (available == null || Number.isNaN(available)) &&
          typeof limit === 'number' &&
          !Number.isNaN(limit) &&
          typeof current === 'number' &&
          !Number.isNaN(current);
        return needsDerivation && isLiabilityLikeAccountType(acc.type, acc.subtype);
      })
      .map((acc) => acc.account_id)
  );

  if (targetAccountIds.size === 0) return accounts;

  try {
    const now = new Date();
    const start = new Date(now);
    start.setDate(start.getDate() - 30);
    const pendingRequest: TransactionsGetRequest = {
      access_token: accessToken,
      start_date: formatLocalDate(start),
      end_date: formatLocalDate(now),
      // We only need pending_transactions from this response.
      options: { count: 1, offset: 0 },
    };
    const pendingResponse = await client.transactionsGet(pendingRequest);
    const pendingTransactions =
      (pendingResponse.data as { pending_transactions?: PendingTransactionLike[] })
        .pending_transactions ?? [];

    const pendingSignedByAccount = new Map<string, number>();
    for (const pendingTx of pendingTransactions) {
      const accountId = pendingTx.account_id;
      if (!accountId || !targetAccountIds.has(accountId)) continue;
      const amount = Number(pendingTx.amount);
      if (!Number.isFinite(amount) || Number.isNaN(amount)) continue;
      pendingSignedByAccount.set(
        accountId,
        (pendingSignedByAccount.get(accountId) ?? 0) + amount
      );
    }

    return accounts.map((acc) => {
      if (!targetAccountIds.has(acc.account_id)) return acc;
      const limit = acc.balances?.limit;
      const current = acc.balances?.current;
      if (
        typeof limit !== 'number' ||
        Number.isNaN(limit) ||
        typeof current !== 'number' ||
        Number.isNaN(current)
      ) {
        return acc;
      }

      const pendingSigned = pendingSignedByAccount.get(acc.account_id) ?? 0;
      const derivedAvailable = Math.max(limit - current - pendingSigned, 0);
      if (!acc.balances) return acc;

      return {
        ...acc,
        balances: {
          ...acc.balances,
          available: derivedAvailable,
        },
      };
    });
  } catch (err: unknown) {
    const info = getPlaidErrorInfo(err);
    // Fail open: if pending lookup fails/rate-limits, keep original balances.
    console.warn('Plaid pending fallback for derived liability available failed:', info);
    return accounts;
  }
}

function computeTotalBankCash(accounts: BalanceAccount[]): number {
  return accounts.reduce((sum, account) => {
    const availableOrCurrent =
      typeof account.available === 'number' && !Number.isNaN(account.available)
        ? account.available
        : account.current;
    if (typeof availableOrCurrent !== 'number' || Number.isNaN(availableOrCurrent)) return sum;
    if (!shouldIncludeInCashBalance(account.type, account.subtype)) return sum;
    return sum + availableOrCurrent;
  }, 0);
}

/**
 * GET /api/plaid/balances?walletAddress=0x...
 * Get balances for all linked bank accounts (all institutions). Aggregates multiple items per wallet.
 * Cached server-side (Redis) to reduce Plaid API usage (~$0.10/call). TTL via CACHE_TTL_PLAID_BALANCES (default 1 hour).
 */
router.get('/balances', async (req: Request, res: Response) => {
  try {
    const client = getPlaidClient();
    if (!client) {
      return res.status(503).json({
        error: 'Plaid not configured',
        message: 'PLAID_CLIENT_ID and PLAID_SECRET must be set',
      });
    }

    const walletAddress = req.query.walletAddress as string | undefined;
    if (!walletAddress) {
      return res.status(400).json({
        error: 'Missing walletAddress',
        message: 'Query parameter walletAddress is required',
      });
    }
    if (!(await ensurePlaidTokenStore(res))) return;
    const plaidScope = await resolveAuthorizedPlaidScope(req, res, walletAddress);
    if (!plaidScope) return;
    const items = await getScopedPlaidItems(plaidScope);
    if (items.length === 0) {
      return res.json(balancesResponse({
        accounts: [],
        totalBankBalance: 0,
        linked: false,
      }));
    }

    const skipCache = parseRefreshFlag(req.query.refresh);
    const cacheService = await getCacheService();
    const cacheKey = CacheKeys.plaidBalances(plaidScope.cacheKey);
    const ttl = parseInt(process.env.CACHE_TTL_PLAID_BALANCES || '3600', 10); // 1 hour default (~$0.10/call)

    if (cacheService && !skipCache) {
      const cached = await cacheService.get<{
        accounts: BalanceAccount[];
        totalBankBalance: number;
        linked: boolean;
      }>(cacheKey);
      if (cached) {
        const normalizedTotalBankBalance = computeTotalBankCash(cached.accounts ?? []);
        if (Math.abs(normalizedTotalBankBalance - cached.totalBankBalance) > 0.000001) {
          const normalizedCached = {
            ...cached,
            totalBankBalance: normalizedTotalBankBalance,
          };
          await cacheService.set(cacheKey, normalizedCached, ttl);
          return res.json(balancesResponse({ ...normalizedCached, cached: true }));
        }
        return res.json(balancesResponse({ ...cached, cached: true }));
      }
    }

    const accountList: BalanceAccount[] = [];
    const staleItemIds = new Set<string>();
    // De-dupe accounts even across re-links where Plaid may mint new account_ids
    // Prefer mask+name when mask exists, otherwise fall back to account_id.
    const seenAccountKeys = new Set<string>();
    // Detect duplicate Items (user linked same institution twice) by fingerprinting the account list.
    // If two Items return the same set of accounts, we keep the first and drop the duplicate to avoid repeated calls.
    const seenItemFingerprints = new Set<string>();

    for (const item of items) {
      try {
        let accounts: AccountBase[] = [];

        try {
          const request: AccountsBalanceGetRequest = {
            access_token: item.access_token,
            options: {
              min_last_updated_datetime: PLAID_BALANCE_MIN_LAST_UPDATED_DATETIME,
            },
          };
          const response = await client.accountsBalanceGet(request);
          accounts = response.data.accounts ?? [];
        } catch (balanceErr: unknown) {
          const info = getPlaidErrorInfo(balanceErr);
          const errorCode = info.code;
          const message = (info.message || '').toLowerCase();

          if (errorCode === 'ITEM_LOGIN_REQUIRED' || errorCode === 'INVALID_ACCESS_TOKEN') {
            console.warn('Plaid item invalid, removing:', item.item_id, info);
            staleItemIds.add(item.item_id);
            continue;
          }

          const shouldFallbackToAccountsGet =
            info.status === 429 ||
            errorCode === 'RATE_LIMIT_EXCEEDED' ||
            errorCode === 'LAST_UPDATED_DATETIME_OUT_OF_RANGE' ||
            (errorCode === 'INVALID_FIELD' && message.includes('min_last_updated_datetime'));

          if (!shouldFallbackToAccountsGet) {
            throw balanceErr;
          }

          console.warn(
            'Plaid accountsBalanceGet fallback to accountsGet:',
            item.item_id,
            info
          );
          try {
            const fallbackRequest: AccountsGetRequest = {
              access_token: item.access_token,
            };
            const fallbackResponse = await client.accountsGet(fallbackRequest);
            accounts = fallbackResponse.data.accounts ?? [];
          } catch (fallbackErr: unknown) {
            const fallbackInfo = getPlaidErrorInfo(fallbackErr);
            const fallbackErrorCode = fallbackInfo.code;
            if (
              fallbackErrorCode === 'ITEM_LOGIN_REQUIRED' ||
              fallbackErrorCode === 'INVALID_ACCESS_TOKEN'
            ) {
              console.warn('Plaid item invalid during accountsGet fallback, removing:', item.item_id, fallbackInfo);
              staleItemIds.add(item.item_id);
              continue;
            }
            if (
              fallbackInfo.status === 429 ||
              fallbackErrorCode === 'RATE_LIMIT_EXCEEDED'
            ) {
              console.warn('Plaid accountsGet fallback rate-limited, skipping item for now:', item.item_id, fallbackInfo);
              continue;
            }
            throw fallbackErr;
          }
        }

        accounts = await enrichLiabilityBalancesFromLiabilities(
          client,
          item.access_token,
          accounts
        );
        accounts = await applyDerivedLiabilityAvailable(
          client,
          item.access_token,
          accounts
        );

        // Fingerprint for this Item (stable across refresh): sorted list of name+mask pairs
        const fingerprint = accounts
          .map((a) => `${a.name}|${a.mask ?? ''}`)
          .sort()
          .join('||');
        if (fingerprint && seenItemFingerprints.has(fingerprint)) {
          // Duplicate link of the same institution/accounts; drop this item
          staleItemIds.add(item.item_id);
          continue;
        }
        if (fingerprint) seenItemFingerprints.add(fingerprint);

        for (const acc of accounts) {
          const key = acc.mask ? `${acc.mask}|${acc.name}` : acc.account_id;
          if (seenAccountKeys.has(key)) continue;
          seenAccountKeys.add(key);
          accountList.push({
            account_id: acc.account_id,
            name: acc.name,
            mask: acc.mask ?? undefined,
            current: acc.balances?.current ?? null,
            available: acc.balances?.available ?? null,
            limit: acc.balances?.limit ?? null,
            item_id: item.item_id,
            type: acc.type ?? undefined,
            subtype: acc.subtype ?? undefined,
          });
        }
      } catch (itemErr: unknown) {
        const info = getPlaidErrorInfo(itemErr);
        const errorCode = info.code;
        if (errorCode === 'ITEM_LOGIN_REQUIRED' || errorCode === 'INVALID_ACCESS_TOKEN') {
          // This institution needs re-link; drop it and continue with others
          console.warn('Plaid item invalid, removing:', item.item_id, info);
          staleItemIds.add(item.item_id);
          continue;
        }
        throw itemErr;
      }
    }

    // Persist removal of any invalid/duplicate items
    if (staleItemIds.size > 0) {
      await Promise.all([...staleItemIds].map((itemId) => deleteScopedPlaidItem(plaidScope, itemId)));
      await invalidatePlaidCaches(plaidScope);
    }

    const remainingItemsCount = Math.max(0, items.length - staleItemIds.size);
    const totalBankBalance = computeTotalBankCash(accountList);
    const payload = { accounts: accountList, totalBankBalance, linked: remainingItemsCount > 0 };
    if (cacheService) {
      await cacheService.set(cacheKey, payload, ttl);
    }
    return res.json(balancesResponse(payload));
  } catch (error: unknown) {
    const info = getPlaidErrorInfo(error);
    const errorCode = info.code;
    if (errorCode === 'ITEM_LOGIN_REQUIRED' || errorCode === 'INVALID_ACCESS_TOKEN') {
      const walletAddress = req.query.walletAddress as string | undefined;
      if (walletAddress) {
        const plaidScope = await resolvePlaidScopeContext(req, walletAddress);
        try {
          await deleteAllScopedPlaidItems(plaidScope);
        } catch (storeError) {
          console.warn('Failed to clear invalid Plaid items:', storeError);
        }
        await invalidatePlaidCaches(plaidScope);
      }
      return res.json(balancesResponse({
        accounts: [],
        totalBankBalance: 0,
        linked: false,
      }));
    }
    const status = info.status && info.status >= 400 && info.status < 600 ? info.status : 500;
    console.error('Plaid balances error:', info);
    res.status(status).json({
      error: 'Failed to get balances',
      message: info.message ?? 'Unknown error',
      plaid_error_code: info.code,
      plaid_error_type: info.type,
    });
  }
});

/**
 * GET /api/plaid/liabilities?walletAddress=0x...
 * Fetch credit/mortgage/student liability details for linked items.
 * Uses Plaid /liabilities/get. Cached server-side. Pass refresh=1 to skip cache.
 */
router.get('/liabilities', async (req: Request, res: Response) => {
  try {
    const client = getPlaidClient();
    if (!client) {
      return res.status(503).json({
        error: 'Plaid not configured',
        message: 'PLAID_CLIENT_ID and PLAID_SECRET must be set',
      });
    }

    const walletAddress = req.query.walletAddress as string | undefined;
    if (!walletAddress) {
      return res.status(400).json({
        error: 'Missing walletAddress',
        message: 'Query parameter walletAddress is required',
      });
    }
    if (!(await ensurePlaidTokenStore(res))) return;
    const plaidScope = await resolveAuthorizedPlaidScope(req, res, walletAddress);
    if (!plaidScope) return;
    const items = await getScopedPlaidItems(plaidScope);
    if (items.length === 0) {
      return res.json({ accounts: [], linked: false, cached: false });
    }

    const skipCache = parseRefreshFlag(req.query.refresh);
    const cacheService = await getCacheService();
    const cacheKey = CacheKeys.plaidLiabilities(plaidScope.cacheKey);
    const ttl = parseInt(process.env.CACHE_TTL_PLAID_LIABILITIES || '3600', 10);

    if (cacheService && !skipCache) {
      const cached = await cacheService.get<{ accounts: LiabilityAccountPayload[] }>(cacheKey);
      if (cached?.accounts) {
        return res.json({ accounts: cached.accounts, linked: true, cached: true });
      }
    }

    const liabilityAccounts: LiabilityAccountPayload[] = [];
    const seenLiabilityAccounts = new Set<string>();
    const staleItemIds = new Set<string>();

    for (const item of items) {
      try {
        const request: LiabilitiesGetRequest = { access_token: item.access_token };
        const response = await client.liabilitiesGet(request);
        const liabilities = response.data.liabilities;

        for (const credit of liabilities.credit ?? []) {
          if (!credit.account_id) continue;
          const dedupeKey = `${item.item_id}|${credit.account_id}`;
          if (seenLiabilityAccounts.has(dedupeKey)) continue;
          seenLiabilityAccounts.add(dedupeKey);
          liabilityAccounts.push({
            account_id: credit.account_id,
            item_id: item.item_id,
            liability_type: 'credit',
            apr_percentage: preferredAprPercentage(credit.aprs),
            is_overdue: credit.is_overdue ?? null,
            last_payment_amount: credit.last_payment_amount ?? null,
            last_payment_date: credit.last_payment_date ?? null,
            last_statement_balance: credit.last_statement_balance ?? null,
            minimum_payment_amount: credit.minimum_payment_amount ?? null,
            next_payment_due_date: credit.next_payment_due_date ?? null,
            origination_principal_amount: null,
            loan_term: null,
          });
        }

        for (const mortgage of liabilities.mortgage ?? []) {
          const dedupeKey = `${item.item_id}|${mortgage.account_id}`;
          if (seenLiabilityAccounts.has(dedupeKey)) continue;
          seenLiabilityAccounts.add(dedupeKey);
          liabilityAccounts.push({
            account_id: mortgage.account_id,
            item_id: item.item_id,
            liability_type: 'mortgage',
            apr_percentage: mortgage.interest_rate?.percentage ?? null,
            is_overdue: mortgage.past_due_amount != null ? mortgage.past_due_amount > 0 : null,
            last_payment_amount: mortgage.last_payment_amount ?? null,
            last_payment_date: mortgage.last_payment_date ?? null,
            last_statement_balance: null,
            minimum_payment_amount: mortgage.next_monthly_payment ?? null,
            next_payment_due_date: mortgage.next_payment_due_date ?? null,
            origination_principal_amount: mortgage.origination_principal_amount ?? null,
            loan_term: mortgage.loan_term ?? null,
          });
        }

        for (const student of liabilities.student ?? []) {
          if (!student.account_id) continue;
          const dedupeKey = `${item.item_id}|${student.account_id}`;
          if (seenLiabilityAccounts.has(dedupeKey)) continue;
          seenLiabilityAccounts.add(dedupeKey);
          liabilityAccounts.push({
            account_id: student.account_id,
            item_id: item.item_id,
            liability_type: 'student',
            apr_percentage: student.interest_rate_percentage ?? null,
            is_overdue: student.is_overdue ?? null,
            last_payment_amount: student.last_payment_amount ?? null,
            last_payment_date: student.last_payment_date ?? null,
            last_statement_balance: student.last_statement_balance ?? null,
            minimum_payment_amount: student.minimum_payment_amount ?? null,
            next_payment_due_date: student.next_payment_due_date ?? null,
            origination_principal_amount: student.origination_principal_amount ?? null,
            loan_term: null,
          });
        }
      } catch (itemErr: unknown) {
        const err = itemErr as { response?: { data?: { error_code?: string } }; message?: string };
        const errorCode = err.response?.data?.error_code;
        if (errorCode === 'ITEM_LOGIN_REQUIRED' || errorCode === 'INVALID_ACCESS_TOKEN') {
          staleItemIds.add(item.item_id);
          continue;
        }
        if (errorCode === 'PRODUCTS_NOT_SUPPORTED' || errorCode === 'PRODUCT_NOT_READY') continue;
        throw itemErr;
      }
    }

    if (staleItemIds.size > 0) {
      await Promise.all([...staleItemIds].map((itemId) => deleteScopedPlaidItem(plaidScope, itemId)));
      await invalidatePlaidCaches(plaidScope);
    }

    const payload = { accounts: liabilityAccounts };
    if (cacheService) {
      await cacheService.set(cacheKey, payload, ttl);
    }
    return res.json({ ...payload, linked: true, cached: false });
  } catch (error: unknown) {
    const err = error as { response?: { data?: unknown }; message?: string };
    console.error('Plaid liabilities error:', err.response?.data ?? err.message);
    res.status(500).json({
      error: 'Failed to get liabilities',
      message: err.message ?? 'Unknown error',
    });
  }
});

/**
 * GET /api/plaid/investments/accounts?walletAddress=0x...
 * Fetch account-level investment summaries for linked items.
 * Uses Plaid /investments/holdings/get and aggregates holdings by account.
 * Cached server-side. Pass refresh=1 to skip cache.
 */
router.get('/investments/accounts', async (req: Request, res: Response) => {
  try {
    const client = getPlaidClient();
    if (!client) {
      return res.status(503).json({
        error: 'Plaid not configured',
        message: 'PLAID_CLIENT_ID and PLAID_SECRET must be set',
      });
    }

    const walletAddress = req.query.walletAddress as string | undefined;
    if (!walletAddress) {
      return res.status(400).json({
        error: 'Missing walletAddress',
        message: 'Query parameter walletAddress is required',
      });
    }
    if (!(await ensurePlaidTokenStore(res))) return;
    const plaidScope = await resolveAuthorizedPlaidScope(req, res, walletAddress);
    if (!plaidScope) return;
    const items = await getScopedPlaidItems(plaidScope);
    if (items.length === 0) {
      return res.json({ accounts: [], linked: false, cached: false });
    }

    const skipCache = parseRefreshFlag(req.query.refresh);
    const cacheService = await getCacheService();
    const cacheKey = CacheKeys.plaidInvestmentAccounts(plaidScope.cacheKey);
    const ttl = parseInt(process.env.CACHE_TTL_PLAID_INVESTMENT_ACCOUNTS || '3600', 10);

    if (cacheService && !skipCache) {
      const cached = await cacheService.get<{ accounts: InvestmentAccountSummaryPayload[] }>(cacheKey);
      if (cached?.accounts) {
        return res.json({ accounts: cached.accounts, linked: true, cached: true });
      }
    }

    const accountSummaries: InvestmentAccountSummaryPayload[] = [];
    const seenAccounts = new Set<string>();
    const staleItemIds = new Set<string>();

    for (const item of items) {
      try {
        const request: InvestmentsHoldingsGetRequest = { access_token: item.access_token };
        const response = await client.investmentsHoldingsGet(request);
        const accounts = response.data.accounts ?? [];
        const holdings = response.data.holdings ?? [];
        const securities = response.data.securities ?? [];
        const securityMap = new Map(securities.map((s) => [s.security_id, s]));
        const accountMap = new Map<string, InvestmentAccountSummaryPayload>();
        const securityTypesByAccount = new Map<string, Set<string>>();

        for (const account of accounts) {
          accountMap.set(account.account_id, {
            account_id: account.account_id,
            item_id: item.item_id,
            name: account.name,
            mask: account.mask ?? undefined,
            subtype: account.subtype ?? undefined,
            current: account.balances?.current ?? null,
            available: account.balances?.available ?? null,
            iso_currency_code: account.balances?.iso_currency_code ?? null,
            holdings_count: 0,
            holdings_value: 0,
            security_types: [],
          });
        }

        for (const holding of holdings) {
          const summary = accountMap.get(holding.account_id);
          if (!summary) continue;
          summary.holdings_count += 1;
          summary.holdings_value += holding.institution_value ?? 0;
          if (!summary.iso_currency_code) {
            summary.iso_currency_code = holding.iso_currency_code ?? null;
          }
          const securityType = securityMap.get(holding.security_id)?.type;
          if (securityType) {
            let set = securityTypesByAccount.get(holding.account_id);
            if (!set) {
              set = new Set<string>();
              securityTypesByAccount.set(holding.account_id, set);
            }
            set.add(securityType);
          }
        }

        for (const [accountId, summary] of accountMap.entries()) {
          const dedupeKey = `${item.item_id}|${accountId}`;
          if (seenAccounts.has(dedupeKey)) continue;
          seenAccounts.add(dedupeKey);
          summary.security_types = Array.from(securityTypesByAccount.get(accountId) ?? []);
          accountSummaries.push(summary);
        }
      } catch (itemErr: unknown) {
        const err = itemErr as { response?: { data?: { error_code?: string } }; message?: string };
        const errorCode = err.response?.data?.error_code;
        if (errorCode === 'PRODUCT_NOT_READY' || errorCode === 'PRODUCTS_NOT_SUPPORTED') continue;
        if (errorCode === 'ITEM_LOGIN_REQUIRED' || errorCode === 'INVALID_ACCESS_TOKEN') {
          staleItemIds.add(item.item_id);
          continue;
        }
        throw itemErr;
      }
    }

    if (staleItemIds.size > 0) {
      await Promise.all([...staleItemIds].map((itemId) => deleteScopedPlaidItem(plaidScope, itemId)));
      await invalidatePlaidCaches(plaidScope);
    }

    const payload = { accounts: accountSummaries };
    if (cacheService) {
      await cacheService.set(cacheKey, payload, ttl);
    }
    return res.json({ ...payload, linked: true, cached: false });
  } catch (error: unknown) {
    const err = error as { response?: { data?: unknown }; message?: string };
    console.error('Plaid investment accounts error:', err.response?.data ?? err.message);
    res.status(500).json({
      error: 'Failed to get investment account summaries',
      message: err.message ?? 'Unknown error',
    });
  }
});

/** Normalized investment holding for API response (holding + security joined) */
type InvestmentHoldingPayload = {
  holding_id: string;
  account_id: string;
  security_id: string;
  name: string;
  ticker_symbol: string | null;
  security_type: string | null;
  quantity: number;
  institution_value: number;
  cost_basis: number | null;
  institution_price: number;
  iso_currency_code: string | null;
  item_id: string;
};

/**
 * GET /api/plaid/investments/holdings?walletAddress=0x...
 * Fetch investment holdings for all linked items (brokerage accounts).
 * Uses Plaid /investments/holdings/get. Cached server-side. Pass refresh=1 to skip cache.
 * Returns empty array if no items or Investments product not ready for an item.
 */
router.get('/investments/holdings', async (req: Request, res: Response) => {
  try {
    const client = getPlaidClient();
    if (!client) {
      return res.status(503).json({
        error: 'Plaid not configured',
        message: 'PLAID_CLIENT_ID and PLAID_SECRET must be set',
      });
    }

    const walletAddress = req.query.walletAddress as string | undefined;
    if (!walletAddress) {
      return res.status(400).json({
        error: 'Missing walletAddress',
        message: 'Query parameter walletAddress is required',
      });
    }
    if (!(await ensurePlaidTokenStore(res))) return;
    const plaidScope = await resolveAuthorizedPlaidScope(req, res, walletAddress);
    if (!plaidScope) return;
    const items = await getScopedPlaidItems(plaidScope);
    if (items.length === 0) {
      return res.json({ holdings: [], linked: false, cached: false });
    }

    const skipCache = req.query.refresh === '1' || req.query.refresh === 'true';
    const cacheService = await getCacheService();
    const cacheKey = CacheKeys.plaidInvestmentsHoldings(plaidScope.cacheKey);
    const ttl = parseInt(process.env.CACHE_TTL_PLAID_BALANCES || '3600', 10);

    if (cacheService && !skipCache) {
      const cached = await cacheService.get<{ holdings: InvestmentHoldingPayload[] }>(cacheKey);
      if (cached?.holdings) {
        return res.json({ holdings: cached.holdings, linked: true, cached: true });
      }
    }

    const allHoldings: InvestmentHoldingPayload[] = [];
    const seenHoldingKeys = new Set<string>();
    const staleItemIds = new Set<string>();

    for (const item of items) {
      try {
        const request: InvestmentsHoldingsGetRequest = { access_token: item.access_token };
        const response = await client.investmentsHoldingsGet(request);
        const holdings = response.data.holdings ?? [];
        const securities = response.data.securities ?? [];
        const securityMap = new Map(securities.map((s) => [s.security_id, s]));

        for (const h of holdings) {
          const sec = securityMap.get(h.security_id);
          const keyId = `${item.item_id}|${h.account_id}|${h.security_id}`;
          if (seenHoldingKeys.has(keyId)) continue;
          seenHoldingKeys.add(keyId);
          allHoldings.push({
            holding_id: `${h.account_id}-${h.security_id}`,
            account_id: h.account_id,
            security_id: h.security_id,
            name: sec?.name ?? 'Unknown',
            ticker_symbol: sec?.ticker_symbol ?? null,
            security_type: sec?.type ?? null,
            quantity: h.quantity ?? 0,
            institution_value: h.institution_value ?? 0,
            cost_basis: h.cost_basis ?? null,
            institution_price: h.institution_price ?? 0,
            iso_currency_code: h.iso_currency_code ?? null,
            item_id: item.item_id,
          });
        }
      } catch (itemErr: unknown) {
        const err = itemErr as { response?: { data?: { error_code?: string } }; message?: string };
        const errorCode = err.response?.data?.error_code;
        if (errorCode === 'PRODUCT_NOT_READY' || errorCode === 'ITEM_LOGIN_REQUIRED' || errorCode === 'INVALID_ACCESS_TOKEN') {
          if (errorCode === 'ITEM_LOGIN_REQUIRED' || errorCode === 'INVALID_ACCESS_TOKEN') {
            staleItemIds.add(item.item_id);
          }
          continue;
        }
        throw itemErr;
      }
    }

    if (staleItemIds.size > 0) {
      await Promise.all([...staleItemIds].map((itemId) => deleteScopedPlaidItem(plaidScope, itemId)));
      await invalidatePlaidCaches(plaidScope);
    }

    const payload = { holdings: allHoldings };
    if (cacheService) {
      await cacheService.set(cacheKey, payload, ttl);
    }
    return res.json({ holdings: allHoldings, linked: items.length > 0, cached: false });
  } catch (error: unknown) {
    const err = error as { response?: { data?: unknown }; message?: string };
    console.error('Plaid investments holdings error:', err.response?.data ?? err.message);
    res.status(500).json({
      error: 'Failed to get investment holdings',
      message: err.message ?? 'Unknown error',
    });
  }
});

/**
 * POST /api/plaid/investments/refresh
 * Trigger on-demand refresh of investment data for the wallet's linked items.
 * See https://plaid.com/docs/investments/#investmentsrefresh
 * Body: { walletAddress: string }
 */
router.post('/investments/refresh', async (req: Request, res: Response) => {
  try {
    const client = getPlaidClient();
    if (!client) {
      return res.status(503).json({
        error: 'Plaid not configured',
        message: 'PLAID_CLIENT_ID and PLAID_SECRET must be set',
      });
    }

    const { walletAddress } = req.body as { walletAddress?: string };
    if (!walletAddress || typeof walletAddress !== 'string') {
      return res.status(400).json({
        error: 'Missing walletAddress',
        message: 'Request body must include walletAddress',
      });
    }
    if (!(await ensurePlaidTokenStore(res))) return;
    const plaidScope = await resolveAuthorizedPlaidScope(req, res, walletAddress);
    if (!plaidScope) return;
    const items = await getScopedPlaidItems(plaidScope);
    if (items.length === 0) {
      return res.json({ success: true, message: 'No linked items' });
    }

    for (const item of items) {
      try {
        const request: InvestmentsRefreshRequest = { access_token: item.access_token };
        await client.investmentsRefresh(request);
      } catch (itemErr: unknown) {
        const err = itemErr as { response?: { data?: { error_code?: string } }; message?: string };
        if (err.response?.data?.error_code === 'PRODUCT_NOT_READY') continue;
        throw itemErr;
      }
    }

    await invalidatePlaidCaches(plaidScope);

    res.json({ success: true });
  } catch (error: unknown) {
    const err = error as { response?: { data?: unknown }; message?: string };
    console.error('Plaid investments refresh error:', err.response?.data ?? err.message);
    res.status(500).json({
      error: 'Failed to refresh investment data',
      message: err.message ?? 'Unknown error',
    });
  }
});

/** Normalized recurring stream for API response (day = day of month from predicted_next_date) */
type RecurringStreamPayload = {
  stream_id: string;
  name: string;
  amount: number;
  day: number;
  iso_currency_code: string | null;
};

/**
 * GET /api/plaid/recurring-transactions?walletAddress=0x...
 * Fetch recurring inflow (deposits) and outflow (subscriptions/expenses) streams via Plaid
 * /transactions/recurring/get. Cached server-side to avoid excessive Plaid API calls.
 * Only called when user has linked accounts and Upcoming Transactions is shown.
 */
router.get('/recurring-transactions', async (req: Request, res: Response) => {
  try {
    const client = getPlaidClient();
    if (!client) {
      return res.status(503).json({
        error: 'Plaid not configured',
        message: 'PLAID_CLIENT_ID and PLAID_SECRET must be set',
      });
    }

    const walletAddress = req.query.walletAddress as string | undefined;
    if (!walletAddress) {
      return res.status(400).json({
        error: 'Missing walletAddress',
        message: 'Query parameter walletAddress is required',
      });
    }
    if (!(await ensurePlaidTokenStore(res))) return;
    const plaidScope = await resolveAuthorizedPlaidScope(req, res, walletAddress);
    if (!plaidScope) return;
    const items = await getScopedPlaidItems(plaidScope);
    if (items.length === 0) {
      return res.json({
        inflowStreams: [],
        outflowStreams: [],
        linked: false,
        cached: false,
      });
    }

    const skipCache = parseRefreshFlag(req.query.refresh);
    const cacheService = await getCacheService();
    const cacheKey = CacheKeys.plaidRecurringTransactions(plaidScope.cacheKey);
    const ttl = parseInt(process.env.CACHE_TTL_PLAID_RECURRING ?? '86400', 10); // 24h default – recurring streams change rarely (monthly scale)

    if (cacheService && !skipCache) {
      const cached = await cacheService.get<{
        inflowStreams: RecurringStreamPayload[];
        outflowStreams: RecurringStreamPayload[];
        notReady?: boolean;
      }>(cacheKey);
      if (cached) {
        return res.json({ ...cached, linked: true, cached: true });
      }
    }

    const inflowStreams: RecurringStreamPayload[] = [];
    const outflowStreams: RecurringStreamPayload[] = [];
    const seenInflow = new Set<string>();
    const seenOutflow = new Set<string>();
    const staleItemIds = new Set<string>();
    let hadNotReadyItem = false;
    let usedPendingFallback = false;
    let usedHistoricalInflowFallback = false;

    const now = new Date();
    const currentMonth = now.getMonth();
    const currentYear = now.getFullYear();
    const currentDay = now.getDate();
    const startDate = formatLocalDate(new Date(currentYear, currentMonth, 1));
    const endDate = formatLocalDate(new Date(currentYear, currentMonth + 1, 0));

    for (const item of items) {
      try {
        let itemHasUpcomingInflow = false;
        let itemHasUpcomingOutflow = false;
        const request: TransactionsRecurringGetRequest = { access_token: item.access_token };
        const response = await client.transactionsRecurringGet(request);
        const inflow = response.data.inflow_streams ?? [];
        const outflow = response.data.outflow_streams ?? [];

        for (const s of inflow) {
          if (seenInflow.has(s.stream_id)) continue;
          seenInflow.add(s.stream_id);
          const nextDate = s.predicted_next_date;
          if (!nextDate) continue;
          const [y, m, d] = nextDate.split('-').map(Number);
          if (y !== currentYear || m !== currentMonth + 1) continue;
          const amount = s.last_amount?.amount != null ? Math.abs(Number(s.last_amount.amount)) : (s.average_amount?.amount != null ? Math.abs(Number(s.average_amount.amount)) : 0);
          const iso = s.last_amount?.iso_currency_code ?? s.average_amount?.iso_currency_code ?? null;
          inflowStreams.push({
            stream_id: s.stream_id,
            name: s.merchant_name || s.description || 'Deposit',
            amount,
            day: d,
            iso_currency_code: iso,
          });
          itemHasUpcomingInflow = true;
        }

        for (const s of outflow) {
          if (seenOutflow.has(s.stream_id)) continue;
          seenOutflow.add(s.stream_id);
          const nextDate = s.predicted_next_date;
          if (!nextDate) continue;
          const [y, m, d] = nextDate.split('-').map(Number);
          if (y !== currentYear || m !== currentMonth + 1) continue;
          const amount = s.last_amount?.amount != null ? Math.abs(Number(s.last_amount.amount)) : (s.average_amount?.amount != null ? Math.abs(Number(s.average_amount.amount)) : 0);
          const iso = s.last_amount?.iso_currency_code ?? s.average_amount?.iso_currency_code ?? null;
          outflowStreams.push({
            stream_id: s.stream_id,
            name: s.merchant_name || s.description || 'Payment',
            amount,
            day: d,
            iso_currency_code: iso,
          });
          itemHasUpcomingOutflow = true;
        }

        // Fallback: if recurring streams are empty/not detected yet, use pending transactions for upcoming days.
        if (!itemHasUpcomingInflow && !itemHasUpcomingOutflow) {
          const pendingRequest: TransactionsGetRequest = {
            access_token: item.access_token,
            start_date: startDate,
            end_date: endDate,
            options: { count: 500, offset: 0 },
          };
          const pendingResponse = await client.transactionsGet(pendingRequest);
          const pendingTransactions =
            (pendingResponse.data as { pending_transactions?: PendingTransactionLike[] })
              .pending_transactions ?? [];

          for (const pendingTx of pendingTransactions) {
            const txDate = pendingTx.date ?? pendingTx.authorized_date ?? null;
            if (!isDateWithinRange(txDate, startDate, endDate)) continue;
            const day = parseDayFromDate(txDate);
            if (day == null || day < currentDay) continue;

            const amount = Number(pendingTx.amount);
            if (!Number.isFinite(amount) || amount === 0) continue;

            const txId =
              pendingTx.transaction_id ||
              `${item.item_id}-${pendingTx.name ?? 'pending'}-${txDate ?? ''}-${amount}`;
            const streamId = `pending-${txId}`;
            const payload: RecurringStreamPayload = {
              stream_id: streamId,
              name:
                pendingTx.merchant_name ||
                pendingTx.name ||
                pendingTx.original_description ||
                (amount > 0 ? 'Payment' : 'Deposit'),
              amount: Math.abs(amount),
              day,
              iso_currency_code: pendingTx.iso_currency_code ?? null,
            };

            if (amount > 0) {
              if (seenOutflow.has(streamId)) continue;
              seenOutflow.add(streamId);
              outflowStreams.push(payload);
              itemHasUpcomingOutflow = true;
            } else {
              if (seenInflow.has(streamId)) continue;
              seenInflow.add(streamId);
              inflowStreams.push(payload);
              itemHasUpcomingInflow = true;
            }
            usedPendingFallback = true;
          }
        }

        // Fallback for variable recurring payroll/deposit amounts:
        // infer cadence from historical inflow transactions when Plaid recurring inflow streams are absent.
        if (!itemHasUpcomingInflow) {
          const lookbackStart = formatLocalDate(
            new Date(currentYear, currentMonth, currentDay - RECURRING_FALLBACK_LOOKBACK_DAYS)
          );
          const historicalTransactions = await fetchTransactionsForRange({
            client,
            accessToken: item.access_token,
            startDate: lookbackStart,
            endDate,
          });
          const fallbackInflows = detectFallbackRecurringInflows({
            transactions: historicalTransactions,
            itemId: item.item_id,
            now,
            currentYear,
            currentMonth,
          });

          for (const stream of fallbackInflows) {
            if (seenInflow.has(stream.stream_id)) continue;
            seenInflow.add(stream.stream_id);
            inflowStreams.push(stream);
            itemHasUpcomingInflow = true;
            usedHistoricalInflowFallback = true;
          }
        }
      } catch (itemErr: unknown) {
        const err = itemErr as { response?: { data?: { error_code?: string } }; message?: string };
        const errorCode = err.response?.data?.error_code;
        if (errorCode === 'ITEM_LOGIN_REQUIRED' || errorCode === 'INVALID_ACCESS_TOKEN') {
          staleItemIds.add(item.item_id);
          continue;
        }
        if (errorCode === 'PRODUCT_NOT_READY') {
          hadNotReadyItem = true;
          continue;
        }
        if (errorCode === 'PRODUCTS_NOT_SUPPORTED') continue;
        throw itemErr;
      }
    }

    if (staleItemIds.size > 0) {
      await Promise.all([...staleItemIds].map((itemId) => deleteScopedPlaidItem(plaidScope, itemId)));
      await invalidatePlaidCaches(plaidScope);
    }

    const payload = { inflowStreams, outflowStreams, notReady: hadNotReadyItem };
    const hasAnyStream = inflowStreams.length > 0 || outflowStreams.length > 0;
    const shouldSkipCache = hadNotReadyItem && !hasAnyStream;
    if (cacheService && !shouldSkipCache) {
      const effectiveTtl = usedPendingFallback
        ? Math.min(ttl, 900)
        : usedHistoricalInflowFallback
          ? Math.min(ttl, 21600)
          : ttl;
      await cacheService.set(cacheKey, payload, effectiveTtl);
    }
    return res.json({ ...payload, linked: true, cached: false });
  } catch (error: unknown) {
    const err = error as { response?: { data?: unknown }; message?: string };
    console.error('Plaid recurring-transactions error:', err.response?.data ?? err.message);
    res.status(500).json({
      error: 'Failed to get recurring transactions',
      message: err.message ?? 'Unknown error',
    });
  }
});

/** Spend-by-day payload: day of month (1–31) -> total outflows (positive amount) */
type SpendByDayPayload = Record<number, number>;

/** Normalized Plaid transaction payload used by recent/historical routes (newest first). */
type PlaidRecentTransactionPayload = {
  transaction_id: string;
  account_id: string | null;
  account_name: string;
  account_mask: string | null;
  item_id: string;
  name: string;
  merchant_name: string | null;
  amount: number;
  signed_amount: number;
  direction: 'inflow' | 'outflow';
  iso_currency_code: string | null;
  unofficial_currency_code: string | null;
  date: string;
  authorized_date: string | null;
  pending: boolean;
  category_primary: string | null;
  category_detailed: string | null;
  payment_channel: string | null;
};

type PlaidTransactionsWindowResult = {
  transactions: PlaidRecentTransactionPayload[];
  notReady: boolean;
  cached: boolean;
};

async function fetchPlaidTransactionsWindow(params: {
  client: PlaidApi;
  plaidScope: PlaidScopeContext;
  items: Array<{ item_id: string; access_token: string }>;
  cacheKey: string;
  skipCache: boolean;
  ttlSeconds: number;
  startDate: string;
  endDate: string;
  limit: number;
}): Promise<PlaidTransactionsWindowResult> {
  const {
    client,
    plaidScope,
    items,
    cacheKey,
    skipCache,
    ttlSeconds,
    startDate,
    endDate,
    limit,
  } = params;

  const cacheService = await getCacheService();
  if (cacheService && !skipCache) {
    const cached = await cacheService.get<{
      transactions: PlaidRecentTransactionPayload[];
      notReady?: boolean;
    }>(cacheKey);
    if (cached) {
      return {
        transactions: cached.transactions.slice(0, limit),
        notReady: Boolean(cached.notReady),
        cached: true,
      };
    }
  }

  const allTransactions: PlaidRecentTransactionPayload[] = [];
  const seenTransactionIds = new Set<string>();
  const staleItemIds = new Set<string>();
  let hadNotReadyItem = false;

  for (const item of items) {
    try {
      const accountMeta = new Map<string, { name: string; mask: string | null }>();
      try {
        const accountsRequest: AccountsGetRequest = { access_token: item.access_token };
        const accountsResponse = await client.accountsGet(accountsRequest);
        for (const account of accountsResponse.data.accounts ?? []) {
          accountMeta.set(account.account_id, {
            name: account.name || account.official_name || 'Connected account',
            mask: account.mask ?? null,
          });
        }
      } catch {
        // Non-fatal: account metadata is optional for rendering.
      }

      let offset = 0;
      const count = 500;
      let totalTransactions = 0;
      const seenPendingTxIds = new Set<string>();
      const replacedPendingTxIds = new Set<string>();

      do {
        const request: TransactionsGetRequest = {
          access_token: item.access_token,
          start_date: startDate,
          end_date: endDate,
          options: { count, offset },
        };
        const response = await client.transactionsGet(request);
        const transactions = response.data.transactions ?? [];
        const pendingTransactions =
          (response.data as { pending_transactions?: PendingTransactionLike[] })
            .pending_transactions ?? [];
        totalTransactions = response.data.total_transactions ?? 0;

        for (const tx of transactions) {
          const txPendingRef = (tx as { pending_transaction_id?: string | null }).pending_transaction_id;
          if (txPendingRef) {
            replacedPendingTxIds.add(txPendingRef);
          }

          const txId = tx.transaction_id || `${tx.account_id}-${tx.date ?? tx.authorized_date ?? ''}-${tx.amount}-${tx.name ?? 'tx'}`;
          const dedupeKey = `${item.item_id}:${txId}`;
          if (seenTransactionIds.has(dedupeKey)) continue;

          const signedAmount = Number(tx.amount);
          if (!Number.isFinite(signedAmount) || signedAmount === 0) continue;

          const dateStr = tx.date ?? tx.authorized_date ?? null;
          if (!isDateWithinRange(dateStr, startDate, endDate)) continue;

          const account = accountMeta.get(tx.account_id);
          const direction = signedAmount > 0 ? 'outflow' : 'inflow';
          const pfc = (tx as {
            personal_finance_category?: {
              primary?: string | null;
              detailed?: string | null;
            } | null;
          }).personal_finance_category;

          seenTransactionIds.add(dedupeKey);
          allTransactions.push({
            transaction_id: txId,
            account_id: tx.account_id ?? null,
            account_name: account?.name ?? 'Connected account',
            account_mask: account?.mask ?? null,
            item_id: item.item_id,
            name: tx.name || tx.merchant_name || 'Bank transaction',
            merchant_name: tx.merchant_name ?? null,
            amount: Math.abs(signedAmount),
            signed_amount: direction === 'outflow' ? Math.abs(signedAmount) : -Math.abs(signedAmount),
            direction,
            iso_currency_code: tx.iso_currency_code ?? null,
            unofficial_currency_code: (tx as { unofficial_currency_code?: string | null }).unofficial_currency_code ?? null,
            date: dateStr ?? endDate,
            authorized_date: tx.authorized_date ?? null,
            pending: Boolean((tx as { pending?: boolean }).pending),
            category_primary: pfc?.primary ?? null,
            category_detailed: pfc?.detailed ?? null,
            payment_channel: (tx as { payment_channel?: string | null }).payment_channel ?? null,
          });
        }

        for (const pendingTx of pendingTransactions) {
          const pendingId = pendingTx.transaction_id;
          if (pendingId) {
            if (seenPendingTxIds.has(pendingId)) continue;
            seenPendingTxIds.add(pendingId);
            if (replacedPendingTxIds.has(pendingId)) continue;
          }

          const signedAmount = Number(pendingTx.amount);
          if (!Number.isFinite(signedAmount) || signedAmount === 0) continue;

          const dateStr = pendingTx.date ?? pendingTx.authorized_date ?? null;
          if (!isDateWithinRange(dateStr, startDate, endDate)) continue;

          const generatedId =
            pendingTx.transaction_id ||
            `${pendingTx.account_id ?? 'unknown'}-${dateStr ?? ''}-${signedAmount}-${pendingTx.name ?? pendingTx.merchant_name ?? 'pending'}`;
          const dedupeKey = `${item.item_id}:pending:${generatedId}`;
          if (seenTransactionIds.has(dedupeKey)) continue;

          const account = pendingTx.account_id ? accountMeta.get(pendingTx.account_id) : null;
          const direction = signedAmount > 0 ? 'outflow' : 'inflow';
          seenTransactionIds.add(dedupeKey);
          allTransactions.push({
            transaction_id: generatedId,
            account_id: pendingTx.account_id ?? null,
            account_name: account?.name ?? 'Connected account',
            account_mask: account?.mask ?? null,
            item_id: item.item_id,
            name: pendingTx.name || pendingTx.merchant_name || pendingTx.original_description || 'Pending transaction',
            merchant_name: pendingTx.merchant_name ?? null,
            amount: Math.abs(signedAmount),
            signed_amount: direction === 'outflow' ? Math.abs(signedAmount) : -Math.abs(signedAmount),
            direction,
            iso_currency_code: pendingTx.iso_currency_code ?? null,
            unofficial_currency_code: null,
            date: dateStr ?? endDate,
            authorized_date: pendingTx.authorized_date ?? null,
            pending: true,
            category_primary: null,
            category_detailed: null,
            payment_channel: null,
          });
        }

        offset += transactions.length;
      } while (offset < totalTransactions && offset < 10000);
    } catch (itemErr: unknown) {
      const err = itemErr as { response?: { data?: { error_code?: string } }; message?: string };
      const errorCode = err.response?.data?.error_code;
      if (errorCode === 'ITEM_LOGIN_REQUIRED' || errorCode === 'INVALID_ACCESS_TOKEN') {
        staleItemIds.add(item.item_id);
        continue;
      }
      if (errorCode === 'PRODUCT_NOT_READY') {
        hadNotReadyItem = true;
        continue;
      }
      if (errorCode === 'PRODUCTS_NOT_SUPPORTED') continue;
      throw itemErr;
    }
  }

  if (staleItemIds.size > 0) {
    await Promise.all([...staleItemIds].map((itemId) => deleteScopedPlaidItem(plaidScope, itemId)));
    await invalidatePlaidCaches(plaidScope);
  }

  allTransactions.sort((a, b) => {
    const timeA = Date.parse(a.date || a.authorized_date || '');
    const timeB = Date.parse(b.date || b.authorized_date || '');
    if (Number.isFinite(timeA) && Number.isFinite(timeB) && timeA !== timeB) {
      return timeB - timeA;
    }
    if (a.pending !== b.pending) return a.pending ? 1 : -1;
    return b.amount - a.amount;
  });

  const payload = { transactions: allTransactions, notReady: hadNotReadyItem };
  const hasAnyTransactions = allTransactions.length > 0;
  const shouldSkipCache = hadNotReadyItem && !hasAnyTransactions;
  if (cacheService && !shouldSkipCache) {
    await cacheService.set(cacheKey, payload, ttlSeconds);
  }

  return {
    transactions: allTransactions.slice(0, limit),
    notReady: hadNotReadyItem,
    cached: false,
  };
}

/**
 * GET /api/plaid/transactions/recent?walletAddress=0x...&limit=500
 * Fetch recent Plaid transactions (rolling 90 days) across linked items.
 * Returns newest first. Use ?refresh=1 to bypass cache.
 */
router.get('/transactions/recent', async (req: Request, res: Response) => {
  try {
    const client = getPlaidClient();
    if (!client) {
      return res.status(503).json({
        error: 'Plaid not configured',
        message: 'PLAID_CLIENT_ID and PLAID_SECRET must be set',
      });
    }

    const walletAddress = req.query.walletAddress as string | undefined;
    if (!walletAddress) {
      return res.status(400).json({
        error: 'Missing walletAddress',
        message: 'Query parameter walletAddress is required',
      });
    }
    if (!(await ensurePlaidTokenStore(res))) return;
    const plaidScope = await resolveAuthorizedPlaidScope(req, res, walletAddress);
    if (!plaidScope) return;

    const requestedLimit = Number.parseInt(String(req.query.limit ?? ''), 10);
    const limit =
      Number.isFinite(requestedLimit) && requestedLimit > 0
        ? Math.min(requestedLimit, 1000)
        : 500;

    const items = await getScopedPlaidItems(plaidScope);
    if (items.length === 0) {
      return res.json({
        transactions: [] as PlaidRecentTransactionPayload[],
        linked: false,
        cached: false,
      });
    }

    const skipCache = parseRefreshFlag(req.query.refresh);
    const cacheKey = CacheKeys.plaidRecentTransactions(plaidScope.cacheKey);
    const ttl = parseInt(process.env.CACHE_TTL_PLAID_RECENT_TRANSACTIONS ?? '900', 10); // 15 minutes

    const now = new Date();
    const start = new Date(now);
    start.setDate(start.getDate() - 90);
    const result = await fetchPlaidTransactionsWindow({
      client,
      plaidScope,
      items,
      cacheKey,
      skipCache,
      ttlSeconds: ttl,
      startDate: formatLocalDate(start),
      endDate: formatLocalDate(now),
      limit,
    });

    return res.json({
      ...result,
      linked: true,
    });
  } catch (error: unknown) {
    const err = error as { response?: { data?: unknown }; message?: string };
    console.error('Plaid transactions/recent error:', err.response?.data ?? err.message);
    res.status(500).json({
      error: 'Failed to get recent transactions',
      message: err.message ?? 'Unknown error',
    });
  }
});

/**
 * GET /api/plaid/transactions/historical?walletAddress=0x...&limit=1500
 * Fetch historical Plaid transactions for the last 2 years across linked items.
 * Returns newest first. Use ?refresh=1 to bypass cache.
 */
router.get('/transactions/historical', async (req: Request, res: Response) => {
  try {
    const client = getPlaidClient();
    if (!client) {
      return res.status(503).json({
        error: 'Plaid not configured',
        message: 'PLAID_CLIENT_ID and PLAID_SECRET must be set',
      });
    }

    const walletAddress = req.query.walletAddress as string | undefined;
    if (!walletAddress) {
      return res.status(400).json({
        error: 'Missing walletAddress',
        message: 'Query parameter walletAddress is required',
      });
    }
    if (!(await ensurePlaidTokenStore(res))) return;
    const plaidScope = await resolveAuthorizedPlaidScope(req, res, walletAddress);
    if (!plaidScope) return;

    const requestedLimit = Number.parseInt(String(req.query.limit ?? ''), 10);
    const limit =
      Number.isFinite(requestedLimit) && requestedLimit > 0
        ? Math.min(requestedLimit, 4000)
        : 1500;

    const items = await getScopedPlaidItems(plaidScope);
    if (items.length === 0) {
      return res.json({
        transactions: [] as PlaidRecentTransactionPayload[],
        linked: false,
        cached: false,
      });
    }

    const skipCache = parseRefreshFlag(req.query.refresh);
    const cacheKey = CacheKeys.plaidHistoricalTransactions(plaidScope.cacheKey);
    const ttl = parseInt(process.env.CACHE_TTL_PLAID_HISTORICAL_TRANSACTIONS ?? '1800', 10); // 30 minutes
    const now = new Date();
    const start = new Date(now);
    start.setFullYear(start.getFullYear() - 2);
    const result = await fetchPlaidTransactionsWindow({
      client,
      plaidScope,
      items,
      cacheKey,
      skipCache,
      ttlSeconds: ttl,
      startDate: formatLocalDate(start),
      endDate: formatLocalDate(now),
      limit,
    });

    return res.json({
      ...result,
      linked: true,
    });
  } catch (error: unknown) {
    const err = error as { response?: { data?: unknown }; message?: string };
    console.error('Plaid transactions/historical error:', err.response?.data ?? err.message);
    res.status(500).json({
      error: 'Failed to get historical transactions',
      message: err.message ?? 'Unknown error',
    });
  }
});

/**
 * GET /api/plaid/transactions/spend?walletAddress=0x...
 * Fetch transaction outflows for the current month via Plaid /transactions/get, aggregated by day.
 * Used by SpendTracker. Cached server-side (1–2h) to avoid excessive Plaid API calls.
 * Use ?refresh=1 to bypass cache. Optional: call /transactions/refresh before this to trigger
 * Plaid's on-demand pull from the institution, then refetch with refresh=1.
 */
router.get('/transactions/spend', async (req: Request, res: Response) => {
  try {
    const client = getPlaidClient();
    if (!client) {
      return res.status(503).json({
        error: 'Plaid not configured',
        message: 'PLAID_CLIENT_ID and PLAID_SECRET must be set',
      });
    }

    const walletAddress = req.query.walletAddress as string | undefined;
    if (!walletAddress) {
      return res.status(400).json({
        error: 'Missing walletAddress',
        message: 'Query parameter walletAddress is required',
      });
    }
    if (!(await ensurePlaidTokenStore(res))) return;
    const plaidScope = await resolveAuthorizedPlaidScope(req, res, walletAddress);
    if (!plaidScope) return;
    const items = await getScopedPlaidItems(plaidScope);
    if (items.length === 0) {
      return res.json({
        spendingByDay: {} as SpendByDayPayload,
        totalSpent: 0,
        linked: false,
        cached: false,
      });
    }

    const now = new Date();
    const y = now.getFullYear();
    const m = now.getMonth();
    const firstDay = new Date(y, m, 1);
    const startDate = formatLocalDate(firstDay);
    const endDate = formatLocalDate(now); // month-to-date (matches SpendTracker footer "1 - today")

    const skipCache = parseRefreshFlag(req.query.refresh);
    const cacheService = await getCacheService();
    const cacheKey = CacheKeys.plaidSpend(plaidScope.cacheKey);
    const ttl = parseInt(process.env.CACHE_TTL_PLAID_SPEND ?? '3600', 10); // 1 hour – spending updates more often than recurring

    if (cacheService && !skipCache) {
      const cached = await cacheService.get<{
        spendingByDay: SpendByDayPayload;
        totalSpent: number;
        notReady?: boolean;
      }>(cacheKey);
      if (cached) {
        return res.json({ ...cached, linked: true, cached: true });
      }
    }

    const spendingByDay: SpendByDayPayload = {};
    let totalSpent = 0;
    const staleItemIds = new Set<string>();
    let hadNotReadyItem = false;

    for (const item of items) {
      try {
        let offset = 0;
        const count = 500;
        let totalTransactions = 0;
        const seenPendingTxIds = new Set<string>();
        const replacedPendingTxIds = new Set<string>();

        do {
          const request: TransactionsGetRequest = {
            access_token: item.access_token,
            start_date: startDate,
            end_date: endDate,
            options: { count, offset },
          };
          const response = await client.transactionsGet(request);
          const transactions = response.data.transactions ?? [];
          const pendingTransactions =
            (response.data as { pending_transactions?: PendingTransactionLike[] })
              .pending_transactions ?? [];
          totalTransactions = response.data.total_transactions ?? 0;

          for (const tx of transactions) {
            if (tx.pending_transaction_id) {
              replacedPendingTxIds.add(tx.pending_transaction_id);
            }

            const amount = Number(tx.amount);
            if (!(amount > 0)) continue;
            const dateStr = tx.date ?? tx.authorized_date;
            if (!isDateWithinRange(dateStr, startDate, endDate)) continue;
            const day = parseDayFromDate(dateStr);
            if (day == null) continue;
            spendingByDay[day] = (spendingByDay[day] ?? 0) + amount;
            totalSpent += amount;
          }

          for (const pendingTx of pendingTransactions) {
            const pendingId = pendingTx.transaction_id;
            if (pendingId) {
              if (seenPendingTxIds.has(pendingId)) continue;
              seenPendingTxIds.add(pendingId);
              if (replacedPendingTxIds.has(pendingId)) continue;
            }

            const amount = Number(pendingTx.amount);
            if (!(amount > 0)) continue;

            const dateStr = pendingTx.date ?? pendingTx.authorized_date;
            if (!isDateWithinRange(dateStr, startDate, endDate)) continue;
            const day = parseDayFromDate(dateStr);
            if (day == null) continue;
            spendingByDay[day] = (spendingByDay[day] ?? 0) + amount;
            totalSpent += amount;
          }

          offset += transactions.length;
        } while (offset < totalTransactions && offset < 2500);
      } catch (itemErr: unknown) {
        const err = itemErr as { response?: { data?: { error_code?: string } }; message?: string };
        const errorCode = err.response?.data?.error_code;
        if (errorCode === 'ITEM_LOGIN_REQUIRED' || errorCode === 'INVALID_ACCESS_TOKEN') {
          staleItemIds.add(item.item_id);
          continue;
        }
        if (errorCode === 'PRODUCT_NOT_READY') {
          hadNotReadyItem = true;
          continue;
        }
        if (errorCode === 'PRODUCTS_NOT_SUPPORTED') continue;
        throw itemErr;
      }
    }

    if (staleItemIds.size > 0) {
      await Promise.all([...staleItemIds].map((itemId) => deleteScopedPlaidItem(plaidScope, itemId)));
      await invalidatePlaidCaches(plaidScope);
    }

    const payload = { spendingByDay, totalSpent, notReady: hadNotReadyItem };
    const hasAnySpend = totalSpent > 0 || Object.keys(spendingByDay).length > 0;
    const shouldSkipCache = hadNotReadyItem && !hasAnySpend;
    if (cacheService && !shouldSkipCache) await cacheService.set(cacheKey, payload, ttl);
    return res.json({ ...payload, linked: true, cached: false });
  } catch (error: unknown) {
    const err = error as { response?: { data?: unknown }; message?: string };
    console.error('Plaid transactions/spend error:', err.response?.data ?? err.message);
    res.status(500).json({
      error: 'Failed to get spend data',
      message: err.message ?? 'Unknown error',
    });
  }
});

/**
 * POST /api/plaid/disconnect
 * Remove one or all linked Plaid items for a wallet and invalidate balance cache.
 * Body: { walletAddress: string, itemId?: string }
 * - If itemId is omitted, all linked institutions are disconnected.
 * - If itemId is provided, only that institution (Plaid Item) is disconnected.
 */
router.post('/disconnect', async (req: Request, res: Response) => {
  try {
    const { walletAddress, itemId } = req.body as { walletAddress?: string; itemId?: string };
    if (!walletAddress || typeof walletAddress !== 'string') {
      return res.status(400).json({
        error: 'Missing walletAddress',
        message: 'Request body must include walletAddress',
      });
    }
    if (!(await ensurePlaidTokenStore(res))) return;
    const plaidScope = await resolveAuthorizedPlaidScope(req, res, walletAddress);
    if (!plaidScope) return;
    const items = await getScopedPlaidItems(plaidScope);
    if (items.length === 0) {
      return res.json({ success: true });
    }
    if (itemId) {
      await deleteScopedPlaidItem(plaidScope, itemId);
    } else {
      await deleteAllScopedPlaidItems(plaidScope);
    }
    await invalidatePlaidCaches(plaidScope);
    res.json({ success: true });
  } catch (error: unknown) {
    console.error('Plaid disconnect error:', error);
    res.status(500).json({
      error: 'Failed to disconnect',
      message: error instanceof Error ? error.message : 'Unknown error',
    });
  }
});

/**
 * GET /api/plaid/identity — the account holder, as the bank knows them.
 *
 * For the verification screen, which shows a name and address rather than asking for them. Nulls
 * are the ordinary answer, not an error: Identity is an optional Plaid product, so an institution
 * without it links fine and the screen falls back to asking.
 *
 * Deliberately not part of the KYC submission. The member confirms what is shown and the client
 * sends it back, so a wrong record is corrected by a person rather than silently submitted.
 */
router.get('/identity', async (req: Request, res: Response) => {
  const walletAddress = String((req.query.walletAddress as string) || '').toLowerCase();
  if (!walletAddress) return res.status(400).json({ error: 'walletAddress is required' });
  if (!requireWalletMatch(req, res, walletAddress, 'walletAddress')) return;

  try {
    const holder = await getAccountHolder(walletAddress);
    res.json({ legalName: holder.legalName, address: holder.address });
  } catch (error) {
    console.error('[plaid] identity read failed:', redactError(error));
    // A failure here costs a prefill, not the flow. The screen asks instead.
    res.json({ legalName: null, address: null });
  }
});

export default router;
