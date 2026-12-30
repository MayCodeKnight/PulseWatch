import { generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';

/**
 * A throw-away certificate authority, created in memory for every test run.
 *
 * Node can use X.509 certificates but not create them, and the alternatives are worse: private
 * keys committed to the repository (which also expire one day), or requiring `openssl` on every
 * machine. A certificate is only a small ASN.1 structure, so the few pieces needed are built here.
 */
export interface IssuedCertificate {
  readonly cert: string;
  readonly key: string;
}

interface CertificateOptions {
  commonName: string;
  /** Host names the certificate is valid for (subject alternative names). */
  dnsNames?: string[];
  validFrom?: Date;
  validTo?: Date;
}

const DAY = 24 * 60 * 60 * 1000;
export const daysFromNow = (days: number) => new Date(Date.now() + days * DAY);

export function createTestCa() {
  const ca = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const caName = distinguishedName('PulseWatch Test CA');
  const certificate = buildCertificate({
    subject: caName,
    issuer: caName,
    publicKey: ca.publicKey,
    signingKey: ca.privateKey,
    validFrom: daysFromNow(-1),
    validTo: daysFromNow(1),
    extensions: [
      extension('2.5.29.19', sequence(tlv(0x01, Buffer.from([0xff]))), true), // basicConstraints: CA
      extension('2.5.29.15', tlv(0x03, Buffer.from([0x01, 0x06])), true), //     keyUsage: sign certificates and CRLs
    ],
  });
  return {
    cert: certificate,
    issue: (options: CertificateOptions) => issue(options, caName, ca.privateKey),
  };
}

/** A certificate signed with its own key, as created by many development setups. */
export const createSelfSigned = (options: CertificateOptions) => issue(options);

function issue(options: CertificateOptions, issuer?: Buffer, signingKey?: KeyObject): IssuedCertificate {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const subject = distinguishedName(options.commonName);
  const names = (options.dnsNames ?? []).map((name) => tlv(0x82, Buffer.from(name, 'ascii')));
  const cert = buildCertificate({
    subject,
    issuer: issuer ?? subject,
    publicKey,
    signingKey: signingKey ?? privateKey,
    validFrom: options.validFrom ?? daysFromNow(-1),
    validTo: options.validTo ?? daysFromNow(1),
    extensions: names.length > 0 ? [extension('2.5.29.17', sequence(...names))] : [],
  });
  return { cert, key: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string };
}

function buildCertificate(input: {
  subject: Buffer;
  issuer: Buffer;
  publicKey: KeyObject;
  signingKey: KeyObject;
  validFrom: Date;
  validTo: Date;
  extensions: Buffer[];
}): string {
  const ecdsaWithSha256 = sequence(objectId('1.2.840.10045.4.3.2'));
  const serial = randomBytes(8);
  serial[0] = (serial[0]! & 0x7f) | 0x01; // positive and never zero
  const toBeSigned = sequence(
    tlv(0xa0, tlv(0x02, Buffer.from([2]))), // version 3
    tlv(0x02, serial),
    ecdsaWithSha256,
    input.issuer,
    sequence(utcTime(input.validFrom), utcTime(input.validTo)),
    input.subject,
    input.publicKey.export({ type: 'spki', format: 'der' }),
    ...(input.extensions.length > 0 ? [tlv(0xa3, sequence(...input.extensions))] : []),
  );
  const signature = sign('sha256', toBeSigned, input.signingKey);
  const certificate = sequence(toBeSigned, ecdsaWithSha256, tlv(0x03, Buffer.from([0]), signature));
  const base64 = certificate.toString('base64').match(/.{1,64}/g)!.join('\n');
  return `-----BEGIN CERTIFICATE-----\n${base64}\n-----END CERTIFICATE-----\n`;
}

// --- the bit of ASN.1 / DER encoding that a certificate needs -------------------------------

function tlv(tag: number, ...content: Buffer[]): Buffer {
  const body = Buffer.concat(content);
  const length =
    body.length < 0x80
      ? [body.length]
      : body.length < 0x100
        ? [0x81, body.length]
        : [0x82, body.length >> 8, body.length & 0xff];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}

const sequence = (...content: Buffer[]) => tlv(0x30, ...content);

function objectId(dotted: string): Buffer {
  const [first = 0, second = 0, ...rest] = dotted.split('.').map(Number);
  const bytes = [first * 40 + second];
  for (const part of rest) {
    const encoded = [part & 0x7f];
    for (let value = part >> 7; value > 0; value >>= 7) encoded.unshift((value & 0x7f) | 0x80);
    bytes.push(...encoded);
  }
  return tlv(0x06, Buffer.from(bytes));
}

const distinguishedName = (commonName: string) =>
  sequence(tlv(0x31, sequence(objectId('2.5.4.3'), tlv(0x0c, Buffer.from(commonName)))));

const extension = (id: string, value: Buffer, critical = false) =>
  sequence(objectId(id), ...(critical ? [tlv(0x01, Buffer.from([0xff]))] : []), tlv(0x04, value));

/** YYMMDDHHMMSSZ */
const utcTime = (date: Date) => tlv(0x17, Buffer.from(date.toISOString().replace(/[-:T]|\.\d+/g, '').slice(2)));
