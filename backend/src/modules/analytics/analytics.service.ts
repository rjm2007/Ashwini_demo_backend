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
/** A cost_events row that belongs to document processing (Act 1 / Act 2), not to answering. */
const PROCESSING_ROW =
  "document_id IS NOT NULL AND session_id IS NULL AND defect_id IS NULL AND stage <> 'why_matched'";

@Injectable()
export class AnalyticsService {
  constructor(private readonly dataSource: DataSource) {}

  private q(sql: string, params: unknown[] = []): Promise<Row[]> {
    return this.dataSource.query(sql, params);
  }

  async getOverview(role: "admin" | "reviewer") {
    if (role !== "admin") {
      // Reviewers: review work only. No cost, usage or LLM numbers.
      return { role, review: await this.review() };
    }
    const [review, documents, usage, cost, pipeline, library] = await Promise.all([
      this.review(),
      this.documents(),
      this.usage(),
      this.cost(),
      this.pipeline(),
      this.library()
    ]);
    return { role, review, documents, usage, cost, pipeline, library };
  }

  private async review() {
    const [insights, counts, timing, dupes, byReviewer, recent] = await Promise.all([
      this.reviewInsights(),
      this.q(`
        SELECT
          COUNT(*) FILTER (
            WHERE d.current_repository = 'pending_review' AND d.warranty_kind = 'regular'
              AND d.processing_status IN ('ready_for_review', 'awaiting_certification', 'schema_extraction', 'embedding', 'processing_complete')
              AND COALESCE(r.final_status::text, 'in_review') = 'in_review'
          )::int AS pending_review,
          COUNT(*) FILTER (
            WHERE d.current_repository = 'pending_review' AND d.warranty_kind = 'regular'
              AND r.final_status = 'reviewer_approved'
          )::int AS awaiting_certification,
          COUNT(*) FILTER (
            WHERE d.current_repository IN ('pending_review', 'certified') AND d.warranty_kind = 'regular'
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
        SELECT x.document_id,
               CASE WHEN d.warranty_kind = 'extended' THEN NULL ELSE d.original_filename END AS original_filename,
               x.decision, x.at, u.name AS by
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
      ...insights,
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
    // Regular warranties only: drivers' Extended plans are private and never reviewed, so staff
    // could not match those numbers to anything they can open. They are one count instead.
    const [byRepo, byStatus, byMake, failed, extended] = await Promise.all([
      this.q(`SELECT current_repository::text AS key, COUNT(*)::int AS count FROM documents
              WHERE warranty_kind = 'regular' GROUP BY 1`),
      this.q(`SELECT processing_status::text AS key, COUNT(*)::int AS count FROM documents
              WHERE warranty_kind = 'regular' GROUP BY 1`),
      this.q(`
        SELECT MIN(TRIM(make)) AS make, COUNT(*)::int AS count
        FROM documents
        WHERE COALESCE(TRIM(make), '') <> '' AND warranty_kind = 'regular'
        GROUP BY LOWER(TRIM(make))
        ORDER BY count DESC, make ASC
        LIMIT 10`),
      this.q(`
        SELECT COUNT(*)::int AS count FROM documents
        WHERE processing_status = 'failed' AND updated_at >= NOW() - INTERVAL '7 days'`),
      this.q(`SELECT COUNT(*)::int AS count FROM documents
              WHERE warranty_kind = 'extended' AND current_repository <> 'archived'`)
    ]);
    const byRepository = toMap(byRepo);
    return {
      total: Object.values(byRepository).reduce((s, n) => s + n, 0),
      byRepository,
      byProcessingStatus: toMap(byStatus),
      byMake: byMake.map((r) => ({ make: r.make, count: num(r.count) })),
      failedLast7d: num(failed[0]?.count),
      // Drivers' private Extended plans (not in the numbers above; never reviewed, staff can't open them).
      extendedPrivate: num(extended[0]?.count)
    };
  }

  private async usage() {
    const [chat, defects, byDecision, byRole, daily, active] = await Promise.all([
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
      this.q(`SELECT role::text AS key, COUNT(*)::int AS count FROM users GROUP BY 1`),
      this.q(`
        WITH days AS (
          SELECT generate_series(CURRENT_DATE - 29, CURRENT_DATE, INTERVAL '1 day')::date AS day
        ),
        d AS (
          SELECT created_at::date AS day, COUNT(*) AS n FROM defects
          WHERE created_at >= CURRENT_DATE - 29 GROUP BY 1
        ),
        q AS (
          SELECT created_at::date AS day, COUNT(*) AS n FROM query_messages
          WHERE role = 'user' AND created_at >= CURRENT_DATE - 29 GROUP BY 1
        )
        SELECT to_char(days.day, 'YYYY-MM-DD') AS day,
               COALESCE(d.n, 0)::int AS defects, COALESCE(q.n, 0)::int AS questions
        FROM days LEFT JOIN d USING (day) LEFT JOIN q USING (day)
        ORDER BY days.day`),
      // A driver (role "user") is active when they created a defect, asked a
      // chat question or looked up a vehicle.
      this.q(`
        WITH act AS (
          SELECT created_by AS uid, created_at AS at FROM defects
            WHERE created_at >= NOW() - INTERVAL '30 days'
          UNION ALL
          SELECT s.user_id, m.created_at FROM query_messages m
            JOIN query_sessions s ON s.id = m.session_id
            WHERE m.role = 'user' AND m.created_at >= NOW() - INTERVAL '30 days'
          UNION ALL
          SELECT user_id, created_at FROM availability_checks
            WHERE user_id IS NOT NULL AND created_at >= NOW() - INTERVAL '30 days'
        )
        SELECT COUNT(DISTINCT act.uid) FILTER (WHERE act.at >= NOW() - INTERVAL '7 days')::int AS d7,
               COUNT(DISTINCT act.uid)::int AS d30
        FROM act JOIN users u ON u.id = act.uid
        WHERE u.role = 'user'`)
    ]);
    const decisionMap = toMap(byDecision);
    const verdictCounts = { covered: 0, possiblyCovered: 0, notCovered: 0, informationOnly: 0, noMatch: 0 };
    for (const [raw, n] of Object.entries(decisionMap)) {
      const key = raw.trim().toUpperCase().replace(/[\s-]+/g, "_");
      if (key === "COVERED") verdictCounts.covered += n;
      else if (key === "POSSIBLY_COVERED") verdictCounts.possiblyCovered += n;
      else if (key === "NOT_COVERED") verdictCounts.notCovered += n;
      else if (key === "INFORMATION_ONLY") verdictCounts.informationOnly += n;
      else verdictCounts.noMatch += n;
    }
    const verdictTotal = Object.values(verdictCounts).reduce((a, b) => a + b, 0);
    const rate = (n: number) => (verdictTotal > 0 ? round(n / verdictTotal, 4) : null);
    return {
      chatQuestions: num(chat[0]?.total),
      chatQuestions7d: num(chat[0]?.last_7d),
      defects: num(defects[0]?.total),
      defects7d: num(defects[0]?.last_7d),
      defectsByDecision: decisionMap,
      usersByRole: toMap(byRole),
      activeDrivers7d: num(active[0]?.d7),
      activeDrivers30d: num(active[0]?.d30),
      daily: daily.map((r) => ({ day: r.day, defects: num(r.defects), questions: num(r.questions) })),
      verdicts: {
        total: verdictTotal,
        ...verdictCounts,
        needsReviewRate: rate(verdictCounts.possiblyCovered),
        missingInfoRate: rate(verdictCounts.informationOnly)
      }
    };
  }

  private async cost() {
    const [totals, byStage, byModel, daily, unit] = await Promise.all([
      this.q(`
        SELECT
          COALESCE(SUM(usd_cost) FILTER (WHERE created_at >= date_trunc('day', NOW())), 0)::float AS today,
          COALESCE(SUM(usd_cost) FILTER (WHERE created_at >= date_trunc('month', NOW())), 0)::float AS month,
          COALESCE(SUM(usd_cost), 0)::float AS all_time,
          -- Chat cost = rows the ai-service tagged with a chat session; divided by
          -- the chat replies sent since tagging began (older rows carry no tag).
          COALESCE(SUM(usd_cost) FILTER (WHERE session_id IS NOT NULL), 0)::float AS chat_usd,
          (SELECT COUNT(*) FROM query_messages m
             WHERE m.role = 'assistant'
               AND m.created_at >= COALESCE(
                 (SELECT MIN(created_at) FROM cost_events WHERE session_id IS NOT NULL), NOW()))::int AS chat_replies,
          -- Document processing only: not a defect answer, not a chat turn.
          COALESCE(SUM(usd_cost) FILTER (
            WHERE document_id IS NOT NULL AND defect_id IS NULL AND session_id IS NULL AND stage <> 'why_matched'
          ), 0)::float AS doc_usd,
          COUNT(DISTINCT document_id) FILTER (
            WHERE defect_id IS NULL AND session_id IS NULL AND stage <> 'why_matched'
          )::int AS doc_count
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
        ORDER BY days.day ASC`),
      // Unit costs over the last 30 days. Answer rows = tagged with a chat
      // session or a defect (migration 013), or untagged legacy answer stages;
      // everything else tagged with a document is processing.
      this.q(`
        SELECT
          COALESCE(SUM(usd_cost) FILTER (WHERE ${PROCESSING_ROW}), 0)::float AS proc_usd,
          COUNT(DISTINCT document_id) FILTER (WHERE ${PROCESSING_ROW})::int AS proc_docs,
          COALESCE(SUM(usd_cost) FILTER (WHERE NOT (${PROCESSING_ROW})), 0)::float AS answer_usd,
          (SELECT COUNT(*) FROM defects WHERE created_at >= NOW() - INTERVAL '30 days')::int AS defects,
          (SELECT COUNT(*) FROM query_messages
             WHERE role = 'user' AND created_at >= NOW() - INTERVAL '30 days')::int AS questions,
          EXTRACT(DAY FROM NOW())::int AS day_of_month,
          EXTRACT(DAY FROM date_trunc('month', NOW()) + INTERVAL '1 month - 1 day')::int AS days_in_month
        FROM cost_events
        WHERE created_at >= NOW() - INTERVAL '30 days'`)
    ]);
    const t = totals[0] || {};
    const chatReplies = num(t.chat_replies);
    const docCount = num(t.doc_count);
    const u = unit[0] || {};
    const answers = num(u.defects) + num(u.questions);
    return {
      todayUsd: round(num(t.today)),
      monthUsd: round(num(t.month)),
      allTimeUsd: round(num(t.all_time)),
      avgPerQuestionUsd: chatReplies > 0 ? round(num(t.chat_usd) / chatReplies) : 0,
      avgPerDocumentUsd: docCount > 0 ? round(num(t.doc_usd) / docCount) : 0,
      byStage: byStage.map((r) => ({ stage: r.stage, usd: round(num(r.usd)), calls: num(r.calls) })),
      byModel: byModel.map((r) => ({ model: r.model, usd: round(num(r.usd)), calls: num(r.calls) })),
      daily: daily.map((r) => ({ day: r.day, usd: round(num(r.usd)) })),
      perProcessedDocumentUsd: num(u.proc_docs) > 0 ? round(num(u.proc_usd) / num(u.proc_docs)) : 0,
      perAnswerUsd: answers > 0 ? round(num(u.answer_usd) / answers) : 0,
      answers30d: answers,
      projectedMonthUsd:
        num(u.day_of_month) > 0 ? round((num(t.month) / num(u.day_of_month)) * num(u.days_in_month)) : 0
    };
  }

  /**
   * Reviewer-facing extras: what is waiting, how fast review moves, why
   * uploads are refused, and which vehicles drivers want but cannot find.
   * Shared by reviewers and admins; contains no cost numbers.
   */
  private async reviewInsights() {
    const [queue, cert, failed, turnaround, weekly, reasons, dupes30, gaps] = await Promise.all([
      this.q(`
        SELECT
          COUNT(*)::int AS total,
          MIN(d.uploaded_at) AS oldest,
          COUNT(*) FILTER (WHERE d.uploaded_at >= NOW() - INTERVAL '24 hours')::int AS under_24h,
          COUNT(*) FILTER (
            WHERE d.uploaded_at < NOW() - INTERVAL '24 hours' AND d.uploaded_at >= NOW() - INTERVAL '3 days'
          )::int AS one_to_three,
          COUNT(*) FILTER (WHERE d.uploaded_at < NOW() - INTERVAL '3 days')::int AS over_three
        FROM documents d
        LEFT JOIN reviews r ON r.document_id = d.id
        -- Same rule as the review queue (GET /review/pending): Regular uploads waiting for review,
        -- read or already indexed (uploads are indexed straight away since 2026-12-22).
        WHERE d.current_repository = 'pending_review' AND d.warranty_kind = 'regular'
          AND d.processing_status IN ('ready_for_review', 'awaiting_certification', 'schema_extraction', 'embedding', 'processing_complete')
          AND COALESCE(r.final_status::text, 'in_review') = 'in_review'`),
      this.q(`
        SELECT COUNT(*)::int AS total, MIN(r.reviewer_approved_at) AS oldest
        FROM documents d
        JOIN reviews r ON r.document_id = d.id
        WHERE d.current_repository = 'pending_review' AND d.warranty_kind = 'regular'
          AND r.final_status = 'reviewer_approved'`),
      this.q(`
        SELECT id,
               -- Extended warranties are private: no file name for staff.
               CASE WHEN warranty_kind = 'extended' THEN NULL ELSE original_filename END AS original_filename,
               LEFT(error_message, 300) AS error, updated_at,
               COUNT(*) OVER ()::int AS total
        FROM documents
        WHERE processing_status = 'failed'
          AND current_repository <> 'archived'
          AND updated_at >= NOW() - INTERVAL '30 days'
        ORDER BY updated_at DESC
        LIMIT 10`),
      this.q(`
        SELECT
          percentile_cont(0.5) WITHIN GROUP (
            ORDER BY EXTRACT(EPOCH FROM (r.reviewer_approved_at - d.uploaded_at)) / 3600.0
          ) FILTER (WHERE r.reviewer_approved_at >= NOW() - INTERVAL '30 days')::float AS upload_to_review,
          COUNT(*) FILTER (WHERE r.reviewer_approved_at >= NOW() - INTERVAL '30 days')::int AS upload_to_review_n,
          percentile_cont(0.5) WITHIN GROUP (
            ORDER BY EXTRACT(EPOCH FROM (r.admin_approved_at - r.reviewer_approved_at)) / 3600.0
          ) FILTER (
            WHERE r.final_status = 'certified' AND r.reviewer_approved_at IS NOT NULL
              AND r.admin_approved_at >= NOW() - INTERVAL '30 days'
          )::float AS review_to_cert,
          COUNT(*) FILTER (
            WHERE r.final_status = 'certified' AND r.reviewer_approved_at IS NOT NULL
              AND r.admin_approved_at >= NOW() - INTERVAL '30 days'
          )::int AS review_to_cert_n
        FROM reviews r
        JOIN documents d ON d.id = r.document_id`),
      this.q(`
        WITH weeks AS (
          SELECT generate_series(
            date_trunc('week', NOW() - INTERVAL '29 days'), date_trunc('week', NOW()), INTERVAL '1 week'
          ) AS wk
        ),
        ev AS (
          SELECT reviewer_approved_at AS at, 'approved' AS kind FROM reviews
            WHERE reviewer_approved_at >= NOW() - INTERVAL '30 days'
          UNION ALL
          SELECT admin_approved_at, 'certified' FROM reviews
            WHERE final_status = 'certified' AND admin_approved_at >= NOW() - INTERVAL '30 days'
          UNION ALL
          SELECT updated_at, 'rejected' FROM reviews
            WHERE final_status = 'rejected' AND updated_at >= NOW() - INTERVAL '30 days'
        )
        SELECT to_char(w.wk, 'YYYY-MM-DD') AS week,
               COUNT(ev.kind) FILTER (WHERE ev.kind = 'approved')::int AS approved,
               COUNT(ev.kind) FILTER (WHERE ev.kind = 'certified')::int AS certified,
               COUNT(ev.kind) FILTER (WHERE ev.kind = 'rejected')::int AS rejected
        FROM weeks w
        LEFT JOIN ev ON date_trunc('week', ev.at) = w.wk
        GROUP BY w.wk
        ORDER BY w.wk`),
      this.q(`
        SELECT MIN(TRIM(rejection_reason)) AS reason, COUNT(*)::int AS count
        FROM reviews
        WHERE final_status = 'rejected'
          AND updated_at >= NOW() - INTERVAL '30 days'
          AND COALESCE(TRIM(rejection_reason), '') <> ''
        GROUP BY LOWER(TRIM(rejection_reason))
        ORDER BY count DESC, reason ASC
        LIMIT 5`),
      this.q(`
        SELECT COUNT(*) FILTER (WHERE kind = 'file_hash')::int AS file_hash,
               COUNT(*) FILTER (WHERE kind = 'vehicle')::int AS vehicle
        FROM duplicate_events
        WHERE created_at >= NOW() - INTERVAL '30 days'`),
      // Vehicles drivers looked up that have no certified warranty. Grouped
      // on the normalised keys written by DefectsService; a group drops out
      // once its latest lookup found something usable.
      this.q(`
        SELECT * FROM (
          SELECT
            (array_agg(make ORDER BY created_at DESC))[1] AS make,
            (array_agg(model ORDER BY created_at DESC))[1] AS model,
            year,
            COUNT(*)::int AS requests,
            COUNT(DISTINCT user_id)::int AS drivers,
            MAX(created_at) AS last_at,
            (array_agg(status ORDER BY created_at DESC))[1] AS last_status
          FROM availability_checks
          WHERE created_at >= NOW() - INTERVAL '90 days'
          GROUP BY make_key, model_key, year
        ) g
        WHERE last_status IN ('not_found', 'pending_review')
        ORDER BY requests DESC, last_at DESC
        LIMIT 10`)
    ]);

    const qu = queue[0] || {};
    const ce = cert[0] || {};
    const t = turnaround[0] || {};
    const d = dupes30[0] || {};
    const hours = (v: unknown) => {
      const n = numOrNull(v);
      return n === null ? null : round(n, 2);
    };
    return {
      queue: {
        waitingForReviewer: num(qu.total),
        oldestWaitingSince: iso(qu.oldest),
        waitingForCertification: num(ce.total),
        oldestCertificationSince: iso(ce.oldest),
        age: {
          under24h: num(qu.under_24h),
          oneToThreeDays: num(qu.one_to_three),
          overThreeDays: num(qu.over_three)
        }
      },
      failedUploads30d: {
        count: num(failed[0]?.total),
        recent: failed.map((r) => ({
          documentId: r.id,
          filename: r.original_filename,
          error: r.error ?? null,
          at: iso(r.updated_at)
        }))
      },
      turnaround30d: {
        uploadToReviewerHours: hours(t.upload_to_review),
        uploadToReviewerCount: num(t.upload_to_review_n),
        reviewerToCertifiedHours: hours(t.review_to_cert),
        reviewerToCertifiedCount: num(t.review_to_cert_n)
      },
      decisionsByWeek: weekly.map((r) => ({
        weekStart: r.week,
        approved: num(r.approved),
        certified: num(r.certified),
        rejected: num(r.rejected)
      })),
      topRejectionReasons30d: reasons.map((r) => ({ reason: r.reason, count: num(r.count) })),
      duplicates30d: {
        fileHash: num(d.file_hash),
        vehicle: num(d.vehicle),
        total: num(d.file_hash) + num(d.vehicle)
      },
      demandGaps: gaps.map((r) => ({
        make: r.make,
        model: r.model ?? null,
        year: r.year === null || r.year === undefined ? null : Number(r.year),
        requests: num(r.requests),
        drivers: num(r.drivers),
        lastAskedAt: iso(r.last_at),
        status: r.last_status as "not_found" | "pending_review"
      }))
    };
  }

  /** Admin: is processing healthy and how long does it take. */
  private async pipeline() {
    const [outcome, durations, failures] = await Promise.all([
      this.q(`
        SELECT
          COUNT(*) FILTER (WHERE processing_status = 'failed')::int AS failed,
          COUNT(*) FILTER (
            WHERE processing_status IN ('ready_for_review', 'awaiting_certification', 'processing_complete')
          )::int AS succeeded,
          COUNT(*) FILTER (
            WHERE processing_status NOT IN
              ('failed', 'ready_for_review', 'awaiting_certification', 'processing_complete')
          )::int AS in_progress
        FROM documents
        WHERE uploaded_at >= NOW() - INTERVAL '30 days'`),
      // One duration per document and act: the sum of its finished steps.
      // Runs that are still going or stuck (any non-done step) are left out.
      this.q(`
        WITH per AS (
          SELECT document_id, act, SUM(duration_ms) AS ms
          FROM pipeline_events
          WHERE created_at >= NOW() - INTERVAL '30 days'
          GROUP BY document_id, act
          HAVING BOOL_AND(status = 'done') AND SUM(duration_ms) IS NOT NULL
        )
        SELECT act, percentile_cont(0.5) WITHIN GROUP (ORDER BY ms)::float AS median_ms, COUNT(*)::int AS runs
        FROM per GROUP BY act`),
      this.q(`
        SELECT id,
               -- Extended warranties are private: no file name for staff.
               CASE WHEN warranty_kind = 'extended' THEN NULL ELSE original_filename END AS original_filename,
               LEFT(error_message, 300) AS error, updated_at
        FROM documents
        WHERE processing_status = 'failed' AND updated_at >= NOW() - INTERVAL '30 days'
        ORDER BY updated_at DESC
        LIMIT 10`)
    ]);
    const o = outcome[0] || {};
    const act = (n: number) => durations.find((r) => Number(r.act) === n);
    const secs = (r?: Row) => (r && numOrNull(r.median_ms) !== null ? round(num(r.median_ms) / 1000, 1) : null);
    const finished = num(o.succeeded) + num(o.failed);
    return {
      last30d: {
        succeeded: num(o.succeeded),
        failed: num(o.failed),
        inProgress: num(o.in_progress),
        successRate: finished > 0 ? round(num(o.succeeded) / finished, 4) : null
      },
      act1MedianSeconds: secs(act(1)),
      act1Runs: num(act(1)?.runs),
      act2MedianSeconds: secs(act(2)),
      act2Runs: num(act(2)?.runs),
      recentFailures: failures.map((r) => ({
        documentId: r.id,
        filename: r.original_filename,
        error: r.error ?? null,
        at: iso(r.updated_at)
      }))
    };
  }

  /** Admin: the certified warranty library and how it grows. */
  private async library() {
    const [totals, monthly, byMake] = await Promise.all([
      this.q(`
        SELECT COUNT(*)::int AS certified,
               COUNT(*) FILTER (WHERE processing_status = 'processing_complete')::int AS usable
        FROM documents WHERE current_repository = 'certified'`),
      this.q(`
        WITH months AS (
          SELECT generate_series(
            date_trunc('month', NOW()) - INTERVAL '11 months', date_trunc('month', NOW()), INTERVAL '1 month'
          ) AS m
        ),
        lib AS (
          SELECT COALESCE(r.admin_approved_at, d.updated_at) AS at
          FROM documents d
          LEFT JOIN reviews r ON r.document_id = d.id
          WHERE d.current_repository = 'certified'
        )
        SELECT to_char(months.m, 'YYYY-MM') AS month, COUNT(lib.at)::int AS added
        FROM months
        LEFT JOIN lib ON date_trunc('month', lib.at) = months.m
        GROUP BY months.m
        ORDER BY months.m`),
      this.q(`
        SELECT MIN(TRIM(make)) AS make, COUNT(*)::int AS count
        FROM documents
        WHERE current_repository = 'certified' AND COALESCE(TRIM(make), '') <> ''
        GROUP BY LOWER(TRIM(make))
        ORDER BY count DESC, make ASC
        LIMIT 12`)
    ]);
    const certified = num(totals[0]?.certified);
    const addedInWindow = monthly.reduce((s, r) => s + num(r.added), 0);
    let running = certified - addedInWindow;
    return {
      certified,
      usable: num(totals[0]?.usable),
      byMonth: monthly.map((r) => {
        running += num(r.added);
        return { month: r.month, added: num(r.added), total: running };
      }),
      byMake: byMake.map((r) => ({ make: r.make, count: num(r.count) }))
    };
  }
}
