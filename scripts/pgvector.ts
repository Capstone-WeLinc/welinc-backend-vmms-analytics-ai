import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import {
  embeddingContentHash,
  embeddingModel,
  generateEmbeddings,
  vectorLiteral,
  type EmbeddingTask,
} from '../src/analytics/gemini-embeddings';

export { EMBEDDING_DIMENSIONS, embeddingContentHash, embeddingModel, generateEmbeddings, vectorLiteral } from '../src/analytics/gemini-embeddings';
export type { EmbeddingTask } from '../src/analytics/gemini-embeddings';

export const SOURCE_TYPES = {
  schedule: 'MAINTENANCE_SCHEDULE',
  template: 'CHECKLIST_TEMPLATE',
} as const;
export interface EmbeddingSource {
  scheduleId: string | null;
  templateId: string | null;
  sourceType: (typeof SOURCE_TYPES)[keyof typeof SOURCE_TYPES];
  content: string;
}

export async function enablePgvector(prisma: PrismaClient): Promise<{ hasVectorExtension: boolean }> {
  const result = await prisma.$queryRaw<Array<{ present: boolean }>>`
    SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') AS present
  `;

  return { hasVectorExtension: result[0]?.present === true };
}

export async function replaceEmbeddings(
  prisma: PrismaClient,
  sources: readonly EmbeddingSource[],
  embeddings: readonly number[][],
): Promise<void> {
  if (sources.length !== embeddings.length) {
    throw new Error('Embedding source and vector counts do not match.');
  }

  let hasVectorExtension = true;
  try {
    const colInfo = await prisma.$queryRaw<Array<{ data_type: string }>>`
      SELECT data_type FROM information_schema.columns
      WHERE table_name = 'maintenance_embeddings' AND column_name = 'embedding'
    `;
    if (colInfo[0]?.data_type === 'jsonb') {
      hasVectorExtension = false;
    }
  } catch {
    hasVectorExtension = false;
  }

  const castType = hasVectorExtension ? '::vector' : '::jsonb';
  const model = embeddingModel();

  await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('DELETE FROM public."maintenance_embeddings"');
    const batchSize = 50;
    for (let start = 0; start < sources.length; start += batchSize) {
      const sourceBatch = sources.slice(start, start + batchSize);
      const embeddingBatch = embeddings.slice(start, start + batchSize);
      const values: unknown[] = [];
      const rows = sourceBatch.map((source, index) => {
        const offset = values.length;
        values.push(
          randomUUID(),
          source.scheduleId,
          source.templateId,
          source.sourceType,
          source.content,
          vectorLiteral(embeddingBatch[index], hasVectorExtension),
          model,
          embeddingContentHash(source.content),
        );
        return `($${offset + 1}::uuid, $${offset + 2}::uuid, $${offset + 3}::uuid, $${offset + 4}, $${offset + 5}, $${offset + 6}${castType}, $${offset + 7}, $${offset + 8})`;
      });
      await tx.$executeRawUnsafe(
        `INSERT INTO public."maintenance_embeddings" ("id", "scheduleId", "templateId", "sourceType", "content", "embedding", "model", "content_hash") VALUES ${rows.join(', ')}`,
        ...values,
      );
    }
  });
}

export async function embeddingCount(prisma: PrismaClient): Promise<number> {
  const rows = await prisma.$queryRaw<Array<{ count: bigint }>>`
    SELECT COUNT(*)::bigint AS count FROM public."maintenance_embeddings"
  `;
  return Number(rows[0]?.count ?? 0);
}
