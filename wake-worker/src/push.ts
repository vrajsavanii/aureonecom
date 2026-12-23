/**
 * Zero-dependency Web Push (RFC 8291 aes128gcm + RFC 8292 VAPID ES256)
 * using standard WebCrypto (`crypto.subtle`) so Cloudflare Workers can send
 * native Android/iOS push notifications with zero Telegram/Firebase/ntfy dependency.
 */

export type VapidKeyPair = {
  publicKeyB64u: string; // uncompressed 65-byte P-256 point, base64url
  privateJwk: JsonWebKey;
};

export type PushSubscriptionData = {
  endpoint: string;
  keys: {
    p256dh: string; // base64url uncompressed 65-byte P-256 public key
    auth: string; // base64url 16-byte auth secret
  };
};

const encoder = new TextEncoder();

export function bytesToB64u(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.byteLength; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function b64uToBytes(b64u: string): Uint8Array {
  const padded = b64u.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((b64u.length + 3) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

function asArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/** Generates a fresh ES256 P-256 VAPID keypair for signing Web Push JWTs. */
export async function generateVapidKeyPair(): Promise<VapidKeyPair> {
  const kp = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const rawPub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
  const privateJwk = (await crypto.subtle.exportKey("jwk", kp.privateKey)) as JsonWebKey;
  return { publicKeyB64u: bytesToB64u(rawPub), privateJwk };
}

/** Signs an RFC 8292 VAPID Authorization header (`vapid t=<jwt>, k=<pub>`). */
export async function buildVapidAuthHeader(
  endpoint: string,
  vapid: VapidKeyPair,
  subject = "mailto:alerts@aureonecom.workers.dev",
): Promise<string> {
  const origin = new URL(endpoint).origin;
  const nowSec = Math.floor(Date.now() / 1000);
  const headerB64 = bytesToB64u(encoder.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claimsB64 = bytesToB64u(
    encoder.encode(JSON.stringify({ aud: origin, exp: nowSec + 12 * 3600, sub: subject })),
  );
  const unsigned = `${headerB64}.${claimsB64}`;

  const privKey = await crypto.subtle.importKey(
    "jwk",
    vapid.privateJwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privKey, asArrayBuffer(encoder.encode(unsigned))),
  );
  // WebCrypto ECDSA returns IEEE P1363 raw 64-byte (r||s), which JWS ES256 requires directly.
  const jwt = `${unsigned}.${bytesToB64u(sig)}`;
  return `vapid t=${jwt}, k=${vapid.publicKeyB64u}`;
}

async function hkdfExtractAndExpand(
  salt: Uint8Array,
  ikm: Uint8Array,
  info: Uint8Array,
  length: number,
): Promise<Uint8Array> {
  const saltBuf = asArrayBuffer(salt.byteLength > 0 ? salt : new Uint8Array(32));
  const prkKey = await crypto.subtle.importKey("raw", asArrayBuffer(ikm), { name: "HKDF" }, false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: saltBuf, info: asArrayBuffer(info) },
    prkKey,
    length * 8,
  );
  return new Uint8Array(bits);
}

/**
 * Encrypts a UTF-8 push payload per RFC 8291 (`aes128gcm` content encoding).
 * Returns binary body ready to POST straight to the subscription endpoint.
 */
export async function encryptWebPushPayload(
  payloadText: string,
  sub: PushSubscriptionData,
): Promise<Uint8Array> {
  const uaPublicBytes = b64uToBytes(sub.keys.p256dh);
  const authSecret = b64uToBytes(sub.keys.auth);
  if (uaPublicBytes.byteLength !== 65 || uaPublicBytes[0] !== 0x04) {
    throw new Error("Invalid subscription p256dh key");
  }
  if (authSecret.byteLength < 16) {
    throw new Error("Invalid subscription auth secret");
  }

  const uaPublicKey = await crypto.subtle.importKey(
    "raw",
    asArrayBuffer(uaPublicBytes),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );

  // Ephemeral application server ECDH keypair + 16-byte random salt
  const asKeys = (await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  )) as CryptoKeyPair;
  const asPublicBytes = new Uint8Array(await crypto.subtle.exportKey("raw", asKeys.publicKey));
  const salt = crypto.getRandomValues(new Uint8Array(16));

  const sharedSecret = new Uint8Array(
    await crypto.subtle.deriveBits({ name: "ECDH", public: uaPublicKey }, asKeys.privateKey, 256),
  );

  // RFC 8291 Section 3.4: derive IKM using auth_secret as HKDF salt
  const keyInfo = concatBytes(encoder.encode("WebPush: info\0"), uaPublicBytes, asPublicBytes);
  const ikm = await hkdfExtractAndExpand(authSecret, sharedSecret, keyInfo, 32);

  // RFC 8188 Section 2.2-2.3: derive 16-byte CEK and 12-byte nonce using message salt
  const cek = await hkdfExtractAndExpand(salt, ikm, encoder.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdfExtractAndExpand(salt, ikm, encoder.encode("Content-Encoding: nonce\0"), 12);

  const plainWithDelim = concatBytes(encoder.encode(payloadText), new Uint8Array([0x02]));
  const aesKey = await crypto.subtle.importKey("raw", asArrayBuffer(cek), { name: "AES-GCM" }, false, ["encrypt"]);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: asArrayBuffer(nonce), tagLength: 128 },
      aesKey,
      asArrayBuffer(plainWithDelim),
    ),
  );

  // RFC 8188 header: salt(16) || rs(4, BE uint32 = 4096) || idlen(1 = 65) || keyid(as_pub 65) || ciphertext
  const rsBytes = new Uint8Array(4);
  new DataView(rsBytes.buffer).setUint32(0, 4096, false);
  const idLen = new Uint8Array([asPublicBytes.byteLength]);
  return concatBytes(salt, rsBytes, idLen, asPublicBytes, ciphertext);
}

/** Sends one encrypted Web Push notification to a subscribed browser/phone. */
export async function sendWebPush(
  sub: PushSubscriptionData,
  payload: { title: string; body: string; url?: string; tag?: string },
  vapid: VapidKeyPair,
): Promise<{ ok: boolean; status: number; expired: boolean; error?: string }> {
  try {
    const body = await encryptWebPushPayload(JSON.stringify(payload), sub);
    const authorization = await buildVapidAuthHeader(sub.endpoint, vapid);
    const res = await fetch(sub.endpoint, {
      method: "POST",
      headers: {
        authorization,
        "content-encoding": "aes128gcm",
        "content-type": "application/octet-stream",
        ttl: "86400",
        urgency: "high",
      },
      body: asArrayBuffer(body),
      signal: AbortSignal.timeout(12_000),
    });
    if (res.ok || res.status === 201) {
      return { ok: true, status: res.status, expired: false };
    }
    const errText = (await res.text().catch(() => "")).slice(0, 180);
    return {
      ok: false,
      status: res.status,
      expired: res.status === 404 || res.status === 410,
      error: errText || `HTTP ${res.status}`,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      expired: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
