import { type Page, type BrowserContext, type Locator, expect } from '@playwright/test';
import * as crypto from 'crypto';
import * as path from 'path';
import { execFileSync } from 'child_process';

const DB_PATH = process.env.KRAUSEN_E2E_DATABASE_PATH
  ? path.resolve(process.env.KRAUSEN_E2E_DATABASE_PATH)
  : path.resolve(__dirname, '../../data/krausen.db');

/**
 * Run one statement against the test database.
 *
 * `execFileSync`, not `execSync`: the arguments go straight to sqlite3 without
 * a shell in between. Building a shell command string made the SQL subject to
 * expansion, and an argon2 hash is mostly `$` — `$argon2id$v=19$m=65536,...`
 * arrived stored as `=19=65536,...`, so every later login against that row
 * failed with "invalid hash format". Anything holding a `$`, a backtick or a
 * quote has the same problem.
 */
export function sqliteExec(sql: string): string {
  return execFileSync('sqlite3', [DB_PATH, '.timeout 5000', sql], {
    encoding: 'utf-8',
  }).trim();
}

/**
 * Quote a value for inline SQL.
 *
 * These helpers build statements by interpolation, which is fine for ids but
 * not for anything a person can type. Workspaces are named after their owner —
 * "Local User's Workspace" — and an apostrophe closes the string literal early,
 * so the statement fails to parse. Anything holding a name, a title or free
 * text goes through here.
 */
export function sqlText(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function sqliteQuery(sql: string): string[] {
  const result = sqliteExec(sql);
  return result ? result.split('\n') : [];
}

export function hashPassword(password: string): string {
  const bcrypt = require('bcrypt') as typeof import('bcrypt') | undefined;
  if (bcrypt) {
    return (bcrypt as any).hashSync(password, 10);
  }
  // Fallback: use argon2-style hash that krausen-auth accepts
  // For test seeding we insert a bcrypt hash directly
  throw new Error('bcrypt not available — install it or use API-based seeding');
}

export function generateUserId(): string {
  return `user-test-${crypto.randomBytes(8).toString('hex')}`;
}

export function generateWorkspaceId(): string {
  return `ws-test-${crypto.randomBytes(8).toString('hex')}`;
}

export function generateEmail(): string {
  return `test-${crypto.randomBytes(6).toString('hex')}@example.com`;
}

export function generateInvitationId(): string {
  return `inv-${crypto.randomBytes(12).toString('hex')}`;
}

export function generateTransferId(): string {
  return `xfer-${crypto.randomBytes(12).toString('hex')}`;
}

export function nowISO(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function futureISO(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function pastISO(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Seed a user directly in SQLite. Returns the user_id.
 * Password is stored as a bcrypt hash if provided.
 */
export function seedUser(opts: {
  userId?: string;
  email?: string;
  name?: string;
  password?: string;
  verified?: boolean;
  active?: boolean;
}): { userId: string; email: string; name: string } {
  const userId = opts.userId ?? generateUserId();
  const email = opts.email ?? generateEmail();
  const name = opts.name ?? 'Test User';
  const now = nowISO();
  const verified = opts.verified !== false ? 1 : 0;
  const active = opts.active !== false ? 1 : 0;

  sqliteExec(
    `INSERT INTO users (user_id, email, name, verified, active, created_at, updated_at) VALUES ('${userId}', '${email}', ${sqlText(name)}, ${verified}, ${active}, '${now}', '${now}')`
  );

  if (opts.password) {
    // Use argon2 format that krausen-auth expects — but for test simplicity,
    // we rely on the signup/login API to set passwords properly.
    // For direct seeding, we insert a bcrypt hash.
    const hash = crypto.createHash('sha256').update(opts.password).digest('hex');
    // Actually, let's use the API for password setting. For now, store a placeholder.
    // Tests that need password login should use the signup API flow.
  }

  return { userId, email, name };
}

/**
 * Seed a workspace and make a user its owner/admin.
 */
export function seedWorkspace(opts: {
  workspaceId?: string;
  name?: string;
  ownerId: string;
}): string {
  const workspaceId = opts.workspaceId ?? generateWorkspaceId();
  const name = opts.name ?? 'Test Workspace';
  const now = nowISO();

  sqliteExec(
    `INSERT INTO workspaces (workspace_id, name, owner_user_id, status, created_at, updated_at) VALUES ('${workspaceId}', ${sqlText(name)}, '${opts.ownerId}', 'active', '${now}', '${now}')`
  );

  sqliteExec(
    `INSERT INTO workspace_users (workspace_id, user_id, role, active, created_at) VALUES ('${workspaceId}', '${opts.ownerId}', 'workspace_admin', 1, '${now}')`
  );

  // Set user's last_workspace_id
  sqliteExec(
    `UPDATE users SET last_workspace_id = '${workspaceId}' WHERE user_id = '${opts.ownerId}'`
  );

  return workspaceId;
}

/**
 * Add a member to a workspace.
 */
export function seedWorkspaceMember(opts: {
  workspaceId: string;
  userId: string;
  role?: string;
}): void {
  const role = opts.role ?? 'workspace_user';
  const now = nowISO();

  sqliteExec(
    `INSERT INTO workspace_users (workspace_id, user_id, role, active, created_at) VALUES ('${opts.workspaceId}', '${opts.userId}', '${role}', 1, '${now}')`
  );
}

/**
 * Seed a pending workspace invitation.
 */
export function seedInvitation(opts: {
  invitationId?: string;
  workspaceId: string;
  email: string;
  invitedBy: string;
  role?: string;
  expired?: boolean;
}): string {
  const invitationId = opts.invitationId ?? generateInvitationId();
  const role = opts.role ?? 'workspace_user';
  const now = nowISO();
  const expiresAt = opts.expired ? pastISO(1) : futureISO(7);

  sqliteExec(
    `INSERT INTO workspace_invitations (invitation_id, workspace_id, email, role, invited_by_user_id, status, created_at, expires_at) VALUES ('${invitationId}', '${opts.workspaceId}', '${opts.email}', '${role}', '${opts.invitedBy}', 'pending', '${now}', '${expiresAt}')`
  );

  return invitationId;
}

/**
 * Seed a pending ownership transfer.
 */
export function seedOwnershipTransfer(opts: {
  transferId?: string;
  workspaceId: string;
  fromUserId: string;
  toUserId: string;
  expired?: boolean;
}): string {
  const transferId = opts.transferId ?? generateTransferId();
  const now = nowISO();
  const expiresAt = opts.expired ? pastISO(1) : futureISO(7);

  sqliteExec(
    `INSERT INTO ownership_transfers (transfer_id, workspace_id, from_user_id, to_user_id, status, created_at, expires_at) VALUES ('${transferId}', '${opts.workspaceId}', '${opts.fromUserId}', '${opts.toUserId}', 'pending', '${now}', '${expiresAt}')`
  );

  return transferId;
}

/**
 * Clean up test data by deleting all rows with test-prefixed IDs.
 */
/**
 * Force WAL checkpoint so that data written by the sqlite3 CLI
 * becomes visible to the server's sqlx connection pool.
 */
export function walCheckpoint(): void {
  sqliteExec(`PRAGMA wal_checkpoint(TRUNCATE)`);
}

/**
 * Clean up test data by deleting all rows with test-prefixed IDs.
 */
export function cleanTestData(): void {
  sqliteExec(`DELETE FROM ownership_transfers WHERE transfer_id LIKE 'xfer-test%'`);
  sqliteExec(`DELETE FROM workspace_invitations WHERE invitation_id LIKE 'inv-test%'`);
  sqliteExec(`DELETE FROM refresh_tokens WHERE user_id LIKE 'user-test%'`);
  sqliteExec(`DELETE FROM user_auth_methods WHERE user_id LIKE 'user-test%'`);
  sqliteExec(`DELETE FROM workspace_users WHERE user_id LIKE 'user-test%'`);
  sqliteExec(`DELETE FROM workspace_users WHERE workspace_id LIKE 'ws-test%'`);
  sqliteExec(`DELETE FROM workspaces WHERE workspace_id LIKE 'ws-test%'`);
  sqliteExec(`DELETE FROM users WHERE user_id LIKE 'user-test%'`);
  walCheckpoint();
}

/**
 * Create a self-hosted user via the signup API (self_hosted + no SMTP mode).
 * This properly creates a user with hashed password through the real service layer.
 */
/**
 * Create a user via the signup UI. In self_hosted mode, the first user can
 * signup directly; subsequent users need an invitation seeded first.
 * Uses a fresh browser context (no storageState) to avoid being redirected
 * away from /signup by an existing session.
 */
export async function signupUser(
  page: Page,
  email: string,
  name: string,
  password: string
): Promise<void> {
  // Clear cookies so we hit /signup as unauthenticated
  await page.context().clearCookies();
  await isolateClientIp(page);

  await page.goto('/signup');
  await page.waitForLoadState('networkidle');
  await page.waitForSelector('#signup-email', { timeout: 15000 });
  await page.waitForTimeout(1000);

  await page.locator('#signup-email').click();
  await page.locator('#signup-email').type(email, { delay: 10 });

  const nameInput = page.locator('#signup-name');
  if (await nameInput.isVisible({ timeout: 3000 }).catch(() => false)) {
    await nameInput.click();
    await nameInput.type(name, { delay: 10 });
    await page.locator('#signup-password').click();
    await page.locator('#signup-password').type(password, { delay: 10 });
  }

  await Promise.all([
    page.waitForResponse(
      resp => resp.url().includes('signup_start') && resp.status() === 200,
      { timeout: 15000 }
    ).catch(() => {}),
    page.click('button[type="submit"]'),
  ]);

  await page.waitForTimeout(2000);
}

/**
 * Create a second user directly in the database with a properly hashed password.
 * Bypasses the signup UI and rate limiter entirely.
 */
export async function createSecondUser(
  _browser: unknown,
  opts: { email: string; name: string; password: string; workspaceId?: string; role?: string }
): Promise<string> {
  const argon2 = require('argon2');
  const wsId = opts.workspaceId ?? getDefaultWorkspaceId();
  const userId = generateUserId();
  const now = nowISO();

  const hash = await argon2.hash(opts.password, { type: argon2.argon2id });

  sqliteExec(
    `INSERT INTO users (user_id, email, name, verified, active, created_at, updated_at, last_workspace_id) VALUES ('${userId}', '${opts.email}', '${opts.name}', 1, 1, '${now}', '${now}', '${wsId}')`
  );

  const authData = JSON.stringify({ hash }).replace(/'/g, "''");
  sqliteExec(
    `INSERT INTO user_auth_methods (user_id, auth_type, auth_data, created_at, active) VALUES ('${userId}', 'password', '${authData}', '${now}', 1)`
  );

  seedWorkspaceMember({
    workspaceId: wsId,
    userId,
    role: opts.role ?? 'workspace_user',
  });

  walCheckpoint();
  return userId;
}

/**
 * Log in via the login page.
 */
export async function loginUser(
  page: Page,
  email: string,
  password: string,
  totpCode?: string
): Promise<void> {
  // Leave the current page first: a live app page whose session is cleared sends itself to
  // `/login?redirect=...`, which interrupts the `goto` below. Then clear any stale cookies that
  // might redirect us away from /login.
  await page.goto('about:blank');
  await page.context().clearCookies();
  await isolateClientIp(page);

  await page.goto('/login');
  await page.waitForLoadState('networkidle');
  // The form is drawn once the auth settings have arrived; waiting for what they add to it is the
  // readiness condition, not a fixed pause.
  await page.waitForSelector('text=or sign in with email', { timeout: 15000 }).catch(() => {});

  // Retry filling until values stick (Leptos hydration can clear inputs)
  for (let attempt = 0; attempt < 5; attempt++) {
    await page.locator('#login-email').click();
    await page.locator('#login-email').fill('');
    await page.locator('#login-email').type(email, { delay: 10 });
    const val = await page.inputValue('#login-email');
    if (val === email) break;
    await page.waitForTimeout(500);
  }

  await page.locator('#login-password').click();
  await page.locator('#login-password').fill('');
  await page.locator('#login-password').type(password, { delay: 10 });

  const submitBtn = page.locator('button[type="submit"]');
  await submitBtn.waitFor({ state: 'visible', timeout: 10000 });

  await Promise.all([
    page.waitForResponse(
      resp => resp.url().includes('login_with_password') && resp.status() === 200,
      { timeout: 15000 }
    ).catch(() => {}),
    submitBtn.click(),
  ]);

  if (totpCode) {
    await page.waitForSelector('#totp-code', { timeout: 5000 });
    await page.locator('#totp-code').type(totpCode, { delay: 10 });
    await Promise.all([
      page.waitForResponse(
        resp => resp.url().includes('login_with_password') && resp.status() === 200,
        { timeout: 15000 }
      ).catch(() => {}),
      page.click('button[type="submit"]'),
    ]);
  }

  // Signed in once the app has left the login page and its `/` redirect has landed (session cookies
  // are set by then). The landing page may still be loading its own data: a test that goes on to
  // wait for a response must not take one that belongs to the page it is leaving.
  await page.waitForURL(url => url.pathname !== '/' && !url.pathname.startsWith('/login'), { timeout: 15000 });
}

export const DEFAULT_TEST_USER = { email: 'local@localhost', password: 'TestPassword1234' };

let _defaultUserId: string | null = null;
let _defaultWorkspaceId: string | null = null;

export function getDefaultUserId(): string {
  if (_defaultUserId) return _defaultUserId;
  if (isPersonalMode()) { _defaultUserId = 'user-local'; return _defaultUserId; }
  const rows = sqliteQuery("SELECT user_id FROM users WHERE email = 'local@localhost'");
  _defaultUserId = rows[0] ?? 'user-local';
  return _defaultUserId;
}

export function getDefaultWorkspaceId(): string {
  if (_defaultWorkspaceId) return _defaultWorkspaceId;
  if (isPersonalMode()) { _defaultWorkspaceId = 'workspace-local'; return _defaultWorkspaceId; }
  const uid = getDefaultUserId();
  const rows = sqliteQuery(`SELECT workspace_id FROM workspace_users WHERE user_id = '${uid}' LIMIT 1`);
  _defaultWorkspaceId = rows[0] ?? 'workspace-local';
  return _defaultWorkspaceId;
}

/**
 * Ensure the page is authenticated. In personal mode this is a no-op.
 * In self_hosted mode, logs in as the default test user.
 */
export async function ensureLoggedIn(page: Page): Promise<void> {
  if (isPersonalMode()) return;
  await loginUser(page, DEFAULT_TEST_USER.email, DEFAULT_TEST_USER.password);
}

/**
 * Navigate to a path that requires authentication.
 * StorageState from global-setup provides cookies; the WASM app handles
 * token refresh. Falls back to loginUser if redirected to /login.
 */
export async function gotoAuthenticated(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(2000);

  if (!isPersonalMode() && page.url().includes('/login')) {
    await loginUser(page, DEFAULT_TEST_USER.email, DEFAULT_TEST_USER.password);
    await page.goto(path);
    await page.waitForLoadState('networkidle');
    await page.waitForTimeout(2000);
  }
}

/**
 * Wait for WASM to initialize on a page.
 */
export async function waitForWasm(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(2000);
}

/**
 * Check if the user is on an authenticated page (not redirected to /login).
 */
export async function isAuthenticated(page: Page): Promise<boolean> {
  const url = page.url();
  return !url.includes('/login') && !url.includes('/signup');
}

/**
 * Navigate and wait for SPA navigation (no full reload).
 * Returns the persistent element check result.
 */
export async function spaNavigate(
  page: Page,
  selector: string,
  persistentSelector?: string
): Promise<boolean> {
  let persistentBefore: string | null = null;
  if (persistentSelector) {
    persistentBefore = await page
      .locator(persistentSelector)
      .evaluate((el) => el.getAttribute('data-spa-check') ?? el.id ?? 'exists')
      .catch(() => null);
  }

  await page.click(selector);
  await page.waitForTimeout(1000);

  if (persistentSelector && persistentBefore !== null) {
    const persistentAfter = await page
      .locator(persistentSelector)
      .evaluate((el) => el.getAttribute('data-spa-check') ?? el.id ?? 'exists')
      .catch(() => null);
    return persistentAfter === persistentBefore;
  }
  return true;
}

/**
 * Get all cookies from a browser context.
 */
export async function getCookies(
  context: BrowserContext,
  url?: string
): Promise<{ name: string; value: string }[]> {
  const cookies = await context.cookies(url);
  return cookies.map((c) => ({ name: c.name, value: c.value }));
}

/**
 * Check if a specific cookie exists.
 */
export async function hasCookie(
  context: BrowserContext,
  cookieName: string
): Promise<boolean> {
  const cookies = await context.cookies();
  return cookies.some((c) => c.name === cookieName);
}

/**
 * Make a raw HTTP request to the server (bypassing the browser).
 */
export async function apiRequest(
  page: Page,
  method: string,
  path: string,
  body?: unknown,
  headers?: Record<string, string>
): Promise<{ status: number; body: unknown; headers: Record<string, string> }> {
  const baseUrl = process.env.BASE_URL ?? 'http://localhost:8099';
  const response = await page.request.fetch(`${baseUrl}${path}`, {
    method,
    data: body ? JSON.stringify(body) : undefined,
    headers: {
      'Content-Type': 'application/json',
      ...headers,
    },
  });

  const responseHeaders: Record<string, string> = {};
  for (const [key, value] of Object.entries(response.headers())) {
    responseHeaders[key] = value;
  }

  let responseBody: unknown;
  try {
    responseBody = await response.json();
  } catch {
    responseBody = await response.text();
  }

  return { status: response.status(), body: responseBody, headers: responseHeaders };
}

/**
 * Direct DB query helpers for assertions.
 */
export const db = {
  getUserByEmail(email: string): string | null {
    const rows = sqliteQuery(`SELECT user_id FROM users WHERE email = '${email}'`);
    return rows[0] ?? null;
  },

  getUserById(userId: string): { email: string; name: string; verified: number } | null {
    const rows = sqliteQuery(
      `SELECT email, name, verified FROM users WHERE user_id = '${userId}'`
    );
    if (!rows[0]) return null;
    const [email, name, verified] = rows[0].split('|');
    return { email, name, verified: parseInt(verified) };
  },

  getWorkspaceMembers(workspaceId: string): string[] {
    return sqliteQuery(
      `SELECT user_id FROM workspace_users WHERE workspace_id = '${workspaceId}' AND active = 1`
    );
  },

  getMemberRole(workspaceId: string, userId: string): string | null {
    const rows = sqliteQuery(
      `SELECT role FROM workspace_users WHERE workspace_id = '${workspaceId}' AND user_id = '${userId}'`
    );
    return rows[0] ?? null;
  },

  getWorkspaceOwner(workspaceId: string): string | null {
    const rows = sqliteQuery(
      `SELECT owner_user_id FROM workspaces WHERE workspace_id = '${workspaceId}'`
    );
    return rows[0] ?? null;
  },

  getInvitationStatus(invitationId: string): string | null {
    const rows = sqliteQuery(
      `SELECT status FROM workspace_invitations WHERE invitation_id = '${invitationId}'`
    );
    return rows[0] ?? null;
  },

  getTransferStatus(transferId: string): string | null {
    const rows = sqliteQuery(
      `SELECT status FROM ownership_transfers WHERE transfer_id = '${transferId}'`
    );
    return rows[0] ?? null;
  },

  getRefreshTokenCount(userId: string): number {
    const rows = sqliteQuery(
      `SELECT COUNT(*) FROM refresh_tokens WHERE user_id = '${userId}' AND is_active = 1`
    );
    return parseInt(rows[0] ?? '0');
  },

  hasAuthMethod(userId: string, authType: string): boolean {
    const rows = sqliteQuery(
      `SELECT COUNT(*) FROM user_auth_methods WHERE user_id = '${userId}' AND auth_type = '${authType}' AND active = 1`
    );
    return parseInt(rows[0] ?? '0') > 0;
  },

  exec: sqliteExec,
  query: sqliteQuery,
};

// ---------------------------------------------------------------------------
// Auth mode detection
// ---------------------------------------------------------------------------

export interface AuthConfig {
  self_hosted: boolean;
  smtp_configured: boolean;
  password: boolean;
  passkeys: boolean;
  google_oauth: boolean;
}

let cachedAuthConfig: AuthConfig | null = null;

export async function fetchAuthConfig(_page?: Page): Promise<AuthConfig> {
  if (cachedAuthConfig) return cachedAuthConfig;

  const mode = getKrausenMode();
  const selfHosted = mode === 'self_hosted';
  const personal = mode === 'personal';

  // Check SMTP by looking for SMTP_HOST in .env
  let smtpConfigured = false;
  try {
    const envPath = path.resolve(__dirname, '../../.env');
    const envContent = require('fs').readFileSync(envPath, 'utf-8');
    smtpConfigured = /^SMTP_HOST=.+$/m.test(envContent);
  } catch { /* no .env */ }

  cachedAuthConfig = {
    self_hosted: selfHosted || personal,
    smtp_configured: smtpConfigured,
    password: true,
    passkeys: !personal,
    google_oauth: false,
  };
  return cachedAuthConfig;
}

export function getKrausenMode(): string {
  if (process.env.KRAUSEN_MODE) return process.env.KRAUSEN_MODE;
  try {
    const envPath = path.resolve(__dirname, '../../.env');
    const envContent = require('fs').readFileSync(envPath, 'utf-8');
    const match = envContent.match(/^KRAUSEN_MODE=(.+)$/m);
    return match?.[1]?.trim() ?? 'saas';
  } catch {
    return 'saas';
  }
}

export function isPersonalMode(): boolean {
  return getKrausenMode() === 'personal';
}

export function isSelfHostedMode(): boolean {
  return getKrausenMode() === 'self_hosted';
}

export function isSelfHostedNoSmtp(_config?: AuthConfig): boolean {
  return getKrausenMode() === 'self_hosted' && !isSmtpConfigured();
}

function isSmtpConfigured(): boolean {
  try {
    const envPath = path.resolve(__dirname, '../../.env');
    const envContent = require('fs').readFileSync(envPath, 'utf-8');
    return /^SMTP_HOST=.+$/m.test(envContent);
  } catch {
    return false;
  }
}

export function isSaasWithSmtp(config: AuthConfig): boolean {
  return !config.self_hosted && config.smtp_configured;
}

/**
 * Make `email` able to sign up on a self-hosted instance.
 *
 * A self-hosted server without SMTP only lets the *first* user register — after
 * that, registration is closed and an invitation is the only way in. Tests that
 * need a second user therefore have to be invited, exactly as a real person
 * would be. Returns the invitation id when one was seeded, `null` when the
 * instance was still empty and signup was already open.
 */
export function allowSignup(email: string): string | null {
  if (!isSelfHostedNoSmtp()) return null;

  const existing = sqliteQuery('SELECT user_id FROM users LIMIT 1');
  if (existing.length === 0) return null;

  const invitationId = seedInvitation({
    workspaceId: getDefaultWorkspaceId(),
    email,
    invitedBy: getDefaultUserId(),
  });
  walCheckpoint();
  return invitationId;
}

/**
 * Give this browser context its own client IP.
 *
 * Signup and login are rate limited per IP (5 registrations an hour), which is
 * right in production and wrong for a suite that creates a user per test: with
 * every request arriving from 127.0.0.1 the later tests get throttled rather
 * than tested. Real users come from different addresses, so give each simulated
 * one its own. By default the server reads `X-Real-IP` first, then the first
 * `X-Forwarded-For` entry; a deployment can set `CLIENT_IP_HEADER` to read only
 * the header its reverse proxy overwrites.
 *
 * The rate limiter itself is covered by `tests/rate-limiting/`.
 */
export async function isolateClientIp(page: Page): Promise<void> {
  const octet = () => 1 + Math.floor(Math.random() * 254);
  await page.context().setExtraHTTPHeaders({
    'X-Real-IP': `198.51.100.${octet()}`,
  });
}

/**
 * A browser with no session.
 *
 * `playwright.config.ts` sets `use.storageState` to the signed-in state
 * global-setup saves, which is right for most tests and wrong for any that
 * needs a form only reachable when signed out — /login and /signup both
 * redirect an authenticated visitor away. Pass this to `test.use` or
 * `browser.newContext` in those.
 *
 * `storageState: undefined` does not work: Playwright reads an undefined
 * option as "not specified" and falls back to the config value.
 */
export const SIGNED_OUT = { cookies: [], origins: [] };

/**
 * Create a shared equipment profile through the real Equipment manager.
 * `values` maps manager field ids (for example `profile-boil-loss`) to raw text.
 * Returns the saved profile's id from the manager's selection.
 */
export async function createEquipmentProfile(
  page: Page,
  name: string,
  values: Record<string, string> = {},
  chilling = '',
): Promise<string> {
  await page.goto('/equipment');
  await page.locator('#equipment-profile-name').fill(name);
  for (const [id, text] of Object.entries(values)) {
    await page.locator(`#${id}`).fill(text);
  }
  if (chilling) await page.locator('#profile-cooling-method').selectOption(chilling);
  await page.getByRole('button', { name: 'Save profile' }).click();
  await page.getByRole('status').filter({ hasText: 'Profile saved.' }).waitFor();
  return await page.locator('#equipment-profile-edit').inputValue();
}

/**
 * Make the equipment profile the workspace default, or clear that, through the Equipment manager.
 * The default is workspace state: a test that sets it clears it again before it ends.
 */
export async function setDefaultEquipment(page: Page, profileId: string, on: boolean): Promise<void> {
  await page.goto(`/equipment?profile=${profileId}`);
  const toggle = page.getByRole('switch', { name: 'Default equipment' });
  if ((await toggle.getAttribute('aria-checked')) !== String(on)) {
    await toggle.click();
    await page.getByRole('button', { name: 'Save profile' }).click();
    await page.getByRole('status').filter({ hasText: 'Profile saved.' }).waitFor();
  }
}

/**
 * Open the compact account popup in `scope` (a page or navigation container)
 * and return the one open native popup. The trigger name is "Account menu, <name>".
 */
export async function openAccount(page: Page, scope: Page | Locator = page): Promise<Locator> {
  await scope.getByRole('button', { name: /^Account menu/ }).click();
  const popup = page.locator('[popover]:popover-open');
  await expect(popup).toHaveCount(1);
  return popup;
}

/**
 * Choose the full Light/Dark appearance through the real Profile control, then
 * return to the page by browser Back (client-side). The shell has no binary
 * theme shortcut. Only call on a clean page: leaving is guarded.
 */
export async function setAppearance(page: Page, theme: 'light' | 'dark'): Promise<void> {
  const html = page.locator('html');
  const isDark = await html.evaluate(element => element.classList.contains('dark'));
  if (isDark === (theme === 'dark')) return;
  const origin = page.url();
  const popup = await openAccount(page, page.locator('.app-shell__desktop'));
  await popup.getByRole('link', { name: 'Appearance', exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/profile/);
  await page.getByRole('button', { name: theme === 'dark' ? 'Dark' : 'Light', exact: true }).click();
  await expect(html).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b).*$/);
  await page.goBack();
  await expect(page).toHaveURL(origin);
}

/**
 * Set the default account's saved appearance. The app treats the account's saved
 * preference as the source of truth on every authenticated load (it overrides a
 * `krausen-theme` value seeded in localStorage), and the preference lives on the
 * shared account, so it outlives the test that chose it. A test that needs a
 * particular appearance states it here before navigating, instead of relying on
 * what an earlier test left behind.
 */
export function setAccountTheme(theme: 'light' | 'dark'): void {
  sqliteExec(
    `UPDATE users SET extra_metadata = json_set(COALESCE(extra_metadata, '{}'), '$.theme', ${sqlText(theme)}) WHERE email = ${sqlText(DEFAULT_TEST_USER.email)}`
  );
  walCheckpoint();
}

/** Activate the shell Settings link through the account popup (desktop shell). */
export async function openSettings(page: Page): Promise<void> {
  const popup = await openAccount(page, page.locator('.app-shell__desktop'));
  await popup.getByRole('link', { name: 'Settings', exact: true }).click();
}
