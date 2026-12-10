/**
 * Isolated Demonstration & Financial Precision Test Plan Schedule
 *
 * Strictly for isolated test/demo verification ONLY. Does NOT modify live
 * production seedPlans.js, database records, or active customer contracts.
 */

export const DEMO_PLAN_SCHEDULE = Object.freeze([
  {
    name: 'Starter',
    tag: 'Starter Node',
    description: 'Entry-level cloud compute cluster for essential hashrate.',
    price: 300,
    durationDays: 30,
    dailyAmountPaise: 1300,
    dailyRoiRate: 13 / 300,
    expectedDailyReturnInr: 13.0,
    hashRate: '15 MH/s',
    sortOrder: 1,
    isActive: true,
  },
  {
    name: 'Basic Plus',
    tag: 'Most Popular',
    description: 'Optimized mining power with enhanced hash density.',
    price: 500,
    durationDays: 30,
    dailyAmountPaise: 2250,
    dailyRoiRate: 0.045,
    expectedDailyReturnInr: 22.5,
    hashRate: '30 MH/s',
    sortOrder: 2,
    isActive: true,
  },
  {
    name: 'Professional',
    tag: 'Advanced Yield',
    description: 'High-throughput computational node for demanding workloads.',
    price: 1000,
    durationDays: 30,
    dailyAmountPaise: 4850,
    dailyRoiRate: 0.0485,
    expectedDailyReturnInr: 48.5,
    hashRate: '70 MH/s',
    sortOrder: 3,
    isActive: true,
  },
  {
    name: 'Advanced',
    tag: 'High Velocity',
    description: 'Enterprise-grade compute power with low block latency.',
    price: 2000,
    durationDays: 30,
    dailyAmountPaise: 10250,
    dailyRoiRate: 0.05125,
    expectedDailyReturnInr: 102.5,
    hashRate: '150 MH/s',
    sortOrder: 4,
    isActive: true,
  },
  {
    name: 'Premium',
    tag: 'Institutional VIP',
    description: 'Institutional-grade cluster capacity with high allocation.',
    price: 5000,
    durationDays: 30,
    dailyAmountPaise: 26650,
    dailyRoiRate: 0.0533,
    expectedDailyReturnInr: 266.5,
    hashRate: '400 MH/s',
    sortOrder: 5,
    isActive: true,
  },
  {
    name: 'Enterprise',
    tag: 'Pending Configuration',
    description: 'Isolated 10,000 INR tier fixture for demonstration and calculation precision tests (hardware specifications pending configuration).',
    price: 10000,
    durationDays: 30,
    dailyAmountPaise: 50000,
    dailyRoiRate: 0.05,
    expectedDailyReturnInr: 500.0,
    hashRate: 'Pending Configuration',
    sortOrder: 6,
    isActive: true,
  },
]);

/**
 * Idempotently upsert the demo plan fixtures into a Plan model / collection
 * without creating duplicate plan records.
 *
 * @param {Object} PlanModel - Mongoose or in-memory Plan model
 * @returns {Promise<{ created: number, updated: number, plans: Array }>}
 */
export const seedDemoPlansIdempotent = async (PlanModel) => {
  const existing = await PlanModel.find({});
  const existingList = Array.isArray(existing) ? existing : [];
  let created = 0;
  let updated = 0;
  const results = [];

  for (const def of DEMO_PLAN_SCHEDULE) {
    const { expectedDailyReturnInr: _ignored, ...payload } = def;
    const match = existingList.find(
      (p) =>
        Number(p.price) === payload.price ||
        String(p.name || '').toLowerCase() === payload.name.toLowerCase()
    );

    if (match) {
      Object.assign(match, payload);
      if (typeof match.save === 'function') {
        await match.save();
      }
      updated++;
      results.push(match);
    } else {
      const doc = await PlanModel.create(payload);
      existingList.push(doc);
      created++;
      results.push(doc);
    }
  }

  return { created, updated, plans: results };
};
