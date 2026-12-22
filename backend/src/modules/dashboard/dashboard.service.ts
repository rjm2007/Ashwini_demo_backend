import { Injectable } from "@nestjs/common";
import { DataSource } from "typeorm";

@Injectable()
export class DashboardService {
  constructor(private readonly dataSource: DataSource) {}

  async getStats(ownerId?: string) {
    // Counters are aggregated in SQL; no document rows (with their large JSON
    // columns) are loaded into memory. ownerId limits them to one driver's uploads.
    const own = ownerId !== undefined;
    // A driver's "deleted" (archived) uploads are hidden from their list, so they are not counted either.
    // Staff counts leave out Extended warranties: they are private and never reviewed.
    const where = own
      ? "WHERE uploaded_by::text = $1 AND current_repository <> 'archived'"
      : "WHERE warranty_kind <> 'extended'";
    const params = own ? [ownerId] : [];
    const [byRepository, byStatus, confidence] = await Promise.all([
      this.dataSource.query(
        `SELECT current_repository AS key, COUNT(*)::int AS count FROM documents ${where} GROUP BY current_repository`,
        params
      ),
      this.dataSource.query(
        `SELECT processing_status AS key, COUNT(*)::int AS count FROM documents ${where} GROUP BY processing_status`,
        params
      ),
      own
        ? Promise.resolve([{ avg: 0 }])
        : this.dataSource.query(
            `SELECT AVG(COALESCE(confidence_score, 0))::float AS avg
               FROM query_messages WHERE role = 'assistant'`
          )
    ]);

    const toMap = (rows: Array<{ key: string; count: number }>) =>
      rows.reduce<Record<string, number>>((acc, row) => {
        acc[row.key] = Number(row.count);
        return acc;
      }, {});

    const repositoryBreakdown = toMap(byRepository);
    const totalDocuments = Object.values(repositoryBreakdown).reduce((sum, n) => sum + n, 0);

    return {
      totalDocuments,
      repositoryBreakdown,
      processingStatusBreakdown: toMap(byStatus),
      averageConfidence: Number(confidence?.[0]?.avg ?? 0)
    };
  }
}
