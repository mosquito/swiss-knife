import { ed25519 } from '@noble/curves/ed25519.js';
import { ed448 } from '@noble/curves/ed448.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { p256, p384, p521 } from '@noble/curves/nist.js';
import KJUR, { KEYUTIL } from 'jsrsasign';

// ECDSA algorithms: noble curve, jsrsasign curve name, and scalar size in bytes.
// jsrsasign 11.1.3 drops leading zero bytes in some ES512 signatures, so it is not used for ECDSA.
// RFC 7518, Section 3.4 requires a fixed signature length of 2 * size.
const ECDSA = {
  ES256: { curve: p256, name: 'secp256r1', size: 32 },
  ES384: { curve: p384, name: 'secp384r1', size: 48 },
  ES512: { curve: p521, name: 'secp521r1', size: 66 },
  ES256K: { curve: secp256k1, name: 'secp256k1', size: 32 },
};

// JWS algorithms that use @noble/curves instead of jsrsasign.
export const NOBLE_ALGORITHMS = [...Object.keys(ECDSA), 'EdDSA', 'Ed25519', 'Ed448'];

// Edwards curves with DER prefixes for PKCS8 v1 and SPKI keys (RFC 8410).
// The raw key follows the prefix.
const EDWARDS = {
  Ed25519: {
    curve: ed25519,
    keyLength: 32,
    pkcs8: [0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20],
    spki: [0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00],
  },
  Ed448: {
    curve: ed448,
    keyLength: 57,
    pkcs8: [0x30, 0x47, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x71, 0x04, 0x3b, 0x04, 0x39],
    spki: [0x30, 0x43, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x71, 0x03, 0x3a, 0x00],
  },
};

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

const hexToBytes = (hex) => Uint8Array.from(hex.match(/../g) || [], (h) => parseInt(h, 16));
const bytesToHex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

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

const concat = (prefix, key) => {
  const out = new Uint8Array(prefix.length + key.length);
  out.set(prefix);
  out.set(key, prefix.length);
  return out;
};

const hasPrefix = (bytes, prefix, keyLength) =>
  bytes.length === prefix.length + keyLength && prefix.every((b, i) => bytes[i] === b);

/**
 * Parse an Edwards curve key (Ed25519 or Ed448) in PEM format.
 * Supports PKCS8 v1 "PRIVATE KEY" and SPKI "PUBLIC KEY".
 * Returns { name, secretKey?, publicKey }, or null if the input is not an Edwards key.
 */
export const parseEdwardsPem = (pem) => {
  if (!pem || typeof pem !== 'string') return null;
  const match = pem.match(/-----BEGIN (PRIVATE|PUBLIC) KEY-----([\s\S]*?)-----END \1 KEY-----/);
  if (!match) return null;
  let der;
  try {
    der = base64ToBytes(match[2].replace(/\s/g, ''));
  } catch {
    return null;
  }
  for (const [name, params] of Object.entries(EDWARDS)) {
    if (match[1] === 'PRIVATE' && hasPrefix(der, params.pkcs8, params.keyLength)) {
      const secretKey = der.slice(params.pkcs8.length);
      return { name, secretKey, publicKey: params.curve.getPublicKey(secretKey) };
    }
    if (match[1] === 'PUBLIC' && hasPrefix(der, params.spki, params.keyLength)) {
      return { name, publicKey: der.slice(params.spki.length) };
    }
  }
  return null;
};

/** Return the SPKI PEM public key for an Edwards PKCS8 PEM private key, or null. */
export const edwardsPublicPemFromPrivate = (privatePem) => {
  const key = parseEdwardsPem(privatePem);
  if (!key || !key.secretKey) return null;
  return toPem(concat(EDWARDS[key.name].spki, key.publicKey), 'PUBLIC KEY');
};

// Parse an EC key in PEM format (PKCS8, SEC1 or SPKI) with jsrsasign.
// Returns { secretKey?, publicKey } with raw bytes, or null if the key is not on the curve of params.
const parseEcPem = (pem, params) => {
  try {
    const key = KEYUTIL.getKey(pem);
    if (!(key instanceof KJUR.crypto.ECDSA) || key.curveName !== params.name) return null;
    const result = { publicKey: hexToBytes(key.pubKeyHex) };
    if (key.isPrivate && key.prvKeyHex) {
      // Pad the scalar to the full size, because the hex value can lose leading zeros.
      result.secretKey = hexToBytes(key.prvKeyHex.padStart(2 * params.size, '0'));
    }
    return result;
  } catch {
    return null;
  }
};

// Return the curve and the parsed key for the algorithm, or null if the key does not match.
// "EdDSA" (RFC 8037) accepts Ed25519 and Ed448 keys.
// "Ed25519" and "Ed448" (RFC 9864) accept only the key of the named curve.
const resolveKey = (alg, pem) => {
  const ec = ECDSA[alg];
  if (ec) {
    const key = parseEcPem(pem, ec);
    return key && { key, sign: (m, k) => ec.curve.sign(m, k),
      // RFC 7518 and RFC 8812 do not require low-S signatures, so accept high-S signatures too.
      verify: (s, m, k) => ec.curve.verify(s, m, k, { lowS: false }), sigLength: 2 * ec.size };
  }
  const key = parseEdwardsPem(pem);
  if (!key || (alg !== 'EdDSA' && alg !== key.name)) return null;
  const { curve } = EDWARDS[key.name];
  const verifyOpts = key.name === 'Ed25519' ? { zip215: false } : {};
  return { key, sign: (m, k) => curve.sign(m, k),
    verify: (s, m, k) => curve.verify(s, m, k, verifyOpts), sigLength: 2 * EDWARDS[key.name].keyLength };
};

/**
 * Sign a JWT with one of NOBLE_ALGORITHMS.
 * Returns null if the key is not a private key for the algorithm.
 */
export const signNoble = (alg, header, payload, privatePem) => {
  const resolved = resolveKey(alg, privatePem);
  if (!resolved || !resolved.key.secretKey) return null;
  const signingInput =
    base64UrlEncode(textEncoder.encode(JSON.stringify(header))) + '.' +
    base64UrlEncode(textEncoder.encode(JSON.stringify(payload)));
  const signature = resolved.sign(textEncoder.encode(signingInput), resolved.key.secretKey);
  return signingInput + '.' + base64UrlEncode(signature);
};

/**
 * Verify a JWT with one of NOBLE_ALGORITHMS and a public or private key in PEM format.
 * The "alg" value in the token header must be equal to alg.
 * Ed25519 verification uses the strict RFC 8032 rules (zip215: false).
 */
export const verifyNoble = (alg, token, pem) => {
  try {
    const resolved = resolveKey(alg, pem);
    if (!resolved) return false;
    const parts = token.split('.');
    if (parts.length !== 3) return false;
    const headerBytes = base64UrlDecode(parts[0]);
    const signature = base64UrlDecode(parts[2]);
    if (!headerBytes || !signature || signature.length !== resolved.sigLength) return false;
    const header = JSON.parse(new TextDecoder().decode(headerBytes));
    if (header.alg !== alg) return false;
    const signingInput = textEncoder.encode(parts[0] + '.' + parts[1]);
    return resolved.verify(signature, signingInput, resolved.key.publicKey);
  } catch {
    return false;
  }
};

/** Generate a new private key in PKCS8 PEM format for one of NOBLE_ALGORITHMS. */
export const generateNoblePrivatePem = (alg) => {
  const ec = ECDSA[alg];
  if (ec) {
    const { secretKey } = ec.curve.keygen();
    const key = new KJUR.crypto.ECDSA({ curve: ec.name });
    key.setPrivateKeyHex(bytesToHex(secretKey));
    // jsrsasign stores the public key in the uncompressed form (04 || x || y).
    key.setPublicKeyHex(bytesToHex(ec.curve.getPublicKey(secretKey, false)));
    key.isPrivate = true;
    return KEYUTIL.getPEM(key, 'PKCS8PRV').replace(/\r/g, '').trim();
  }
  const params = EDWARDS[alg === 'EdDSA' ? 'Ed25519' : alg];
  const { secretKey } = params.curve.keygen();
  return toPem(concat(params.pkcs8, secretKey), 'PRIVATE KEY');
};
