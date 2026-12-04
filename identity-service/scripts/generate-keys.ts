import * as crypto from 'crypto';

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const escapedPrivate = privateKey.trim().replace(/\r?\n/g, '\\n');
const escapedPublic = publicKey.trim().replace(/\r?\n/g, '\\n');

console.log(`JWT_PRIVATE_KEY=${escapedPrivate}`);
console.log(`JWT_PUBLIC_KEY=${escapedPublic}`);
