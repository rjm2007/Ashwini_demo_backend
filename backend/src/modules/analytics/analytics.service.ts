import { Injectable } from "@nestjs/common";
import { DataSource } from "typeorm";

type Row = Record<string, any>;

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const numOrNull = (v: unknown): number | null => {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const round = (v: number, digits = 6) => Number(v.toFixed(digits));
const toMap = (rows: Row[]) =>
  rows.reduce<Record<string, number>>((acc, r) => {
    acc[String(r.key)] = num(r.count);
    return acc;
  }, {});
const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v ? new Date(String(v)).toISOString() : null);

/**
 * Aggregates for the analytics page. Everything is computed in SQL; no
 * document rows (and none of their large JSON columns) are loaded.
 */
@Injectable()
export class AnalyticsService {
  constructor(private readonly dataSource: DataSource) {}

  private q(sql: string, params: unknown[] = []): Promise<Row[]> {
    return this.dataSource.query(sql, params);
  }

  async getOverview(role: "admin" | "reviewer") {
    if (role !== "admin") {
      return { role, review: await this.review() };
    }
    const [review, documents, usage, cost] = await Promise.all([
      this.review(),
      this.documents(),
      this.usage(),
      this.cost()
    ]);
    return { role, review, documents, usage, cost };
  }

  private async review() {
    const [counts, timing, dupes, byReviewer, recent] = await Promise.all([
      this.q(`
        SELECT
          COUNT(*) FILTER (
            WHERE d.current_repository = 'pending_review'
              AND d.processing_status IN ('ready_for_review', 'awaiting_certification')
              AND COALESCE(r.final_status::text, 'in_review') = 'in_review'
          )::int AS pending_review,
          COUNT(*) FILTER (
            WHERE d.current_repository = 'pending_review' AND r.final_status = 'reviewer_approved'
          )::int AS awaiting_certification,
          COUNT(*) FILTER (
            WHERE d.current_repository IN ('pending_review', 'certified')
              AND d.processing_status NOT IN
                ('ready_for_review', 'awaiting_certification', 'processing_complete', 'failed')
          )::int AS in_processing,
          COUNT(*) FILTER (WHERE d.current_repository = 'certified')::int AS certified_total,
          COUNT(*) FILTER (WHERE d.current_repository = 'rejected')::int AS rejected_total
        FROM documents d
        LEFT JOIN reviews r ON r.document_id = d.id`),
      this.q(`
        SELECT
          COUNT(*) FILTER (
            WHERE r.final_status = 'certified' AND r.admin_approved_at >= NOW() - INTERVAL '7 days'
          )::int AS approved_7d,
          COUNT(*) FILTER (
            WHERE r.final_status = 'rejected' AND r.updated_at >= NOW() - INTERVAL '7 days'
          )::int AS rejected_7d,
          AVG(
            EXTRACT(EPOCH FROM (
              CASE WHEN r.final_status = 'certified' THEN r.admin_approved_at ELSE r.updated_at END
              - d.uploaded_at
            )) / 3600.0
          ) FILTER (
            WHERE (r.final_status = 'certified' AND r.admin_approved_at IS NOT NULL)
               OR r.final_status = 'rejected'
          )::float AS avg_hours
        FROM reviews r
        JOIN documents d ON d.id = r.document_id`),
      this.q(`SELECT COUNT(*)::int AS count FROM duplicate_events`),
      this.q(`
        SELECT name, approved, rejected FROM (
          SELECT u.name,
            COUNT(DISTINCT r.id) FILTER (
              WHERE (r.reviewer_id = u.id AND r.reviewer_approved_at IS NOT NULL)
                 OR (r.admin_id = u.id AND r.admin_approved_at IS NOT NULL)
            )::int AS approved,
            COUNT(DISTINCT r.id) FILTER (
              WHERE r.rejected_by = u.id AND r.final_status = 'rejected'
            )::int AS rejected
          FROM users u
          JOIN reviews r ON r.reviewer_id = u.id OR r.admin_id = u.id OR r.rejected_by = u.id
          GROUP BY u.id, u.name
        ) per_user
        ORDER BY approved + rejected DESC, name ASC`),
      this.q(`
        SELECT x.document_id, d.original_filename, x.decision, x.at, u.name AS by
        FROM (
          SELECT document_id, 'reviewer_approved' AS decision, reviewer_approved_at AS at, reviewer_id AS user_id
            FROM reviews WHERE reviewer_approved_at IS NOT NULL
          UNION ALL
          SELECT document_id, 'certified', admin_approved_at, admin_id
            FROM reviews WHERE final_status = 'certified' AND admin_approved_at IS NOT NULL
          UNION ALL
          SELECT document_id, 'rejected', updated_at, rejected_by
            FROM reviews WHERE final_status = 'rejected'
        ) x
        JOIN documents d ON d.id = x.document_id
        LEFT JOIN users u ON u.id = x.user_id
        ORDER BY x.at DESC
        LIMIT 10`)
    ]);

    const c = counts[0] || {};
    const t = timing[0] || {};
    const avgHours = numOrNull(t.avg_hours);
    return {
      pendingReview: num(c.pending_review),
      awaitingCertification: num(c.awaiting_certification),
      inProcessing: num(c.in_processing),
      certifiedTotal: num(c.certified_total),
      rejectedTotal: num(c.rejected_total),
      approvedLast7d: num(t.approved_7d),
      rejectedLast7d: num(t.rejected_7d),
      avgHoursToDecision: avgHours === null ? null : round(avgHours, 2),
      duplicatesBlocked: num(dupes[0]?.count),
      byReviewer: byReviewer.map((r) => ({
        name: r.name,
        approved: num(r.approved),
        rejected: num(r.rejected)
      })),
      recentDecisions: recent.map((r) => ({
        documentId: r.document_id,
        filename: r.original_filename,
        decision: r.decision,
        at: iso(r.at),
        by: r.by ?? null
      }))
    };
  }

  private async documents() {
    const [byRepo, byStatus, byMake, failed] = await Promise.all([
      this.q(`SELECT current_repository::text AS key, COUNT(*)::int AS count FROM documents GROUP BY 1`),
      this.q(`SELECT processing_status::text AS key, COUNT(*)::int AS count FROM documents GROUP BY 1`),
      this.q(`
        SELECT MIN(TRIM(make)) AS make, COUNT(*)::int AS count
        FROM documents
        WHERE COALESCE(TRIM(make), '') <> ''
        GROUP BY LOWER(TRIM(make))
        ORDER BY count DESC, make ASC
        LIMIT 10`),
      this.q(`
        SELECT COUNT(*)::int AS count FROM documents
        WHERE processing_status = 'failed' AND updated_at >= NOW() - INTERVAL '7 days'`)
    ]);
    const byRepository = toMap(byRepo);
    return {
      total: Object.values(byRepository).reduce((s, n) => s + n, 0),
      byRepository,
      byProcessingStatus: toMap(byStatus),
      byMake: byMake.map((r) => ({ make: r.make, count: num(r.count) })),
      failedLast7d: num(failed[0]?.count)
    };
  }

  private async usage() {
    const [chat, defects, byDecision, byRole] = await Promise.all([
      this.q(`
        SELECT COUNT(*)::int AS total,
               COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '7 days')::int AS last_7d
        FROM query_messages WHERE role = 'user'`),
      this.q(`
        SELECT COUNT(*)::int AS total,
               COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '7 days')::int AS last_7d
        FROM defects`),
      this.q(`
        SELECT COALESCE(NULLIF(primary_decision, ''), 'unknown') AS key, COUNT(*)::int AS count
        FROM defects GROUP BY 1`),
      this.q(`SELECT role::text AS key, COUNT(*)::int AS count FROM users GROUP BY 1`)
    ]);
    return {
      chatQuestions: num(chat[0]?.total),
      chatQuestions7d: num(chat[0]?.last_7d),
      defects: num(defects[0]?.total),
      defects7d: num(defects[0]?.last_7d),
      defectsByDecision: toMap(byDecision),
      usersByRole: toMap(byRole)
    };
  }

  private async cost() {
    const [totals, byStage, byModel, daily] = await Promise.all([
      this.q(`
        SELECT
          COALESCE(SUM(usd_cost) FILTER (WHERE created_at >= date_trunc('day', NOW())), 0)::float AS today,
          COALESCE(SUM(usd_cost) FILTER (WHERE created_at >= date_trunc('month', NOW())), 0)::float AS month,
          COALESCE(SUM(usd_cost), 0)::float AS all_time,
          COALESCE(SUM(usd_cost) FILTER (WHERE session_id IS NOT NULL), 0)::float AS chat_usd,
          COALESCE(SUM(usd_cost) FILTER (WHERE document_id IS NOT NULL), 0)::float AS doc_usd,
          COUNT(DISTINCT document_id)::int AS doc_count,
          (SELECT COUNT(*) FROM query_messages WHERE role = 'user')::int AS questions
        FROM cost_events`),
      this.q(`
        SELECT stage, COALESCE(SUM(usd_cost), 0)::float AS usd, COUNT(*)::int AS calls
        FROM cost_events WHERE created_at >= date_trunc('month', NOW())
        GROUP BY stage ORDER BY usd DESC`),
      this.q(`
        SELECT model, COALESCE(SUM(usd_cost), 0)::float AS usd, COUNT(*)::int AS calls
        FROM cost_events WHERE created_at >= date_trunc('month', NOW())
        GROUP BY model ORDER BY usd DESC`),
      this.q(`
        SELECT to_char(days.day, 'YYYY-MM-DD') AS day, COALESCE(SUM(c.usd_cost), 0)::float AS usd
        FROM generate_series(CURRENT_DATE - INTERVAL '29 days', CURRENT_DATE, INTERVAL '1 day') AS days(day)
        LEFT JOIN cost_events c ON c.created_at >= days.day AND c.created_at < days.day + INTERVAL '1 day'
        GROUP BY days.day
        ORDER BY days.day ASC`)
    ]);
    const t = totals[0] || {};
    const questions = num(t.questions);
    const docCount = num(t.doc_count);
    return {
      todayUsd: round(num(t.today)),
      monthUsd: round(num(t.month)),
      allTimeUsd: round(num(t.all_time)),
      avgPerQuestionUsd: questions > 0 ? round(num(t.chat_usd) / questions) : 0,
      avgPerDocumentUsd: docCount > 0 ? round(num(t.doc_usd) / docCount) : 0,
      byStage: byStage.map((r) => ({ stage: r.stage, usd: round(num(r.usd)), calls: num(r.calls) })),
      byModel: byModel.map((r) => ({ model: r.model, usd: round(num(r.usd)), calls: num(r.calls) })),
      daily: daily.map((r) => ({ day: r.day, usd: round(num(r.usd)) }))
    };
  }
}
