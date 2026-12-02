import { createHash, randomBytes, randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env.js';
import { AppError } from '../../middleware/error.js';
import { childLogger } from '../../config/logger.js';
import { listMembershipsForUser } from '../../services/membership.service.js';
import { callRpc, insertRow, selectOne, updateRows } from '../../db/database.js';

const log = childLogger('auth');
const googleStates = new Set();

export const publicUser = (user) => ({
  id: user.id,
  email: user.email,
  fullName: user.full_name,
  avatarUrl: user.avatar_url,
  jobTitle: user.job_title,
  createdAt: user.created_at,
});

export function mapMembership(row) {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    logoUrl: row.logo_url,
    timezone: row.timezone,
    role: row.role,
    aiEnabled: row.ai_enabled === 1 || row.ai_enabled === true,
    joinedAt: row.joined_at,
  };
}

function ttlToSeconds(ttl) {
  const match = String(ttl).match(/^(\d+)(s|m|h|d)$/);
  if (!match) return 7 * 24 * 3600;
  const value = Number(match[1]);
  return value * { s: 1, m: 60, h: 3600, d: 86_400 }[match[2]];
}

function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

async function issueTokens(user) {
  const authUserId = user.auth_user_id ?? randomUUID();
  if (!user.auth_user_id) {
    await updateRows('users', { auth_user_id: authUserId }, { id: user.id });
    user.auth_user_id = authUserId;
  }

  const accessToken = jwt.sign({ sub: authUserId, email: user.email }, env.JWT_SECRET, {
    expiresIn: env.JWT_ACCESS_TTL,
  });
  const refreshToken = randomBytes(32).toString('hex');
  await insertRow('refresh_tokens', {
    user_id: user.id,
    token_hash: hashToken(refreshToken),
    expires_at: new Date(Date.now() + ttlToSeconds(env.JWT_REFRESH_TTL) * 1000).toISOString(),
  });
  return { accessToken, refreshToken };
}

async function sessionForUser(user) {
  const tokens = await issueTokens(user);
  const memberships = await listMembershipsForUser(user.id);
  return {
    user: publicUser(user),
    workspaces: memberships.map(mapMembership),
    tokens,
  };
}

export async function verifyAccessToken(token) {
  let payload;
  try {
    payload = jwt.verify(token, env.JWT_SECRET);
  } catch {
    throw AppError.unauthorized('Invalid or expired access token');
  }
  if (!payload?.sub) throw AppError.unauthorized('Invalid access token');
  const profile = await selectOne('users', '*', { auth_user_id: payload.sub });
  if (!profile) throw AppError.unauthorized('Account profile is not ready');
  if (profile.status === 'disabled') throw AppError.forbidden('Account is disabled');
  return {
    authUser: { id: payload.sub, email: profile.email },
    profile,
  };
}

export async function register({ email, password, fullName, workspaceName }) {
  const normalizedEmail = String(email).trim().toLowerCase();
  const existing = await selectOne('users', 'id', { email: normalizedEmail });
  if (existing) throw AppError.conflict('An account with that email already exists');

  const passwordHash = await bcrypt.hash(password, env.BCRYPT_ROUNDS);
  const authUserId = randomUUID();
  let user;
  try {
    user = await insertRow('users', {
      auth_user_id: authUserId,
      email: normalizedEmail,
      password_hash: passwordHash,
      full_name: fullName,
      email_verified_at: new Date().toISOString(),
    });
  } catch (error) {
    if (error?.code === '23505') throw AppError.conflict('An account with that email already exists');
    throw error;
  }

  await callRpc('bootstrap_workspace', {
    p_full_name: fullName,
    p_workspace_name: workspaceName || `${fullName}'s workspace`,
    p_auth_user_id: authUserId,
    p_email: normalizedEmail,
  });
  const profile = await selectOne('users', '*', { id: user.id });
  log.info({ userId: profile.id }, 'New account registered');
  return sessionForUser(profile);
}

export async function login({ email, password }) {
  const normalizedEmail = String(email).trim().toLowerCase();
  const user = await selectOne('users', '*', { email: normalizedEmail });
  if (!user?.password_hash || !(await bcrypt.compare(password, user.password_hash))) {
    throw AppError.unauthorized('Incorrect email or password');
  }
  if (user.status === 'disabled') throw AppError.forbidden('Account is disabled');
  await updateRows('users', { last_login_at: new Date().toISOString() }, { id: user.id });
  return sessionForUser(user);
}

export async function refresh(refreshToken) {
  if (!refreshToken) throw AppError.unauthorized('Session has expired. Please sign in again.');
  const row = await selectOne(
    'refresh_tokens',
    'id,user_id,expires_at,revoked_at',
    { token_hash: hashToken(refreshToken) },
  );
  if (!row || row.revoked_at || new Date(row.expires_at) <= new Date()) {
    throw AppError.unauthorized('Session has expired. Please sign in again.');
  }
  await updateRows('refresh_tokens', { revoked_at: new Date().toISOString() }, { id: row.id });
  const user = await selectOne('users', '*', { id: row.user_id });
  if (!user || user.status === 'disabled') throw AppError.unauthorized('Account is not available');
  const tokens = await issueTokens(user);
  const memberships = await listMembershipsForUser(user.id);
  return {
    user: publicUser(user),
    workspaces: memberships.map(mapMembership),
    ...tokens,
  };
}

/** Kept for clients that already hold one of our own access tokens. */
export async function completeOAuth(accessToken) {
  const { profile } = await verifyAccessToken(accessToken);
  const memberships = await listMembershipsForUser(profile.id);
  return {
    user: publicUser(profile),
    workspaces: memberships.map(mapMembership),
    tokens: { accessToken, refreshToken: null },
  };
}

export async function getProfile(userId) {
  const user = await selectOne('users', '*', { id: userId });
  if (!user) throw AppError.notFound('User not found');
  return { user: publicUser(user), workspaces: (await listMembershipsForUser(userId)).map(mapMembership) };
}

export async function updateProfile(userId, { fullName, avatarUrl, jobTitle, phone }) {
  const changes = {};
  if (fullName !== undefined) changes.full_name = fullName;
  if (avatarUrl !== undefined) changes.avatar_url = avatarUrl;
  if (jobTitle !== undefined) changes.job_title = jobTitle;
  if (phone !== undefined) changes.phone = phone;
  if (Object.keys(changes).length) await updateRows('users', changes, { id: userId });
  return getProfile(userId);
}

export async function changePassword(userId, { currentPassword, newPassword }) {
  const user = await selectOne('users', 'id,email,password_hash', { id: userId });
  if (!user) throw AppError.notFound('User not found');
  if (!user.password_hash || !(await bcrypt.compare(currentPassword, user.password_hash))) {
    throw AppError.unauthorized('Current password is incorrect');
  }
  await updateRows('users', { password_hash: await bcrypt.hash(newPassword, env.BCRYPT_ROUNDS) }, { id: userId });
  await updateRows('refresh_tokens', { revoked_at: new Date().toISOString() }, {
    user_id: userId,
    revoked_at: null,
  });
  return { changed: true };
}

export async function logout(userId) {
  if (userId) {
    await updateRows('refresh_tokens', { revoked_at: new Date().toISOString() }, {
      user_id: userId,
      revoked_at: null,
    });
  }
  return { success: true };
}

function assertGoogleConfig() {
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.GOOGLE_REDIRECT_URI) {
    throw AppError.serviceUnavailable(
      'Google sign-in is not configured. Set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and GOOGLE_REDIRECT_URI.',
    );
  }
}

export function getGoogleAuthUrl() {
  assertGoogleConfig();
  const state = jwt.sign({ nonce: randomBytes(16).toString('hex') }, env.JWT_SECRET, { expiresIn: '10m' });
  googleStates.add(state);
  setTimeout(() => googleStates.delete(state), 10 * 60 * 1000).unref?.();
  const params = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: env.GOOGLE_REDIRECT_URI,
    response_type: 'code',
    scope: 'openid email profile',
    state,
    prompt: 'select_account',
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

async function fetchGoogleProfile(code) {
  const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      code,
      grant_type: 'authorization_code',
      redirect_uri: env.GOOGLE_REDIRECT_URI,
    }),
  });
  if (!tokenResponse.ok) throw AppError.unauthorized('Google authorization code was rejected');
  const tokenPayload = await tokenResponse.json();
  const profileResponse = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
    headers: { authorization: `Bearer ${tokenPayload.access_token}` },
  });
  if (!profileResponse.ok) throw AppError.unauthorized('Could not read the Google profile');
  return profileResponse.json();
}

async function findOrCreateGoogleUser(profile) {
  if (!profile?.email || profile.email_verified === false) {
    throw AppError.unauthorized('A verified Google email is required');
  }
  const email = profile.email.toLowerCase();
  let user = await selectOne('users', '*', { google_sub: profile.sub });
  if (!user) user = await selectOne('users', '*', { email });
  if (user) {
    if (!user.google_sub) await updateRows('users', { google_sub: profile.sub }, { id: user.id });
    return user;
  }

  const authUserId = randomUUID();
  const fullName = profile.name?.trim() || email.split('@')[0] || 'SocialHub user';
  const created = await insertRow('users', {
    auth_user_id: authUserId,
    google_sub: profile.sub,
    email,
    full_name: fullName,
    avatar_url: profile.picture ?? null,
    email_verified_at: new Date().toISOString(),
  });
  await callRpc('bootstrap_workspace', {
    p_full_name: fullName,
    p_workspace_name: `${fullName}'s workspace`,
    p_auth_user_id: authUserId,
    p_email: email,
  });
  return selectOne('users', '*', { id: created.id });
}

export async function completeGoogleLogin(code, state) {
  assertGoogleConfig();
  if (!googleStates.has(state)) throw AppError.unauthorized('Invalid Google sign-in state');
  googleStates.delete(state);
  try {
    jwt.verify(state, env.JWT_SECRET);
  } catch {
    throw AppError.unauthorized('Expired Google sign-in state');
  }
  const profile = await fetchGoogleProfile(code);
  const user = await findOrCreateGoogleUser(profile);
  return sessionForUser(user);
}
