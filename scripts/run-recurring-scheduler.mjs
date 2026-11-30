import postgres from "postgres";
import { recordDueFixedPayments, recurringSchedulerAccess } from "../src/server/recurring/scheduler.mjs";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error("Recurring scheduler requires DATABASE_URL");
}

const database = postgres(databaseUrl, { max: 2, connect_timeout: 10 });
const once = process.argv.includes("--once");
const access = recurringSchedulerAccess(process.env);
let stopping = false;
let timer;
let running = false;
let databaseClosing = false;

function closeDatabase() {
  if (databaseClosing) return;
  databaseClosing = true;
  void database.end({ timeout: 15 });
}

function onEvent(event) {
  if (event.type === "invalid-rule") {
    console.warn(JSON.stringify({ event: "recurring-rule-skipped", ...event }));
  }
}

async function runOnce() {
  running = true;
  try {
    if (!access.enabled) {
      console.info(JSON.stringify({ event: "recurring-scheduler-disabled", reason: access.reason }));
      return;
    }
    const result = await recordDueFixedPayments(database, new Date(), onEvent, access.onlyUserId);
    console.info(JSON.stringify({ event: "recurring-scheduler-tick", ...result }));
  } catch (error) {
    // The worker retries at the next tick; stopping the app or deleting the
    // database is never an acceptable response to a temporary DB outage.
    console.error(JSON.stringify({ event: "recurring-scheduler-error", error: error instanceof Error ? error.message : "unknown error" }));
    if (once) process.exitCode = 1;
  } finally {
    running = false;
  }
}

/** Run immediately after startup, then once per hour (including across JST midnight). */
async function loop() {
  await runOnce();
  if (once || stopping) {
    closeDatabase();
    return;
  }
  timer = setTimeout(() => void loop(), 60 * 60 * 1000);
}

function shutdown(signal) {
  console.info(JSON.stringify({ event: "recurring-scheduler-stop", signal }));
  stopping = true;
  clearTimeout(timer);
  // Keep the current transaction alive until it finishes; then close the DB.
  // Docker sends SIGKILL if stop_grace_period is exceeded.
  if (!running) closeDatabase();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

await loop();
