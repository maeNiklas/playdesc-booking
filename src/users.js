// Användarkonton som administratörer lägger till i appen. Lösenord sparas som scrypt-hash.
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
  if (!n) throw httpError(400, 'Namn saknas.');
  if (n.length > 80) throw httpError(400, 'Namnet är för långt (max 80 tecken).');
  return n;
}

function validatePassword(password) {
  const p = String(password || '');
  if (p.length < MIN_PASSWORD) throw httpError(400, `Lösenordet måste vara minst ${MIN_PASSWORD} tecken.`);
  if (p.length > 200) throw httpError(400, 'Lösenordet är för långt.');
  return p;
}

function validateRole(role) {
  const r = role || 'user';
  if (!ROLES.includes(r)) throw httpError(400, 'Ogiltig roll.');
  return r;
}

module.exports = { hashPassword, verifyPassword, validateName, validatePassword, validateRole, MIN_PASSWORD };
