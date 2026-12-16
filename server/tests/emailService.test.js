import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  createPasswordResetToken,
  sendPasswordResetEmail,
  validatePasswordResetEmailConfig,
  getPasswordResetExpiryMinutes,
} from '../src/services/emailService.js';
import { User } from '../src/models/User.js';

const EMAIL_ENV_KEYS = [
  'NODE_ENV',
  'EMAIL_PROVIDER',
  'EMAIL_MOCK',
  'RESEND_API_KEY',
  'EMAIL_FROM',
  'CLIENT_URL',
  'PASSWORD_RESET_TOKEN_EXPIRY_MINUTES',
  'EMAIL_HOST',
  'EMAIL_PORT',
  'EMAIL_SECURE',
  'EMAIL_USER',
  'EMAIL_PASSWORD',
];

describe('Password reset email service', () => {
  let originalEnv;
  let originalFetch;

  beforeEach(() => {
    originalEnv = Object.fromEntries(
      EMAIL_ENV_KEYS.map((key) => [key, process.env[key]])
    );
    originalFetch = globalThis.fetch;
    for (const key of EMAIL_ENV_KEYS) delete process.env[key];
    process.env.NODE_ENV = 'test';
  });

  afterEach(() => {
    for (const key of EMAIL_ENV_KEYS) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
    globalThis.fetch = originalFetch;
  });

  it('creates high-entropy URL-safe reset tokens', () => {
    const first = createPasswordResetToken();
    const second = createPasswordResetToken();
    assert.match(first, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(first, second);
  });

  it('reports mock mode explicitly without sending', async () => {
    process.env.EMAIL_MOCK = 'true';
    const result = await sendPasswordResetEmail({
      email: 'sandbox@example.com',
      resetToken: createPasswordResetToken(),
    });
    assert.deepEqual(result, { delivered: false, mocked: true });
  });

  it('rejects mock mode in production', async () => {
    process.env.NODE_ENV = 'production';
    process.env.EMAIL_MOCK = 'true';
    await assert.rejects(
      sendPasswordResetEmail({
        email: 'sandbox@example.com',
        resetToken: createPasswordResetToken(),
      }),
      (error) => error.code === 'EMAIL_MOCK_FORBIDDEN_IN_PRODUCTION'
    );
  });

  it('sends through Resend and returns provider acceptance metadata', async () => {
    process.env.EMAIL_PROVIDER = 'resend';
    process.env.EMAIL_MOCK = 'false';
    process.env.RESEND_API_KEY = 'test-api-key';
    process.env.EMAIL_FROM = 'Minetrades <no-reply@send.minetrades.in>';
    process.env.CLIENT_URL = 'http://localhost:5173';
    process.env.PASSWORD_RESET_TOKEN_EXPIRY_MINUTES = '15';

    let requestBody;
    globalThis.fetch = async (url, options) => {
      assert.equal(url, 'https://api.resend.com/emails');
      requestBody = JSON.parse(options.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: 'resend-message-id' }),
      };
    };

    const token = createPasswordResetToken();
    const result = await sendPasswordResetEmail({
      email: 'sandbox@example.com',
      resetToken: token,
    });

    assert.deepEqual(result, {
      provider: 'resend',
      status: 'accepted',
      providerId: 'resend-message-id',
    });
    assert.equal(requestBody.to[0], 'sandbox@example.com');
    assert.match(requestBody.subject, /Minetrades Password/);
    assert.match(requestBody.html, /Password Reset Request/);
    assert.match(requestBody.html, /Reset Password/);
    assert.match(requestBody.html, /15 minutes/);
    assert.match(requestBody.html, new RegExp(encodeURIComponent(token)));
    assert.match(requestBody.text, /http:\/\/localhost:5173\/reset-password/);
  });

  it('surfaces provider rejection without retaining its response body', async () => {
    process.env.EMAIL_PROVIDER = 'resend';
    process.env.EMAIL_MOCK = 'false';
    process.env.RESEND_API_KEY = 'test-api-key';
    process.env.EMAIL_FROM = 'Minetrades <no-reply@send.minetrades.in>';
    process.env.CLIENT_URL = 'https://minetrades.in';
    globalThis.fetch = async () => ({
      ok: false,
      status: 403,
      json: async () => ({ message: 'sensitive provider response' }),
    });

    await assert.rejects(
      sendPasswordResetEmail({
        email: 'sandbox@example.com',
        resetToken: createPasswordResetToken(),
      }),
      (error) =>
        error.code === 'EMAIL_PROVIDER_REJECTED' &&
        error.statusCode === 403 &&
        !error.message.includes('sensitive provider response')
    );
  });

  it('rejects malformed or non-HTTPS production configuration', () => {
    assert.throws(
      () =>
        validatePasswordResetEmailConfig({
          NODE_ENV: 'production',
          EMAIL_PROVIDER: 'resend',
          EMAIL_MOCK: 'false',
          RESEND_API_KEY: 'test-api-key',
          EMAIL_FROM: 'Minetrades <no-reply@send.minetrades.in>',
          CLIENT_URL: 'http://minetrades.in',
          PASSWORD_RESET_TOKEN_EXPIRY_MINUTES: '15',
        }),
      (error) => {
        assert.equal(error.code, 'ERR_PASSWORD_RESET_EMAIL_CONFIG');
        assert.doesNotMatch(error.message, /test-api-key/);
        return true;
      }
    );
  });

  it('accepts a fully configured production Resend sender', () => {
    assert.doesNotThrow(() =>
      validatePasswordResetEmailConfig({
        NODE_ENV: 'production',
        EMAIL_PROVIDER: 'resend',
        EMAIL_MOCK: 'false',
        RESEND_API_KEY: 'test-api-key',
        EMAIL_FROM: 'Minetrades <no-reply@send.minetrades.in>',
        CLIENT_URL: 'https://minetrades.in',
        PASSWORD_RESET_TOKEN_EXPIRY_MINUTES: '15',
      })
    );
  });

  it('does not define a TTL index that could delete User documents', () => {
    const ttlIndexes = User.schema.indexes().filter(
      ([keys, options]) =>
        Object.hasOwn(keys, 'passwordResetExpires') &&
        Object.hasOwn(options, 'expireAfterSeconds')
    );
    assert.deepEqual(ttlIndexes, []);
  });

  it('uses a 15-minute default and rejects invalid expiry values', () => {
    assert.equal(getPasswordResetExpiryMinutes({}), 15);
    assert.throws(
      () => getPasswordResetExpiryMinutes({ PASSWORD_RESET_TOKEN_EXPIRY_MINUTES: 'not-a-number' }),
      { code: 'EMAIL_EXPIRY_CONFIGURATION_INVALID' }
    );
  });
});
