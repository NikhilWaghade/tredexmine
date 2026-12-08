
import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';

import apiRoutes from './routes/index.js';
import { notFoundMiddleware, errorMiddleware } from './middleware/index.js';
import { resolveDeploymentEnv } from './config/validateEnv.js';

const app = express();

// Trust reverse proxy (Render, AWS ALB, Cloudflare, NGINX).
// Ensures req.ip accurately reflects the client IP.
if (process.env.NODE_ENV === 'production') {
  app.set('trust proxy', 1);
}

/**
 * Normalize frontend origins.
 * Removes trailing slashes and normalizes hostname casing.
 */
const normalizeOrigin = (value) => {
  if (!value || typeof value !== 'string') return null;

  try {
    return new URL(value.trim()).origin.toLowerCase();
  } catch {
    return null;
  }
};

/**
 * CORS Allow-list
 *
 * Production:
 * - https://minetrades.in
 * - https://www.minetrades.in
 *
 * Legacy frontend:
 * - https://minetrades-client.vercel.app
 *
 * Development:
 * - localhost origins
 *
 * Additional origins:
 * - CLIENT_URL
 * - STAGING_CLIENT_URL
 */
const getAllowedOrigins = () => {
  const { isStaging } = resolveDeploymentEnv(process.env);
  const origins = new Set(
    isStaging
      ? []
      : [
          // Production frontend domains
          'https://minetrades.in',
          'https://www.minetrades.in',

          // Legacy Vercel frontend
          'https://minetrades-client.vercel.app',

          // Local development
          'http://localhost:5173',
          'http://127.0.0.1:5173',
          'http://localhost:3000',
          'http://127.0.0.1:3000',

          'https://just-floralwhite-mosquito-59.hostingersite.com',
        ]
  );

  const configuredOrigins = [
    process.env.CLIENT_URL,
    process.env.STAGING_CLIENT_URL,
  ];

  for (const configuredOrigin of configuredOrigins) {
    const normalizedOrigin = normalizeOrigin(configuredOrigin);

    if (normalizedOrigin) {
      origins.add(normalizedOrigin);
    } else if (configuredOrigin) {
      console.warn(
        `[CORS] Ignoring invalid configured origin: ${configuredOrigin}`
      );
    }
  }

  return origins;
};

/**
 * CORS middleware
 *
 * Must execute before API routes and rate limiting
 * so browser OPTIONS preflight requests are handled first.
 */

app.use(
  cors({
    origin: (origin, callback) => {
      // Allow requests without Origin (server-to-server / CLI).
      if (!origin) {
        return callback(null, true);
      }

      const normalizedOrigin = normalizeOrigin(origin);

      if (
        normalizedOrigin &&
        getAllowedOrigins().has(normalizedOrigin)
      ) {
        return callback(null, true);
      }

      const corsError = new Error(
        `CORS policy: origin '${origin}' is not allowed`
      );

      corsError.statusCode = 403;

      return callback(corsError);
    },

    credentials: true,

    methods: [
      'GET',
      'HEAD',
      'POST',
      'PUT',
      'PATCH',
      'DELETE',
      'OPTIONS',
    ],

    // Allow frontend JavaScript to read these response headers.
    exposedHeaders: [
      'x-rtb-fingerprint-id',
      'request-id',
    ],

    optionsSuccessStatus: 204,
  })
);


// Security HTTP headers
app.use(helmet());

// HTTP request logging
if (process.env.NODE_ENV !== 'test') {
  app.use(
    morgan(
      process.env.NODE_ENV === 'production' ? 'combined' : 'dev'
    )
  );
}

// Request Rate Limiting
const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,

  // Skip rate limiting outside production.
  skip: () => process.env.NODE_ENV !== 'production',

  message: {
    success: false,
    message:
      'Too many requests from this IP. Please try again after 15 minutes.',
  },
});

app.use('/api', globalLimiter);

// Body Parsers & Cookie Parser
app.use(
  express.json({
    limit: '10mb',
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  })
);

app.use(
  express.urlencoded({
    extended: true,
    limit: '10mb',
  })
);

app.use(cookieParser());

// Root health endpoint
app.get('/', (req, res) => {
  res.status(200).json({
    success: true,
    message: 'TreadExMine API is running',
  });
});

// Mount API v1 Routes
app.use('/api/v1', apiRoutes);

// Fallback 404 Route Handler
app.use(notFoundMiddleware);

// Global Error Handler
app.use(errorMiddleware);

export default app;
