import assert from 'node:assert/strict';
import { createHash, type Hash } from 'node:crypto';

// Emulate the synchronous Gecko hash API used by the item-tree data providers.
export function journalHost() {
  let hashes = 0;
  const nsICryptoHash = Symbol('nsICryptoHash');
  const Components = {
    interfaces: { nsICryptoHash },
    classes: {
      '@mozilla.org/security/hash;1': {
        createInstance(iid: symbol) {
          assert.equal(iid, nsICryptoHash);
          hashes++;
          let hash: Hash;
          return {
            initWithString(algorithm: string) { assert.equal(algorithm, 'sha256'); hash = createHash(algorithm); },
            update(bytes: Uint8Array, length: number) { hash.update(bytes.subarray(0, length)); },
            finish(ascii: boolean) { assert.equal(ascii, true); return hash.digest('base64'); }
          };
        }
      }
    }
  };
  return { Components, TextEncoder, hashCount: () => hashes };
}
