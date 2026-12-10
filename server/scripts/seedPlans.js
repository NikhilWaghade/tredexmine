import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { Plan } from '../src/models/Plan.js';

/**
 * Development & Test Catalog Plan Seeder (6-Plan Schedule)
 *
 * Uses authoritative integer paise daily payouts (`dailyAmountPaise`) alongside
 * exact `dailyRoiRate = dailyAmountPaise / (price * 100)`.
 *
 * Safety Gate: Refuses execution when NODE_ENV === 'production' unless
 * `--confirm-catalog-update=YES` is explicitly passed, preventing accidental
 * overwrite of live production catalog configurations.
 */
export const REQUIRED_PLANS = [
  {
    name: 'Starter Plan',
    aliases: ['Starter'],
    tag: 'Starter Node',
    description: 'Entry-level cloud compute cluster for essential hashrate and transparent daily yields.',
    price: 300,
    durationDays: 30,
    dailyAmountPaise: 1300,
    dailyRoiRate: 1300 / 30000,
    hashRate: '15 MH/s',
    features: [
      'Dedicated Tier-4 Compute Slot',
      'Daily Automated Settlement',
      'Basic Performance Telemetry',
      '24/7 Cluster Monitoring',
    ],
    isActive: true,
    sortOrder: 1,
  },
  {
    name: 'Basic Plus',
    aliases: [],
    tag: 'Most Popular',
    description: 'Optimized mining power with enhanced hash density for steady compute allocation.',
    price: 500,
    durationDays: 30,
    dailyAmountPaise: 2250,
    dailyRoiRate: 2250 / 50000,
    hashRate: '30 MH/s',
    features: [
      'High-Density Compute Cluster',
      'Daily Automated Settlement',
      'Standard Network Routing Priority',
      'Dedicated Telegram Support',
    ],
    isActive: true,
    sortOrder: 2,
  },
  {
    name: 'Professional',
    aliases: [],
    tag: 'Advanced Tier',
    description: 'High-throughput computational node engineered for intensive workloads.',
    price: 1000,
    durationDays: 30,
    dailyAmountPaise: 4850,
    dailyRoiRate: 4850 / 100000,
    hashRate: '70 MH/s',
    features: [
      'Isolated Compute Core Allocation',
      'Priority Hashrate Redistribution',
      'Daily Automated Settlement',
      'Priority 24/7 Technical Support',
    ],
    isActive: true,
    sortOrder: 3,
  },
  {
    name: 'Advanced',
    aliases: [],
    tag: 'High Velocity',
    description: 'Enterprise-grade compute power with low block submission latency.',
    price: 2000,
    durationDays: 30,
    dailyAmountPaise: 10250,
    dailyRoiRate: 10250 / 200000,
    hashRate: '150 MH/s',
    features: [
      'Multi-ASIC Hardware Partitioning',
      'Sub-millisecond Pool Latency',
      'Daily Automated Settlement',
      'Dedicated Account Engineer',
    ],
    isActive: true,
    sortOrder: 4,
  },
  {
    name: 'Premium',
    aliases: [],
    tag: 'Institutional VIP',
    description: 'Institutional-grade mining farm capacity with dedicated allocation.',
    price: 5000,
    durationDays: 30,
    dailyAmountPaise: 26650,
    dailyRoiRate: 26650 / 500000,
    hashRate: '400 MH/s',
    features: [
      'Full ASIC Rack Compute Allocation',
      'High Algorithmic Efficiency',
      'Daily Automated Settlement',
      'Direct VIP Line Support',
    ],
    isActive: true,
    sortOrder: 5,
  },
  {
    name: 'New 10000 Plan',
    aliases: ['Enterprise'],
    tag: 'Pending Hardware Config',
    description: 'INR 10,000 development/test catalog tier. Infrastructure and hashrate specifications are pending final operational configuration.',
    price: 10000,
    durationDays: 30,
    dailyAmountPaise: 50000,
    dailyRoiRate: 50000 / 1000000,
    hashRate: 'Pending Configuration',
    features: [
      'Hardware & Hashrate Specification: Pending Configuration',
      'Daily Automated Settlement (Dev/Test Schedule)',
      'Cluster Uptime & SLA: Pending Verification',
      'Dedicated Engineering Review Required',
    ],
    isActive: true,
    sortOrder: 6,
  },
];

export const seedSandboxPlans = async (PlanModel = Plan, logger = console) => {
  const existingPlans = await PlanModel.find({});
  logger?.log?.(`[Seed] Found ${existingPlans.length} existing plan(s) in DB:`);
  for (const p of existingPlans) {
    logger?.log?.(`  - ${p.name} (₹${p.price}) [Active: ${p.isActive}] ID: ${p._id}`);
  }

  for (const p of existingPlans) {
    if (p.name === 'Starter Test Plan') {
      p.isActive = false;
      await p.save();
      logger?.log?.(`[Seed] Deactivated legacy test plan: "${p.name}"`);
    }
  }

  let createdCount = 0;
  const savedPlans = [];
  for (const planDef of REQUIRED_PLANS) {
    const { aliases = [], ...planPayload } = planDef;
    const candidateNames = [planPayload.name, ...aliases].map((n) => n.toLowerCase());
    const existing = existingPlans.find(
      (p) =>
        candidateNames.includes(String(p.name || '').toLowerCase()) ||
        Number(p.price) === planPayload.price
    );

    if (existing) {
      logger?.log?.(
        `[Seed] Plan "${existing.name}" already exists (ID: ${existing._id}). Updating dev/test schedule: price=₹${planPayload.price}, duration=${planPayload.durationDays}d, dailyAmountPaise=${planPayload.dailyAmountPaise}.`
      );
      existing.name = planPayload.name;
      existing.price = planPayload.price;
      existing.durationDays = planPayload.durationDays;
      existing.dailyAmountPaise = planPayload.dailyAmountPaise;
      existing.dailyRoiRate = planPayload.dailyRoiRate;
      existing.isActive = true;
      existing.sortOrder = planPayload.sortOrder;
      existing.tag = planPayload.tag;
      existing.hashRate = planPayload.hashRate;
      existing.features = planPayload.features;
      existing.description = planPayload.description;
      await existing.save();
      savedPlans.push(existing);
    } else {
      const created = await PlanModel.create(planPayload);
      logger?.log?.(`[Seed] Created plan: "${created.name}" (₹${created.price}) ID: ${created._id}`);
      createdCount++;
      savedPlans.push(created);
    }
  }

  return { createdCount, plans: savedPlans };
};

async function seed() {
  dotenv.config();
  if (
    process.env.NODE_ENV === 'production' &&
    !process.argv.includes('--confirm-catalog-update=YES')
  ) {
    console.error(
      '[Seed] Refused to seed development plan schedule in production without --confirm-catalog-update=YES.'
    );
    process.exit(1);
  }

  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error('MONGODB_URI is not defined in environment');
    process.exit(1);
  }

  await mongoose.connect(uri);
  console.log('[Seed] Connected to MongoDB');

  const { createdCount } = await seedSandboxPlans(Plan, console);

  console.log(`[Seed] Completed. Created ${createdCount} new plan(s).`);

  const allActivePlans = await Plan.find({ isActive: true }).sort({ sortOrder: 1 });
  console.log('[Seed] All active plans in DB:');
  for (const p of allActivePlans) {
    console.log(`  ${p.sortOrder}. ${p.name}: ₹${p.price} (${p.durationDays} days, ${p.hashRate})`);
  }

  await mongoose.disconnect();
}

const isDirectRun =
  process.argv[1] &&
  (fileURLToPath(import.meta.url) === path.resolve(process.argv[1]) ||
    process.argv[1].endsWith('seedPlans.js'));

if (isDirectRun) {
  seed().catch((err) => {
    console.error('[Seed] Error seeding plans:', err);
    process.exit(1);
  });
}
