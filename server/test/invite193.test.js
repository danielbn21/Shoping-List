import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildApp } from '../src/app.js';
import { _setTransportForTests } from '../src/mail.js';
import { setSetting } from '../src/util.js';

const H = { 'x-sl-client': 'web', 'content-type': 'application/json' };
const DAY = 86400000;

async function boot({ smtp = true } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-'));
  const app = await buildApp({ dataDir, logger: false });
  const call = async (method, url, body, cookie) => {
    const res = await app.inject({ method, url, headers: { ...H, ...(cookie ? { cookie } : {}) }, payload: body === undefined ? undefined : JSON.stringify(body) });
    const c = res.cookies.find((x) => x.name === 'sl_session');
    let json = null; try { json = JSON.parse(res.body); } catch { /* not json */ }
    return { status: res.statusCode, body: json, cookie: c ? `sl_session=${c.value}` : null };
  };
  const admin = await call('POST', '/api/setup', { name: 'Admin', username: 'admin', password: 'correct-horse' });
  const sent = [];
  _setTransportForTests({ sendMail: async (m) => { if (sent.failNext) { sent.failNext = false; throw new Error('connect ECONNREFUSED'); } sent.push(m); } });
  if (smtp) setSetting(app.db, 'smtp', { host: 'mail.test', port: 587, secure: false, user: '', pass: '', from: 'list@example.com' });
  setSetting(app.db, 'app_url', 'https://list.example.com');
  return { app, call, cookie: admin.cookie, sent };
}
const tokenOf = (text) => text.match(/reset\?token=([\w-]+)&invite=1/)?.[1];
const otpOf = (text) => text.match(/one-time password: (\S+)/)?.[1];

test('1.9.3: creating a user with an invitation emails a link and the one-time password, and both end on the same day', async () => {
  const t = await boot();
  const r = await t.call('POST', '/api/admin/users', { name: 'Dana', username: 'dana', email: 'dana@example.com', sendInvite: true }, t.cookie);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.email, { ok: true, to: 'dana@example.com' });
  assert.equal(t.sent.length, 1);
  const m = t.sent[0];
  assert.equal(m.to, 'dana@example.com');
  assert.match(m.text, /https:\/\/list\.example\.com\/reset\?token=[\w-]+&invite=1/);
  assert.equal(otpOf(m.text), r.body.oneTimePassword);
  assert.match(m.text, /username dana/);
  assert.match(m.text, /שלום Dana/);                       // the Hebrew half
  assert.ok(Math.abs(r.body.expiresAt - (Date.now() + 7 * DAY)) < 5000);
  assert.equal(r.body.appUrlSet, true);
  await t.app.close();
});

test('1.9.3: the invitation link lets the person choose a password, signs them in, works once, and kills the one-time password', async () => {
  const t = await boot();
  const r = await t.call('POST', '/api/admin/users', { name: 'Dana', username: 'dana', email: 'dana@example.com', sendInvite: true }, t.cookie);
  const token = tokenOf(t.sent[0].text);
  const bad = await t.call('POST', '/api/auth/reset', { token, password: 'x' });
  assert.equal(bad.body.error, 'password_short');
  const ok = await t.call('POST', '/api/auth/reset', { token, password: 'my-own-password' });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.user.username, 'dana');
  assert.equal(ok.body.user.mustChangePassword, false);
  assert.ok(ok.cookie, 'signed in');
  assert.equal((await t.call('GET', '/api/me', undefined, ok.cookie)).body.user.username, 'dana');
  assert.equal((await t.call('POST', '/api/auth/reset', { token, password: 'another-password' })).body.error, 'invalid_token');
  assert.equal((await t.call('POST', '/api/auth/login', { login: 'dana', password: r.body.oneTimePassword })).status, 401);
  assert.equal((await t.call('POST', '/api/auth/login', { login: 'dana', password: 'my-own-password' })).status, 200);
  await t.app.close();
});

test('1.9.3: an ordinary password-reset link still does not sign anyone in', async () => {
  const t = await boot();
  await t.call('POST', '/api/admin/users', { name: 'Dana', username: 'dana', email: 'dana@example.com' }, t.cookie);
  await t.call('POST', '/api/auth/forgot', { login: 'dana' });
  await new Promise((r) => setTimeout(r, 50));
  const m = t.sent.at(-1);
  const token = m.text.match(/reset\?token=([\w-]+)/)[1];
  const r = await t.call('POST', '/api/auth/reset', { token, password: 'fresh-password' });
  assert.equal(r.status, 200);
  assert.equal(r.body.user, undefined);
  assert.equal(r.cookie, null);
  await t.app.close();
});

test('1.9.3: a one-time password works until it expires, then login says so (only when the password was right)', async () => {
  const t = await boot();
  const r = await t.call('POST', '/api/admin/users', { name: 'Eli', username: 'eli', email: 'eli@example.com' }, t.cookie);
  const otp = r.body.oneTimePassword;
  assert.equal((await t.call('POST', '/api/auth/login', { login: 'eli', password: otp })).status, 200);
  t.app.db.prepare("UPDATE users SET temp_password_expires_at = ? WHERE username = 'eli'").run(Date.now() - 1000);
  const late = await t.call('POST', '/api/auth/login', { login: 'eli', password: otp });
  assert.equal(late.status, 401);
  assert.equal(late.body.error, 'password_expired');
  assert.equal((await t.call('POST', '/api/auth/login', { login: 'eli', password: 'wrong-password' })).body.error, 'invalid_credentials');
  // the admin issues a new one
  const again = await t.call('POST', `/api/admin/users/${r.body.id}/reset-password`, {}, t.cookie);
  assert.equal((await t.call('POST', '/api/auth/login', { login: 'eli', password: again.body.oneTimePassword })).status, 200);
  await t.app.close();
});

test('1.9.3: choosing a new password clears the expiry; a user from before 1.9.3 (no expiry) never expires', async () => {
  const t = await boot();
  const r = await t.call('POST', '/api/admin/users', { name: 'Eli', username: 'eli' }, t.cookie);
  const login = await t.call('POST', '/api/auth/login', { login: 'eli', password: r.body.oneTimePassword });
  await t.call('POST', '/api/auth/change-password', { currentPassword: r.body.oneTimePassword, newPassword: 'brand-new-password' }, login.cookie);
  assert.equal(t.app.db.prepare("SELECT temp_password_expires_at v FROM users WHERE username = 'eli'").get().v, null);
  const o = await t.call('POST', '/api/admin/users', { name: 'Old', username: 'old' }, t.cookie);
  t.app.db.prepare("UPDATE users SET temp_password_expires_at = NULL WHERE username = 'old'").run();
  assert.equal((await t.call('POST', '/api/auth/login', { login: 'old', password: o.body.oneTimePassword })).status, 200);
  await t.app.close();
});

test('1.9.3: when the email cannot be sent the user is still created and the password is still returned, with the reason', async () => {
  const t = await boot();
  assert.equal((await t.call('POST', '/api/admin/users', { name: 'A', username: 'a1', sendInvite: true }, t.cookie)).body.email.error, 'no_email');
  t.sent.failNext = true;
  const f = await t.call('POST', '/api/admin/users', { name: 'B', username: 'b1', email: 'b@example.com', sendInvite: true }, t.cookie);
  assert.equal(f.status, 200);
  assert.equal(f.body.email.ok, false);
  assert.equal(f.body.email.error, 'smtp_failed');
  assert.match(f.body.email.detail, /ECONNREFUSED/);
  assert.ok(f.body.oneTimePassword);
  const t2 = await boot({ smtp: false });
  assert.equal((await t2.call('POST', '/api/admin/users', { name: 'C', username: 'c1', email: 'c@example.com', sendInvite: true }, t2.cookie)).body.email.error, 'smtp_not_configured');
  assert.equal((await t.call('POST', '/api/admin/users', { name: 'D', username: 'd1', email: 'd@example.com' }, t.cookie)).body.email, undefined);
  await t.app.close(); await t2.app.close();
});

test('1.9.3: sending again issues a new password and a new link and the old link stops working', async () => {
  const t = await boot();
  const r = await t.call('POST', '/api/admin/users', { name: 'Dana', username: 'dana', email: 'dana@example.com', sendInvite: true }, t.cookie);
  const oldToken = tokenOf(t.sent[0].text);
  const again = await t.call('POST', `/api/admin/users/${r.body.id}/reset-password`, { sendInvite: true }, t.cookie);
  assert.equal(again.body.email.ok, true);
  assert.equal(t.sent.length, 2);
  assert.notEqual(tokenOf(t.sent[1].text), oldToken);
  assert.equal(otpOf(t.sent[1].text), again.body.oneTimePassword);
  assert.equal((await t.call('POST', '/api/auth/reset', { token: oldToken, password: 'my-own-password' })).body.error, 'invalid_token');
  assert.equal((await t.call('POST', '/api/auth/reset', { token: tokenOf(t.sent[1].text), password: 'my-own-password' })).status, 200);
  await t.app.close();
});

test('1.9.3: the number of days is an admin setting (1 to 30) and sets both expiries; an expired link is refused', async () => {
  const t = await boot();
  assert.equal((await t.call('PUT', '/api/admin/settings', { user_setup_days: 31 }, t.cookie)).status, 400);
  assert.equal((await t.call('PUT', '/api/admin/settings', { user_setup_days: 2 }, t.cookie)).status, 200);
  const r = await t.call('POST', '/api/admin/users', { name: 'Dana', username: 'dana', email: 'dana@example.com', sendInvite: true }, t.cookie);
  assert.ok(Math.abs(r.body.expiresAt - (Date.now() + 2 * DAY)) < 5000);
  t.app.db.prepare("UPDATE password_resets SET expires_at = ? WHERE kind = 'invite'").run(Date.now() - 1);
  assert.equal((await t.call('POST', '/api/auth/reset', { token: tokenOf(t.sent[0].text), password: 'my-own-password' })).body.error, 'invalid_token');
  await t.app.close();
});

test('1.9.3: only an admin can send an invitation', async () => {
  const t = await boot();
  await t.call('POST', '/api/admin/users', { name: 'Eli', username: 'eli', password: 'eli-password-1' }, t.cookie);
  const eli = await t.call('POST', '/api/auth/login', { login: 'eli', password: 'eli-password-1' });
  await t.call('POST', '/api/auth/change-password', { currentPassword: 'eli-password-1', newPassword: 'eli-password-2' }, eli.cookie);
  const nope = await t.call('POST', '/api/admin/users', { name: 'X', username: 'x1', email: 'x@example.com', sendInvite: true }, eli.cookie);
  assert.equal(nope.status, 403);
  assert.equal(t.sent.length, 0);
  await t.app.close();
});
