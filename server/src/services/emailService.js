import crypto from 'node:crypto';
import nodemailer from 'nodemailer';

class EmailDeliveryError extends Error {
  constructor(code, statusCode = null) {
    super(code);
    this.name = 'EmailDeliveryError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

const escapeHtml = (value) => String(value ?? '')
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;')
  .replaceAll("'", '&#039;');

const buildResetUrl = (token) => {
  const rawBase = String(process.env.CLIENT_URL || '').trim();
  let baseUrl;

  try {
    baseUrl = new URL(rawBase);
  } catch {
    throw new EmailDeliveryError('EMAIL_CLIENT_URL_INVALID');
  }

  if (
    !['http:', 'https:'].includes(baseUrl.protocol) ||
    baseUrl.username ||
    baseUrl.password ||
    (process.env.NODE_ENV === 'production' && baseUrl.protocol !== 'https:')
  ) {
    throw new EmailDeliveryError('EMAIL_CLIENT_URL_INVALID');
  }

  baseUrl.host = baseUrl.host.toLowerCase();
  baseUrl.pathname = '/reset-password';
  baseUrl.search = '';
  baseUrl.hash = '';
  baseUrl.searchParams.set('token', token);
  return baseUrl.toString();
};

const buildTemplate = (resetUrl, expiryMinutes) => {
  const safeUrl = escapeHtml(resetUrl);
  const html = `
<!doctype html>
<html>
  <body style="margin:0;background:#070312;font-family:Arial,sans-serif;color:#e5e7eb">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#070312;padding:32px 16px">
      <tr><td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;background:#0f0920;border:1px solid #3b1f72;border-radius:16px;padding:32px">
          <tr><td>
            <h1 style="margin:0 0 12px;color:#ffffff;font-size:24px">Minetrades</h1>
            <h2 style="margin:0 0 20px;color:#c4b5fd;font-size:20px">Password Reset Request</h2>
            <p>Hello,</p>
            <p>We received a request to reset the password for your Minetrades account.</p>
            <p>Click the button below to create a new password.</p>
            <p style="margin:28px 0;text-align:center">
              <a href="${safeUrl}" style="display:inline-block;background:#7A56D6;color:#ffffff;text-decoration:none;font-weight:bold;padding:14px 24px;border-radius:10px">Reset Password</a>
            </p>
            <p>This password reset link will expire in ${expiryMinutes} minutes and can only be used once.</p>
            <p>If you did not request a password reset, you can safely ignore this email.</p>
            <p style="font-size:13px;color:#b6b0c7">For your security, never share this link with anyone.</p>
            <p>Regards,<br><strong>Minetrades Team</strong></p>
            <p style="font-size:12px;color:#b6b0c7">If the button does not work, use this link:<br><a href="${safeUrl}" style="color:#a882ff">${safeUrl}</a></p>
          </td></tr>
        </table>
      </td></tr>
    </table>
  </body>
</html>`;

  const text = [
    'Hello,',
    '',
    'We received a request to reset the password for your Minetrades account.',
    '',
    `Reset Password: ${resetUrl}`,
    '',
    `This password reset link will expire in ${expiryMinutes} minutes and can only be used once.`,
    '',
    'If you did not request a password reset, you can safely ignore this email.',
    '',
    'For your security, never share this link with anyone.',
    '',
    'Regards,',
    'Minetrades Team',
  ].join('\n');

  return { html, text };
};

const sendWithResend = async ({ from, to, subject, html, text }) => {
  let response;
  try {
    response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ from, to: [to], subject, html, text }),
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    throw new EmailDeliveryError('EMAIL_PROVIDER_NETWORK_ERROR');
  }

  let result;
  try {
    result = await response.json();
  } catch {
    result = null;
  }
  if (!response.ok || !result?.id) {
    throw new EmailDeliveryError('EMAIL_PROVIDER_REJECTED', response.status);
  }
  return { provider: 'resend', status: 'accepted', providerId: result.id };
};

const sendWithSmtp = async ({ from, to, subject, html, text }) => {
  const { EMAIL_HOST, EMAIL_PORT, EMAIL_SECURE, EMAIL_USER, EMAIL_PASSWORD } = process.env;
  const port = Number(EMAIL_PORT);
  if (
    !EMAIL_HOST ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    !['true', 'false'].includes(String(EMAIL_SECURE).toLowerCase()) ||
    !EMAIL_USER ||
    !EMAIL_PASSWORD
  ) {
    throw new EmailDeliveryError('EMAIL_SMTP_CONFIGURATION_INVALID');
  }

  try {
    const transporter = nodemailer.createTransport({
      host: EMAIL_HOST,
      port,
      secure: String(EMAIL_SECURE).toLowerCase() === 'true',
      auth: { user: EMAIL_USER, pass: EMAIL_PASSWORD },
    });
    const info = await transporter.sendMail({ from, to, subject, html, text });
    if (!Array.isArray(info.accepted) || !info.accepted.length) {
      throw new EmailDeliveryError('EMAIL_SMTP_RECIPIENT_REJECTED');
    }
    return {
      provider: 'smtp',
      status: 'accepted',
      providerId: info.messageId || null,
    };
  } catch (error) {
    if (error instanceof EmailDeliveryError) throw error;
    throw new EmailDeliveryError(
      typeof error?.code === 'string' && /^[A-Z0-9_]{1,48}$/i.test(error.code)
        ? `EMAIL_SMTP_${error.code.toUpperCase()}`
        : 'EMAIL_SMTP_DELIVERY_FAILED',
      Number.isInteger(error?.responseCode) ? error.responseCode : null
    );
  }
};

export const validatePasswordResetEmailConfig = (env = process.env) => {
  if (String(env.NODE_ENV || '').trim().toLowerCase() !== 'production') return;

  const errors = [];
  if (String(env.EMAIL_MOCK || '').trim().toLowerCase() !== 'false') {
    errors.push('EMAIL_MOCK must be explicitly set to false in production');
  }
  const provider = String(env.EMAIL_PROVIDER || '').trim().toLowerCase();
  if (!['resend', 'smtp'].includes(provider)) {
    errors.push('EMAIL_PROVIDER must be resend or smtp in production');
  } else if (provider === 'resend' && !String(env.RESEND_API_KEY || '').trim()) {
    errors.push('RESEND_API_KEY is required when EMAIL_PROVIDER=resend');
  } else if (provider === 'smtp') {
    const port = Number(env.EMAIL_PORT);
    if (
      !String(env.EMAIL_HOST || '').trim() ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535 ||
      !['true', 'false'].includes(String(env.EMAIL_SECURE || '').trim().toLowerCase()) ||
      !String(env.EMAIL_USER || '').trim() ||
      !String(env.EMAIL_PASSWORD || '').trim()
    ) {
      errors.push('Complete SMTP configuration is required when EMAIL_PROVIDER=smtp');
    }
  }
  if (!String(env.EMAIL_FROM || '').trim()) {
    errors.push('EMAIL_FROM is required in production');
  }
  try {
    getPasswordResetExpiryMinutes(env);
  } catch {
    errors.push('PASSWORD_RESET_TOKEN_EXPIRY_MINUTES must be an integer from 1 to 60');
  }
  try {
    const clientUrl = new URL(String(env.CLIENT_URL || '').trim());
    if (clientUrl.protocol !== 'https:' || clientUrl.username || clientUrl.password) {
      errors.push('CLIENT_URL must be a trusted HTTPS URL in production');
    }
  } catch {
    errors.push('CLIENT_URL must be a trusted HTTPS URL in production');
  }

  if (errors.length) {
    const error = new Error(
      `[SECURITY ERROR] Password reset email configuration is invalid: ${errors.join('; ')}.`
    );
    error.code = 'ERR_PASSWORD_RESET_EMAIL_CONFIG';
    throw error;
  }
};

export const getPasswordResetExpiryMinutes = (env = process.env) => {
  const rawValue = String(env.PASSWORD_RESET_TOKEN_EXPIRY_MINUTES || '15').trim();
  const minutes = Number(rawValue);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 60) {
    throw new EmailDeliveryError('EMAIL_EXPIRY_CONFIGURATION_INVALID');
  }
  return minutes;
};

export const sendPasswordResetEmail = async ({ email, resetToken }) => {
  const isProduction = String(process.env.NODE_ENV || '').trim().toLowerCase() === 'production';
  const mockEnabled = String(process.env.EMAIL_MOCK || '').trim().toLowerCase() === 'true';
  if (isProduction && mockEnabled) {
    throw new EmailDeliveryError('EMAIL_MOCK_FORBIDDEN_IN_PRODUCTION');
  }
  if (mockEnabled) {
    return { delivered: false, mocked: true };
  }

  const expiryMinutes = getPasswordResetExpiryMinutes();
  const resetUrl = buildResetUrl(resetToken);
  const { html, text } = buildTemplate(resetUrl, expiryMinutes);
  const from = String(process.env.EMAIL_FROM || '').trim();
  if (!from) throw new EmailDeliveryError('EMAIL_FROM_MISSING');
  const payload = {
    from,
    to: email,
    subject: 'Reset Your Minetrades Password',
    html,
    text,
  };

  const provider = String(process.env.EMAIL_PROVIDER || '').trim().toLowerCase();

  if (provider === 'resend') {
    if (!process.env.RESEND_API_KEY) {
      throw new EmailDeliveryError('EMAIL_RESEND_CONFIGURATION_INVALID');
    }
    return sendWithResend(payload);
  }

  if (provider === 'smtp') return sendWithSmtp(payload);
  throw new EmailDeliveryError('EMAIL_PROVIDER_NOT_CONFIGURED');
};

export const createPasswordResetToken = () => crypto.randomBytes(32).toString('base64url');

export default {
  sendPasswordResetEmail,
  createPasswordResetToken,
  getPasswordResetExpiryMinutes,
  validatePasswordResetEmailConfig,
};