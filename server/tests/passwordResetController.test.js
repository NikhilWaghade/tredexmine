import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import bcryptjs from 'bcryptjs';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { forgotPassword, resetPassword } from '../src/controllers/auth/authController.js';
import { User } from '../src/models/User.js';
import { RefreshToken } from '../src/models/RefreshToken.js';

const EMAIL_ENV_KEYS = [
  'NODE_ENV',
  'EMAIL_PROVIDER',
  'EMAIL_MOCK',
  'RESEND_API_KEY',
  'EMAIL_FROM',
  'CLIENT_URL',
  'PASSWORD_RESET_TOKEN_EXPIRY_MINUTES',
];

const createResponse = () => ({
  statusCode: null,
  body: null,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(body) {
    this.body = body;
    return this;
  },
});

describe('Password reset controller', () => {
  let originalEnv;
  let originals;

  beforeEach(() => {
    originalEnv = Object.fromEntries(EMAIL_ENV_KEYS.map((key) => [key, process.env[key]]));
    originals = {
      userFindOne: User.findOne,
      userFindOneAndUpdate: User.findOneAndUpdate,
      userUpdateOne: User.updateOne,
      refreshUpdateMany: RefreshToken.updateMany,
      consoleWarn: console.warn,
      consoleError: console.error,
    };
    for (const key of EMAIL_ENV_KEYS) delete process.env[key];
    process.env.NODE_ENV = 'test';
  });

  afterEach(() => {
    for (const key of EMAIL_ENV_KEYS) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
    User.findOne = originals.userFindOne;
    User.findOneAndUpdate = originals.userFindOneAndUpdate;
    User.updateOne = originals.userUpdateOne;
    RefreshToken.updateMany = originals.refreshUpdateMany;
    console.warn = originals.consoleWarn;
    console.error = originals.consoleError;
  });

  it('normalizes email and returns the same generic response when email delivery is mocked', async () => {
    process.env.EMAIL_MOCK = 'true';
    const user = { _id: new mongoose.Types.ObjectId(), email: 'member@example.com' };
    let lookup;
    let tokenUpdate;
    let tokenCleanup;
    User.findOne = (query) => {
      lookup = query;
      return { select: async () => user };
    };
    User.findOneAndUpdate = async (...args) => {
      tokenUpdate = args;
      return user;
    };
    User.updateOne = async (...args) => {
      tokenCleanup = args;
      return { modifiedCount: 1 };
    };
    console.warn = () => {};

    const response = createResponse();
    await forgotPassword(
      { body: { email: '  MEMBER@EXAMPLE.COM ' } },
      response,
      (error) => {
        throw error;
      }
    );

    assert.deepEqual(lookup, { email: 'member@example.com', isActive: true });
    assert.equal(tokenUpdate[1].$set.passwordResetTokenHash.length, 64);
    assert.equal(tokenUpdate[1].$set.passwordResetExpires.getTime() > Date.now(), true);
    assert.deepEqual(tokenCleanup[1], {
      $unset: { passwordResetTokenHash: '', passwordResetExpires: '' },
    });
    assert.equal(response.statusCode, 200);
    assert.match(response.body.message, /If an account exists/);
    assert.doesNotMatch(response.body.message, /has been sent/i);
  });

  it('clears tokens and safely logs provider failure without changing the generic response', async () => {
    process.env.EMAIL_PROVIDER = 'resend';
    process.env.EMAIL_MOCK = 'false';
    process.env.CLIENT_URL = 'http://localhost:5173';
    process.env.EMAIL_FROM = 'Minetrades <test@example.com>';
    const user = { _id: new mongoose.Types.ObjectId(), email: 'member@example.com' };
    let tokenHash;
    let cleaned = false;
    const logs = [];
    User.findOne = () => ({ select: async () => user });
    User.findOneAndUpdate = async (_query, update) => {
      tokenHash = update.$set.passwordResetTokenHash;
      return user;
    };
    User.updateOne = async () => {
      cleaned = true;
      return { modifiedCount: 1 };
    };
    console.error = (...args) => logs.push(args);

    const response = createResponse();
    await forgotPassword(
      { body: { email: user.email } },
      response,
      (error) => {
        throw error;
      }
    );

    assert.equal(cleaned, true);
    assert.equal(tokenHash.length, 64);
    assert.equal(response.statusCode, 200);
    assert.match(response.body.message, /If an account exists/);
    assert.doesNotMatch(JSON.stringify(logs), /member@example\.com|[A-Za-z0-9_-]{43}/);
    assert.equal(logs[0][1].code, 'EMAIL_RESEND_CONFIGURATION_INVALID');
  });

  it('hashes a new password atomically, consumes the token, revokes refresh sessions, and rejects reuse', async () => {
    const resetToken = 'single-use-reset-token-value-that-is-long-enough';
    const expectedTokenHash = crypto.createHash('sha256').update(resetToken).digest('hex');
    const userId = new mongoose.Types.ObjectId();
    const oldPasswordHash = await bcryptjs.hash('old-password', 10);
    const user = { _id: userId };
    let calls = 0;
    let capturedQuery;
    let capturedUpdate;
    let sessionRevocations = 0;
    User.findOneAndUpdate = async (query, update) => {
      calls += 1;
      capturedQuery = query;
      capturedUpdate = update;
      return calls === 1 ? user : null;
    };
    RefreshToken.updateMany = async (query, update) => {
      sessionRevocations += 1;
      assert.deepEqual(query, { user: userId, isRevoked: false });
      assert.equal(update.$set.isRevoked, true);
      return { modifiedCount: 1 };
    };

    const firstResponse = createResponse();
    await resetPassword(
      { body: { token: resetToken, password: 'new-password' } },
      firstResponse,
      (error) => {
        throw error;
      }
    );

    assert.equal(capturedQuery.passwordResetTokenHash, expectedTokenHash);
    assert.ok(capturedQuery.passwordResetExpires.$gt instanceof Date);
    assert.equal(capturedQuery.isActive, true);
    assert.equal(capturedUpdate.$unset.passwordResetTokenHash, '');
    assert.equal(capturedUpdate.$unset.passwordResetExpires, '');
    assert.notEqual(capturedUpdate.$set.password, 'new-password');
    assert.equal(await bcryptjs.compare('new-password', capturedUpdate.$set.password), true);
    assert.equal(await bcryptjs.compare('old-password', capturedUpdate.$set.password), false);
    assert.equal(firstResponse.statusCode, 200);
    assert.equal(sessionRevocations, 1);

    const reusedResponse = createResponse();
    await resetPassword(
      { body: { token: resetToken, password: 'new-password-again' } },
      reusedResponse,
      (error) => {
        throw error;
      }
    );
    assert.equal(reusedResponse.statusCode, 400);
    assert.equal(sessionRevocations, 1);
  });
});
