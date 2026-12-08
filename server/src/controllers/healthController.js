import { getIntegrityIndexStatus } from '../config/db.js';

/**
 * Health check controller
 * @route GET /api/v1/health
 */
export const getHealthStatus = (req, res) => {
  const indexStatus = getIntegrityIndexStatus();
  res.status(200).json({
    success: true,
    message: 'Server Running',
    integrityIndexesVerified: indexStatus.verified,
  });
};
