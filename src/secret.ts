import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import type { Codec } from './database.js';
import { u } from './utils.js';

/**
 * The key that encrypts values, or that along with others that only decrypt
 * them, for as long as keys are being rotated. Keys are 32 bytes in base64,
 * e.g. of `openssl rand -base64 32`.
 */
export type Secret = string | { key: string, readonly?: string[] };

type Key = { id: Buffer, bytes: Buffer };

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// KEYS                                                                       //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

const BASE64_OF_32_BYTES = /^[A-Za-z0-9+/]{43}=$/;

const ID_LENGTH = 4;

// tells keys apart, without telling anything of them
const idOf = (bytes: Buffer): Buffer => createHmac('sha256', bytes).update('@reasonable-stack/orm key id').digest().subarray(0, ID_LENGTH);

// errors tell which key it is, rather than what it is
const keyOf = (key: unknown, name: string): Key => {
  if (typeof key !== 'string' || !BASE64_OF_32_BYTES.test(key)) return u.raise(`\`${name}\` isn't a key, which is 32 bytes in base64, e.g. of \`openssl rand -base64 32\``);

  const bytes = Buffer.from(key, 'base64');

  return { id: idOf(bytes), bytes };
};

// the one that encrypts goes first
const keysOf = (secret: Secret): [Key, ...Key[]] => {
  if (typeof secret === 'string') return [keyOf(secret, 'secret')];

  const { key, readonly = [] } = secret;
  const keys: [Key, ...Key[]] = [keyOf(key, 'secret.key'), ...readonly.map((key, i) => keyOf(key, `secret.readonly[${i}]`))];

  return new Set(keys.map(({ id }) => id.toString('hex'))).size === keys.length ? keys : u.raise('`secret` has the same key twice');
};

// // // // // // // // // // // // // // // // // // // // // // // // // // //
// VALUES                                                                     //
// // // // // // // // // // // // // // // // // // // // // // // // // // //

// an encrypted value is its format, the id of its key, a nonce, the ciphertext
// and its tag, one after another. Changing any of it takes another format
const FORMAT = 1;
const ALGORITHM = 'aes-256-gcm';
const NONCE_LENGTH = 12;
const TAG_LENGTH = 16;

const HEADER_LENGTH = 1 + ID_LENGTH;
const TEXT_START = HEADER_LENGTH + NONCE_LENGTH;

const encrypt = ({ id, bytes }: Key, text: string): Buffer => {
  const header = Buffer.concat([Buffer.of(FORMAT), id]);
  const nonce = randomBytes(NONCE_LENGTH);
  const cipher = createCipheriv(ALGORITHM, bytes, nonce, { authTagLength: TAG_LENGTH }).setAAD(header);

  return Buffer.concat([header, nonce, cipher.update(text, 'utf8'), cipher.final(), cipher.getAuthTag()]);
};

const decrypt = (keys: Key[], value: Uint8Array): string => {
  const data = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (data.length < TEXT_START + TAG_LENGTH || data[0] !== FORMAT) u.raise('it isn\'t an encrypted value, or it\'s of a newer version of the ORM');

  const id = data.subarray(1, HEADER_LENGTH);
  const key = keys.find(key => key.id.equals(id)) ?? u.raise('it was encrypted with a key that isn\'t in `secret`');

  const decipher = createDecipheriv(ALGORITHM, key.bytes, data.subarray(HEADER_LENGTH, TEXT_START), { authTagLength: TAG_LENGTH })
    .setAAD(data.subarray(0, HEADER_LENGTH))
    .setAuthTag(data.subarray(-TAG_LENGTH));

  const text = decipher.update(data.subarray(TEXT_START, -TAG_LENGTH));

  try {
    return Buffer.concat([text, decipher.final()]).toString('utf8');
  } catch (cause) {
    throw new Error('it isn\'t as it was when encrypted', { cause });
  }
};

/** Encrypts and decrypts text with the keys of a secret. */
export const codecOf = (secret: Secret): Codec => {
  const keys = keysOf(secret);

  return { encode: (text: string) => encrypt(keys[0], text), decode: (value: Uint8Array) => decrypt(keys, value) };
};
