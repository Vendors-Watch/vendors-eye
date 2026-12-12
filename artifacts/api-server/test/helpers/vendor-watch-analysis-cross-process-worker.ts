import { db, pool } from "@workspace/db";
import { eq } from "drizzle-orm";
import {
  aiProviderSettingsTable,
  changesTable,
  exposureProfilesTable,
  vendorsTable,
} from "@workspace/db";
import { analyzeChange } from "../../src/lib/vendor-watch-analysis";

const action = process.argv[2];
const token = process.argv[3];
const changeId = Number(process.argv[3]);

function result(value: unknown) {
  console.log(`WORKER_RESULT:${JSON.stringify(value)}`);
}

async function setup() {
  if (!token) throw new Error("A fixture token is required");

  const workspaceId = `cross-process-analysis-${token}`;
  const slug = `cross-process-analysis-${token}`;
  const fallbackProvider =
    action === "setup-failed-fallback" ||
    action === "setup-successful-fallback" ||
    action === "setup-connection-drop-fallback" ||
    action === "setup-hanging-fallback"
      ? "replicate"
    : action === "setup-hanging-replicate-fallback" ||
        action === "setup-stalled-replicate-status-fallback"
      ? "openai"
      : null;
  const primaryProvider =
    action === "setup-hanging-replicate-fallback" ||
    action === "setup-stalled-replicate-status-fallback"
      ? "replicate"
      : "openai";
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // The development database may be one migration behind the checked-in
    // schema. Keep this integration fixture runnable without changing the
    // application's migration state or requiring an external AI provider.
    await client.query(
      `ALTER TABLE changes
         ADD COLUMN IF NOT EXISTS analysis_started_at TIMESTAMPTZ,
         ADD COLUMN IF NOT EXISTS analysis_recovery_reason TEXT,
         ADD COLUMN IF NOT EXISTS evidence_basis JSONB,
         ADD COLUMN IF NOT EXISTS analysis_attempts JSONB NOT NULL DEFAULT '[]'::jsonb`,
    );
    const vendor = await client.query<{ id: number }>(
      `INSERT INTO vendors
        (name, slug, category, description, accent, workspace_id)
       VALUES ($1, $2, 'AI', 'Cross-process analysis fixture', '#000000', $3)
       RETURNING id`,
      ["Cross-process analysis fixture", slug, workspaceId],
    );
    const change = await client.query<{ id: number }>(
      `INSERT INTO changes
        (vendor_id, title, status, source_type, before_text, after_text,
         evidence_url, analysis_status, analysis_provider, analysis_model)
       VALUES ($1, 'Cross-process analysis fixture', 'needs_review',
               'documentation', 'The old behavior.', 'The new behavior.',
               'https://example.test/cross-process-analysis', 'pending',
               'openai', 'gpt-5-mini')
       RETURNING id`,
      [vendor.rows[0].id],
    );
    await client.query(
      `INSERT INTO ai_provider_settings
        (workspace_id, analysis_primary_provider, analysis_fallback_provider)
       VALUES ($1, $2, $3)
       ON CONFLICT (workspace_id) DO UPDATE
       SET analysis_primary_provider = $2,
           analysis_fallback_provider = $3`,
      [workspaceId, primaryProvider, fallbackProvider],
    );
    await client.query(
      `INSERT INTO exposure_profiles
        (user_id, company_name, environment, data_types, traffic_tier,
         fallback_provider, onboarding_complete)
       VALUES ($1, 'Cross-process analysis fixture', 'production',
               ARRAY['customer data'], 'medium', NULL, true)`,
      [token],
    );
    await client.query("COMMIT");
    result({
      workspaceId,
      vendorId: vendor.rows[0].id,
      changeId: change.rows[0].id,
    });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function readChange() {
  if (!Number.isInteger(changeId)) throw new Error("A numeric change id is required");
  const rows = await db
    .select({
      summary: changesTable.summary,
      score: changesTable.score,
      recommendation: changesTable.recommendation,
      analysisStatus: changesTable.analysisStatus,
      analysisError: changesTable.analysisError,
      analysisProvider: changesTable.analysisProvider,
      analysisModel: changesTable.analysisModel,
      analysisStartedAt: changesTable.analysisStartedAt,
      analysisRecoveryReason: changesTable.analysisRecoveryReason,
    })
    .from(changesTable)
    .where(eq(changesTable.id, changeId));
  result(rows[0] ?? null);
}

async function ageChange() {
  if (!Number.isInteger(changeId)) throw new Error("A numeric change id is required");
  await pool.query(
    `UPDATE changes
     SET analysis_started_at = NOW() - INTERVAL '10 minutes'
     WHERE id = $1`,
    [changeId],
  );
  result({ aged: true });
}

async function cleanup() {
  if (!token) throw new Error("A fixture token is required");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `DELETE FROM notification_deliveries
       WHERE change_id IN (
         SELECT id FROM changes
         WHERE vendor_id IN (SELECT id FROM vendors WHERE workspace_id = $1)
       )`,
      [`cross-process-analysis-${token}`],
    );
    await client.query(
      `DELETE FROM changes
       WHERE vendor_id IN (SELECT id FROM vendors WHERE workspace_id = $1)`,
      [`cross-process-analysis-${token}`],
    );
    await client.query(
      `DELETE FROM ai_provider_settings WHERE workspace_id = $1`,
      [`cross-process-analysis-${token}`],
    );
    await client.query(
      `DELETE FROM vendors WHERE workspace_id = $1`,
      [`cross-process-analysis-${token}`],
    );
    await client.query(
      `DELETE FROM exposure_profiles WHERE user_id = $1`,
      [token],
    );
    await client.query("COMMIT");
    result({ cleaned: true });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function runAnalysis() {
  if (!Number.isInteger(changeId)) throw new Error("A numeric change id is required");
  try {
    await analyzeChange(changeId);
    result({ ok: true });
  } catch (error) {
    result({
      ok: false,
      errorName: error instanceof Error ? error.name : "UnknownError",
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

async function main() {
  switch (action) {
    case "setup":
    case "setup-failed-fallback":
    case "setup-successful-fallback":
    case "setup-connection-drop-fallback":
    case "setup-hanging-fallback":
    case "setup-hanging-replicate-fallback":
    case "setup-stalled-replicate-status-fallback":
      await setup();
      break;
    case "read":
      await readChange();
      break;
    case "age":
      await ageChange();
      break;
    case "cleanup":
      await cleanup();
      break;
    case "analyze":
      await runAnalysis();
      break;
    default:
      throw new Error(`Unknown worker action: ${action ?? "missing"}`);
  }
}

try {
  await main();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await pool.end();
}