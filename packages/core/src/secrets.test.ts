import test from 'node:test';
import assert from 'node:assert/strict';
import { containsSecretMaterial } from './secrets.ts';

test('one tripwire catches obvious credentials and private key blocks', () => {
  for (const body of [
    'API_KEY=abc123',
    'password = hunter2',
    '-----BEGIN RSA PRIVATE KEY-----',
    'ACCESS_TOKEN=abc123',
  ]) {
    assert.equal(containsSecretMaterial(body), true, body);
  }
  assert.equal(containsSecretMaterial('Ask the user for the key location.'), false);
});
