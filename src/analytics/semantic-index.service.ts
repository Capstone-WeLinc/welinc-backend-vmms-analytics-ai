import { Injectable, Logger } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import {
  embeddingContentHash,
  embeddingModel,
  GeminiEmbeddingsApiError,
  generateEmbeddings,
  vectorLiteral,
} from './gemini-embeddings';

const SOURCE_TYPES = {
  schedule: 'MAINTENANCE_SCHEDULE',
  template: 'CHECKLIST_TEMPLATE',
} as const;

const CATCHUP_LIMIT = 10;
const SEARCH_SIMILARITY_FLOOR = 0.35;
const QUERY_EMBEDDING_CACHE_TTL_MS = 15 * 60 * 1000;
const QUERY_EMBEDDING_CACHE_LIMIT = 250;

type SearchSource = {
  id: string;
  scheduleId: string | null;
  templateId: string | null;
  sourceType: string;
  score: number;
};
type EmbeddingSource = {
  scheduleId: string | null;
  templateId: string | null;
  sourceType: (typeof SOURCE_TYPES)[keyof typeof SOURCE_TYPES];
  content: string;
};

@Injectable()
export class SemanticIndexService {
  private readonly logger = new Logger(SemanticIndexService.name);
  private prisma: PrismaClient | null = null;
  private catchupInFlight: Promise<number> | null = null;
  private readonly queryEmbeddingCache = new Map<
    string,
    { vector: number[]; expiresAt: number }
  >();
  private readonly queryEmbeddingsInFlight = new Map<string, Promise<number[] | null>>();
  private embeddingFailures = 0;
  private embeddingCoolingUntil = 0;
  private embeddingRequestInFlight = false;

  setPrismaClient(prisma: PrismaClient): void {
    this.prisma = prisma;
  }

  get configured(): boolean {
    const explicitlyDisabled =
      process.env['SEMANTIC_INDEX_ENABLED']?.trim().toLowerCase() === 'false';
    return !explicitlyDisabled && Boolean(process.env['GEMINI_API_KEY']?.trim());
  }

  private async requestEmbeddings(
    inputs: readonly string[],
    taskType: 'RETRIEVAL_DOCUMENT' | 'RETRIEVAL_QUERY',
  ): Promise<number[][] | null> {
    if (Date.now() < this.embeddingCoolingUntil || this.embeddingRequestInFlight) {
      return null;
    }

    this.embeddingRequestInFlight = true;
    try {
      const vectors = await generateEmbeddings(inputs, taskType);
      this.embeddingFailures = 0;
      this.embeddingCoolingUntil = 0;
      return vectors;
    } catch (error) {
      this.embeddingFailures = Math.min(this.embeddingFailures + 1, 10);
      const message = error instanceof Error ? error.message : String(error);
      const quotaFailure = /\b429\b|quota|RESOURCE_EXHAUSTED/i.test(message);
      const retryAfter = error instanceof GeminiEmbeddingsApiError
        ? error.retryAfterMs
        : null;
      const providerUnavailable =
        error instanceof GeminiEmbeddingsApiError && error.status >= 500;
      const baseDelay = quotaFailure || providerUnavailable
        ? 60_000
        : 30 * 60 * 1000;
      const maximumDelay = quotaFailure
        ? 24 * 60 * 60 * 1000
        : providerUnavailable
          ? 15 * 60 * 1000
          : 6 * 60 * 60 * 1000;
      const delay = retryAfter ?? Math.min(
        maximumDelay,
        baseDelay * 2 ** Math.min(this.embeddingFailures - 1, 10),
      );
      this.embeddingCoolingUntil = Date.now() + delay;
      throw error;
    } finally {
      this.embeddingRequestInFlight = false;
    }
  }

  private async queryEmbedding(query: string): Promise<number[] | null> {
    const key = createHash('sha256')
      .update(`${embeddingModel()}\0${query.trim().toLowerCase()}`)
      .digest('hex');
    const now = Date.now();
    const cached = this.queryEmbeddingCache.get(key);
    if (cached && cached.expiresAt > now) {
      this.queryEmbeddingCache.delete(key);
      this.queryEmbeddingCache.set(key, cached);
      return cached.vector;
    }
    if (cached) this.queryEmbeddingCache.delete(key);

    const pending = this.queryEmbeddingsInFlight.get(key);
    if (pending) return pending;

    const request = this.requestEmbeddings([query], 'RETRIEVAL_QUERY')
      .then((vectors) => {
        const vector = vectors?.[0] ?? null;
        if (vector) {
          this.queryEmbeddingCache.set(key, {
            vector,
            expiresAt: Date.now() + QUERY_EMBEDDING_CACHE_TTL_MS,
          });
          while (this.queryEmbeddingCache.size > QUERY_EMBEDDING_CACHE_LIMIT) {
            const oldest = this.queryEmbeddingCache.keys().next().value;
            if (!oldest) break;
            this.queryEmbeddingCache.delete(oldest);
          }
        }
        return vector;
      })
      .finally(() => this.queryEmbeddingsInFlight.delete(key));
    this.queryEmbeddingsInFlight.set(key, request);
    return request;
  }

  private async hasVectorExtension(): Promise<boolean> {
    if (!this.prisma) return false;
    const [row] = await this.prisma.$queryRaw<Array<{ available: boolean }>>`
      SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') AS available
    `;
    return row?.available === true;
  }

  catchUp(): Promise<number> {
    if (this.catchupInFlight) return this.catchupInFlight;
    this.catchupInFlight = this.catchUpOnce().finally(() => {
      this.catchupInFlight = null;
    });
    return this.catchupInFlight;
  }

  private async catchUpOnce(): Promise<number> {
    const prisma = this.prisma;
    if (!prisma || !this.configured) return 0;
    if (!(await this.hasVectorExtension())) {
      this.logger.warn('Semantic index catch-up is waiting for the pgvector extension.');
      return 0;
    }

    const sources = await this.loadSources(prisma);
    const existing = await prisma.$queryRaw<Array<{
        scheduleId: string | null;
        templateId: string | null;
        sourceType: string;
        model: string;
        contentHash: string;
      }>>`
        SELECT "scheduleId", "templateId", "sourceType", "model", "content_hash" AS "contentHash"
        FROM public."maintenance_embeddings"
      `;
    const currentModel = embeddingModel();
    const bySource = new Map(existing.map((row) => [
      row.sourceType === SOURCE_TYPES.schedule
        ? `${row.sourceType}:${row.scheduleId}`
        : `${row.sourceType}:${row.templateId}`,
      row,
    ]));
    const stale = sources.filter((source) => {
      const key = source.sourceType === SOURCE_TYPES.schedule
        ? `${source.sourceType}:${source.scheduleId}`
        : `${source.sourceType}:${source.templateId}`;
      const indexed = bySource.get(key);
      return !indexed || indexed.model !== currentModel || indexed.contentHash !== embeddingContentHash(source.content);
    }).slice(0, CATCHUP_LIMIT);

    let stored = 0;
    for (let start = 0; start < stale.length; start += CATCHUP_LIMIT) {
      const batch = stale.slice(start, start + CATCHUP_LIMIT);
      const vectors = await this.requestEmbeddings(
        batch.map((source) => source.content),
        'RETRIEVAL_DOCUMENT',
      );
      if (!vectors) return stored;

      const batchStored = await prisma.$transaction(async (tx) => {
        const [lock] = await tx.$queryRaw<Array<{ locked: boolean }>>`
          SELECT pg_try_advisory_xact_lock(hashtextextended('vmms.semantic_index_catchup', 0)) AS locked
        `;
        if (!lock?.locked) return 0;

        const currentSources = await this.loadSources(tx);
        const currentBySource = new Map(currentSources.map((source) => [this.sourceKey(source), source]));
        let saved = 0;
        for (const [index, source] of batch.entries()) {
          const current = currentBySource.get(this.sourceKey(source));
          if (!current || embeddingContentHash(current.content) !== embeddingContentHash(source.content)) continue;
          await this.store(tx, current, vectors[index], currentModel);
          saved += 1;
        }
        return saved;
      }, { timeout: 15_000, maxWait: 5_000 });
      stored += batchStored;
    }

    await prisma.$transaction(async (tx) => {
      const [lock] = await tx.$queryRaw<Array<{ locked: boolean }>>`
        SELECT pg_try_advisory_xact_lock(hashtextextended('vmms.semantic_index_catchup', 0)) AS locked
      `;
      if (lock?.locked) await this.removeOrphanedRows(tx);
    }, { timeout: 15_000, maxWait: 5_000 });
    return stored;
  }

  private sourceKey(source: EmbeddingSource): string {
    return source.sourceType === SOURCE_TYPES.schedule
      ? `${source.sourceType}:${source.scheduleId}`
      : `${source.sourceType}:${source.templateId}`;
  }

  private async loadSources(client: PrismaClient | Prisma.TransactionClient): Promise<EmbeddingSource[]> {
    const [vehicles, schedules, templates] = await Promise.all([
      client.vehicle.findMany({ where: { deletedAt: null }, select: { id: true, plateNumber: true } }),
      client.maintenanceSchedule.findMany({
        where: { deletedAt: null },
        select: {
          id: true, vehicleId: true, title: true, triggerType: true, intervalType: true,
          assignedMechanic: true, status: true, startReferenceDate: true,
        },
      }),
      client.checklistTemplate.findMany({
        where: { deletedAt: null },
        select: {
          id: true, type: true,
          items: { where: { deletedAt: null }, orderBy: { order: 'asc' }, select: { text: true } },
        },
      }),
    ]);
    const vehicleById = new Map(vehicles.map((vehicle) => [vehicle.id, vehicle.plateNumber]));
    const scheduleSources: EmbeddingSource[] = schedules.map((schedule) => ({
      scheduleId: schedule.id,
      templateId: null,
      sourceType: SOURCE_TYPES.schedule,
      content: [
        vehicleById.get(schedule.vehicleId) ?? schedule.vehicleId,
        schedule.title.trim(),
        `Trigger: ${schedule.triggerType}`,
        `Interval: ${schedule.intervalType}`,
        schedule.assignedMechanic ? `Mechanic: ${schedule.assignedMechanic}` : null,
        `Status: ${schedule.status}`,
        schedule.startReferenceDate ? `Due: ${schedule.startReferenceDate.toISOString()}` : null,
      ].filter((part): part is string => Boolean(part)).join(' | '),
    }));
    const templateSources: EmbeddingSource[] = templates.map((template) => ({
      scheduleId: null,
      templateId: template.id,
      sourceType: SOURCE_TYPES.template,
      content: [template.type, ...template.items.map((item) => item.text)]
        .map((part) => part.trim()).filter(Boolean).join('\n'),
    }));
    return [...scheduleSources, ...templateSources].filter((source) => source.content.length > 0);
  }

  private async store(
    tx: Prisma.TransactionClient,
    source: EmbeddingSource,
    vector: number[],
    model: string,
  ): Promise<void> {
    const literal = vectorLiteral(vector, true);
    const hash = embeddingContentHash(source.content);
    if (source.sourceType === SOURCE_TYPES.schedule) {
      await tx.$executeRaw`
        INSERT INTO public."maintenance_embeddings" ("id", "scheduleId", "templateId", "sourceType", "content", "embedding", "model", "content_hash")
        VALUES (${randomUUID()}::uuid, ${source.scheduleId}::uuid, NULL, ${source.sourceType}, ${source.content}, ${literal}::vector, ${model}, ${hash})
        ON CONFLICT ("scheduleId") WHERE "scheduleId" IS NOT NULL DO UPDATE SET
          "content" = EXCLUDED."content", "embedding" = EXCLUDED."embedding",
          "model" = EXCLUDED."model", "content_hash" = EXCLUDED."content_hash", "createdAt" = now()
      `;
    } else {
      await tx.$executeRaw`
        INSERT INTO public."maintenance_embeddings" ("id", "scheduleId", "templateId", "sourceType", "content", "embedding", "model", "content_hash")
        VALUES (${randomUUID()}::uuid, NULL, ${source.templateId}::uuid, ${source.sourceType}, ${source.content}, ${literal}::vector, ${model}, ${hash})
        ON CONFLICT ("templateId") WHERE "templateId" IS NOT NULL DO UPDATE SET
          "content" = EXCLUDED."content", "embedding" = EXCLUDED."embedding",
          "model" = EXCLUDED."model", "content_hash" = EXCLUDED."content_hash", "createdAt" = now()
      `;
    }
  }

  private async removeOrphanedRows(
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    await tx.$executeRaw`
      DELETE FROM public."maintenance_embeddings" e
      WHERE (e."sourceType" = ${SOURCE_TYPES.schedule} AND NOT EXISTS (
        SELECT 1 FROM maintenance_schedules s WHERE s.id = e."scheduleId" AND s.deleted_at IS NULL
      )) OR (e."sourceType" = ${SOURCE_TYPES.template} AND NOT EXISTS (
        SELECT 1 FROM checklist_templates t WHERE t.id = e."templateId" AND t.deleted_at IS NULL
      ))
    `;
  }

  async findSimilarScheduleIds(query: string, limit: number): Promise<string[]> {
    const prisma = this.prisma;
    const normalized = query.trim();
    if (!prisma || !normalized || !this.configured || !(await this.hasVectorExtension())) return [];
    const queryVector = await this.queryEmbedding(normalized);
    if (!queryVector) return [];
    const vector = vectorLiteral(queryVector, true);
    const take = Math.min(Math.max(limit * 4, 12), 100);
    const [scheduleSources, templateSources] = await Promise.all([
      prisma.$queryRaw<SearchSource[]>`
        SELECT "scheduleId" AS id, "scheduleId", "templateId", "sourceType",
          (1 - ("embedding" <=> ${vector}::vector))::float8 AS score
        FROM public."maintenance_embeddings"
        WHERE "sourceType" = ${SOURCE_TYPES.schedule} AND "model" = ${embeddingModel()}
          AND 1 - ("embedding" <=> ${vector}::vector) >= ${SEARCH_SIMILARITY_FLOOR}
        ORDER BY "embedding" <=> ${vector}::vector LIMIT ${take}
      `,
      prisma.$queryRaw<SearchSource[]>`
        SELECT "templateId" AS id, "scheduleId", "templateId", "sourceType",
          (1 - ("embedding" <=> ${vector}::vector))::float8 AS score
        FROM public."maintenance_embeddings"
        WHERE "sourceType" = ${SOURCE_TYPES.template} AND "model" = ${embeddingModel()}
          AND 1 - ("embedding" <=> ${vector}::vector) >= ${SEARCH_SIMILARITY_FLOOR}
        ORDER BY "embedding" <=> ${vector}::vector LIMIT ${take}
      `,
    ]);
    const templateScores = new Map(templateSources.flatMap((source) => source.templateId ? [[source.templateId, source.score] as const] : []));
    const scheduleScores = new Map(scheduleSources.flatMap((source) => source.scheduleId ? [[source.scheduleId, source.score] as const] : []));
    if (templateScores.size) {
      const related = await prisma.maintenanceSchedule.findMany({
        where: { deletedAt: null, checklistTemplateId: { in: [...templateScores.keys()] } },
        select: { id: true, checklistTemplateId: true },
      });
      for (const schedule of related) {
        if (!schedule.checklistTemplateId) continue;
        const score = templateScores.get(schedule.checklistTemplateId) ?? 0;
        scheduleScores.set(schedule.id, Math.max(scheduleScores.get(schedule.id) ?? 0, score));
      }
    }
    return [...scheduleScores.entries()]
      .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
      .slice(0, limit)
      .map(([id]) => id);
  }
}
