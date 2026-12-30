import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { classifyError } from '../src/errors.js';

const withCode = (code: string) => Object.assign(new Error(`connect ${code} 10.1.2.3:5432`), { code });

describe('classifying network errors', () => {
  it('maps error codes to stable types, including those that cannot be provoked locally', () => {
    const expected = {
      ECONNREFUSED: 'CONNECTION_REFUSED',
      ECONNRESET: 'CONNECTION_RESET',
      EPIPE: 'CONNECTION_RESET',
      ETIMEDOUT: 'TIMEOUT',
      ENETUNREACH: 'NETWORK_UNREACHABLE',
      EHOSTUNREACH: 'NETWORK_UNREACHABLE',
      EADDRNOTAVAIL: 'NETWORK_UNREACHABLE',
      ERR_SSL_WRONG_VERSION_NUMBER: 'TLS_ERROR',
      EPROTO: 'TLS_ERROR',
      HPE_INVALID_CONSTANT: 'INVALID_RESPONSE',
      EMFILE: 'INTERNAL_ERROR', // too many open files is our problem, not the target's
    };
    for (const [code, type] of Object.entries(expected)) {
      const failure = classifyError(withCode(code));
      assert.equal(failure.type, type, code);
      assert.doesNotMatch(failure.message, /10\.1\.2\.3|5432|connect E/, code);
    }
  });

  it('picks the most useful reason when several addresses failed differently', () => {
    const failure = classifyError(new AggregateError([withCode('ENETUNREACH'), withCode('ECONNREFUSED')]));
    assert.equal(failure.type, 'CONNECTION_REFUSED');
  });

  it('treats anything unrecognised as an internal error', () => {
    for (const thrown of [new Error('no code'), withCode('constructor'), withCode('toString'), 'a string', null, undefined]) {
      assert.equal(classifyError(thrown).type, 'INTERNAL_ERROR', String(thrown));
    }
  });
});
