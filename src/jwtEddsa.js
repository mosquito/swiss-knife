import { ed25519 } from '@noble/curves/ed25519.js';

// DER prefixes for Ed25519 keys (RFC 8410).
// PKCS8 v1 private key: the 32-byte seed follows the prefix.
const PKCS8_PREFIX = Uint8Array.from([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70,
  0x04, 0x22, 0x04, 0x20,
]);
// SPKI public key: the 32-byte public key follows the prefix.
const SPKI_PREFIX = Uint8Array.from([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
]);
const KEY_LENGTH = 32;

const textEncoder = new TextEncoder();

const bytesToBase64 = (bytes) => {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
};

const base64ToBytes = (b64) => {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
};

const base64UrlEncode = (bytes) =>
  bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

// Strict decoder: returns null for characters outside the base64url alphabet.
const base64UrlDecode = (str) => {
  if (!/^[A-Za-z0-9_-]*$/.test(str)) return null;
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/');
  return base64ToBytes(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
};

const toPem = (der, label) => {
  const lines = bytesToBase64(der).match(/.{1,64}/g).join('\n');
  return `-----BEGIN ${label}-----\n${lines}\n-----END ${label}-----`;
};

const startsWith = (bytes, prefix) =>
  bytes.length === prefix.length + KEY_LENGTH && prefix.every((b, i) => bytes[i] === b);

/**
 * Parse an Ed25519 key in PEM format.
 * Supports PKCS8 v1 "PRIVATE KEY" and SPKI "PUBLIC KEY".
 * Returns { secretKey, publicKey } or { publicKey }, or null if the input is not an Ed25519 key.
 */
export const parseEd25519Pem = (pem) => {
  if (!pem || typeof pem !== 'string') return null;
  const match = pem.match(/-----BEGIN (PRIVATE|PUBLIC) KEY-----([\s\S]*?)-----END \1 KEY-----/);
  if (!match) return null;
  let der;
  try {
    der = base64ToBytes(match[2].replace(/\s/g, ''));
  } catch {
    return null;
  }
  if (match[1] === 'PRIVATE' && startsWith(der, PKCS8_PREFIX)) {
    const secretKey = der.slice(PKCS8_PREFIX.length);
    return { secretKey, publicKey: ed25519.getPublicKey(secretKey) };
  }
  if (match[1] === 'PUBLIC' && startsWith(der, SPKI_PREFIX)) {
    return { publicKey: der.slice(SPKI_PREFIX.length) };
  }
  return null;
};

const concat = (prefix, key) => {
  const out = new Uint8Array(prefix.length + key.length);
  out.set(prefix);
  out.set(key, prefix.length);
  return out;
};

/** Generate a new Ed25519 private key as PKCS8 PEM. */
export const generateEd25519PrivatePem = () => {
  const { secretKey } = ed25519.keygen();
  return toPem(concat(PKCS8_PREFIX, secretKey), 'PRIVATE KEY');
};

/** Return the SPKI PEM public key for an Ed25519 PKCS8 PEM private key, or null. */
export const ed25519PublicPemFromPrivate = (privatePem) => {
  const key = parseEd25519Pem(privatePem);
  if (!key || !key.secretKey) return null;
  return toPem(concat(SPKI_PREFIX, key.publicKey), 'PUBLIC KEY');
};

/**
 * Sign a JWT with EdDSA (RFC 8037, Ed25519).
 * Returns null if the key is not an Ed25519 private key.
 */
export const signEdDSA = (header, payload, privatePem) => {
  const key = parseEd25519Pem(privatePem);
  if (!key || !key.secretKey) return null;
  const signingInput =
    base64UrlEncode(textEncoder.encode(JSON.stringify(header))) + '.' +
    base64UrlEncode(textEncoder.encode(JSON.stringify(payload)));
  const signature = ed25519.sign(textEncoder.encode(signingInput), key.secretKey);
  return signingInput + '.' + base64UrlEncode(signature);
};

/**
 * Verify an EdDSA JWT with an Ed25519 public or private key in PEM format.
 * The token header must contain "alg": "EdDSA".
 * Verification uses the strict RFC 8032 rules (zip215: false).
 */
export const verifyEdDSA = (token, pem) => {
  try {
    const key = parseEd25519Pem(pem);
    if (!key) return false;
    const parts = token.split('.');
    if (parts.length !== 3) return false;
    const headerBytes = base64UrlDecode(parts[0]);
    const signature = base64UrlDecode(parts[2]);
    if (!headerBytes || !signature || signature.length !== 64) return false;
    const header = JSON.parse(new TextDecoder().decode(headerBytes));
    if (header.alg !== 'EdDSA') return false;
    const signingInput = textEncoder.encode(parts[0] + '.' + parts[1]);
    return ed25519.verify(signature, signingInput, key.publicKey, { zip215: false });
  } catch {
    return false;
  }
};
