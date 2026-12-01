// User accounts that admins add in the app. Passwords are stored as scrypt hashes.
const crypto = require('node:crypto');
const { httpError } = require('./outreach');

const MIN_PASSWORD = 8;
const ROLES = ['admin', 'user'];

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, 64);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

function verifyPassword(password, stored) {
  const [scheme, saltB64, hashB64] = String(stored || '').split('$');
  if (scheme !== 'scrypt' || !saltB64 || !hashB64) return false;
  const expected = Buffer.from(hashB64, 'base64');
  const actual = crypto.scryptSync(String(password ?? ''), Buffer.from(saltB64, 'base64'), expected.length);
  return crypto.timingSafeEqual(actual, expected);
}

function validateName(name) {
  const n = String(name || '').trim().replace(/\s+/g, ' ');
  if (!n) throw httpError(400, 'Name is required.');
  if (n.length > 80) throw httpError(400, 'Name is too long (max 80 characters).');
  return n;
}

function validatePassword(password) {
  const p = String(password || '');
  if (p.length < MIN_PASSWORD) throw httpError(400, `Password must be at least ${MIN_PASSWORD} characters.`);
  if (p.length > 200) throw httpError(400, 'Password is too long.');
  return p;
}

function validateRole(role) {
  const r = role || 'user';
  if (!ROLES.includes(r)) throw httpError(400, 'Invalid role.');
  return r;
}

module.exports = { hashPassword, verifyPassword, validateName, validatePassword, validateRole, MIN_PASSWORD };
