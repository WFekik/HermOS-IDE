/**
 * Vitest global setup/teardown.
 * Ensures Prisma's connection pool is closed after all tests complete,
 * preventing the Node.js process from hanging indefinitely.
 */
export async function setup() {
  // nothing to set up globally
}

export async function teardown() {
  try {
    // Dynamically import to avoid errors if prisma was never initialized
    const { db } = await import("@/lib/db");
    await db.$disconnect();
  } catch {
    // ignore — db may not have been initialized in this run
  }
  // Force-exit as a final safety net in case other handles remain open
  process.exit(0);
}
