'use strict';
// Makes a self-signed TLS certificate with nothing but Node's crypto module.
// Guests need HTTPS before a browser will let them share a screen or camera,
// and this keeps the project free of npm installs.

const crypto = require('crypto');

// ── tiny DER writer ────────────────────────────────────────────────────────
const derLen = (n) =>
  n < 0x80 ? Buffer.from([n]) : n < 0x100 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 0xff]);
const tlv = (tag, ...parts) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
};
const seq = (...p) => tlv(0x30, ...p);
const set = (...p) => tlv(0x31, ...p);
const oid = (dotted) => {
  const a = dotted.split('.').map(Number);
  const out = [a[0] * 40 + a[1]];
  for (const v of a.slice(2)) {
    const stack = [v & 0x7f];
    for (let x = v >>> 7; x; x >>>= 7) stack.unshift((x & 0x7f) | 0x80);
    out.push(...stack);
  }
  return tlv(0x06, Buffer.from(out));
};
const int = (bytes) => {
  let b = Buffer.from(bytes);
  while (b.length > 1 && b[0] === 0 && !(b[1] & 0x80)) b = b.subarray(1);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return tlv(0x02, b);
};
const utf8 = (s) => tlv(0x0c, Buffer.from(s, 'utf8'));
const utcTime = (d) => tlv(0x17, Buffer.from(d.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z', 'ascii'));
const bitString = (b, unused = 0) => tlv(0x03, Buffer.from([unused]), b);
const octets = (b) => tlv(0x04, b);
const bool = (v) => tlv(0x01, Buffer.from([v ? 0xff : 0]));
const explicit = (n, ...p) => tlv(0xa0 | n, ...p);
const implicit = (n, b) => tlv(0x80 | n, b);

const ipBytes = (ip) => Buffer.from(ip.split('.').map(Number));

/**
 * @param {{commonName?: string, dns?: string[], ips?: string[], days?: number}} opts
 * @returns {{key: string, cert: string, notAfter: string}}
 */
function makeCert({ commonName = 'Mishmash', dns = ['localhost'], ips = ['127.0.0.1'], days = 365 } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });

  const notBefore = new Date(Date.now() - 24 * 3600e3);
  const notAfter = new Date(Date.now() + days * 24 * 3600e3);
  const name = seq(set(seq(oid('2.5.4.3'), utf8(commonName))));
  const ecdsaSha256 = seq(oid('1.2.840.10045.4.3.2'));

  const altNames = seq(
    ...dns.map((d) => implicit(2, Buffer.from(d, 'ascii'))),
    ...ips.filter((ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip)).map((ip) => implicit(7, ipBytes(ip)))
  );
  const extensions = seq(
    seq(oid('2.5.29.19'), bool(true), octets(seq(bool(true)))), // basicConstraints: CA
    seq(oid('2.5.29.15'), bool(true), octets(bitString(Buffer.from([0x84]), 2))), // digitalSignature + keyCertSign
    seq(oid('2.5.29.37'), octets(seq(oid('1.3.6.1.5.5.7.3.1')))), // extKeyUsage: serverAuth
    seq(oid('2.5.29.17'), octets(altNames)) // subjectAltName
  );

  const serial = crypto.randomBytes(16);
  serial[0] &= 0x7f;
  const tbs = seq(
    explicit(0, int([2])), // v3
    int(serial),
    ecdsaSha256,
    name,
    seq(utcTime(notBefore), utcTime(notAfter)),
    name,
    spki,
    explicit(3, extensions)
  );
  const signature = crypto.sign('sha256', tbs, privateKey);
  const der = seq(tbs, ecdsaSha256, bitString(signature));

  const pem = `-----BEGIN CERTIFICATE-----\n${der.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    cert: pem,
    notAfter: notAfter.toISOString(),
  };
}

module.exports = { makeCert };
