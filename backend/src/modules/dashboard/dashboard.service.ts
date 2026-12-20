import { Injectable } from "@nestjs/common";
import { DataSource } from "typeorm";

@Injectable()
export class DashboardService {
  constructor(private readonly dataSource: DataSource) {}

  async getStats() {
    // Counters are aggregated in SQL; no document rows (with their large JSON
    // columns) are loaded into memory.
    const [byRepository, byStatus, confidence] = await Promise.all([
      this.dataSource.query(
        `SELECT current_repository AS key, COUNT(*)::int AS count FROM documents GROUP BY current_repository`
      ),
      this.dataSource.query(
        `SELECT processing_status AS key, COUNT(*)::int AS count FROM documents GROUP BY processing_status`
      ),
      this.dataSource.query(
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
