import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Db } from '@dota/db';
import { z } from 'zod';
import { Dl31JournalIntegrityError, readDl31JournalReport, readDl31JournalStatus } from './dl31-journal.js';

const path = '/api/v1/draft-lab/h2-assessment';
const params = z.object({ runId: z.uuid() });
const error = (request: FastifyRequest, code: string, message: string) => ({ error: { code, message, requestId: request.id } });

export function registerDl31Journal(app: FastifyInstance, db: Db) {
  app.get(path, async (request, reply) => {
    const session = request.ownerSession!;
    if (session.role !== 'owner') {
      return reply.code(403).send(error(request, 'OWNER_REQUIRED', 'Проверка H2 доступна владельцу.'));
    }
    return readDl31JournalStatus(db, session.owner.id);
  });

  app.get(path + '/:runId/report', async (request, reply) => {
    const session = request.ownerSession!;
    if (session.role !== 'owner') {
      return reply.code(403).send(error(request, 'OWNER_REQUIRED', 'Отчёт H2 доступен владельцу.'));
    }
    const parsed = params.safeParse(request.params);
    if (!parsed.success) {
      return reply.code(400).send(error(request, 'VALIDATION_ERROR', 'Проверьте идентификатор расчёта.'));
    }
    try {
      const report = await readDl31JournalReport(db, session.owner.id, parsed.data.runId);
      if (report === null) return reply.code(404).send(error(request, 'NOT_FOUND', 'Отчёт H2 не найден.'));
      return reply.type('application/json; charset=utf-8')
        .header('Content-Disposition', 'attachment; filename="draft-lab-h2-dl31.json"').send(report);
    } catch (cause) {
      if (!(cause instanceof Dl31JournalIntegrityError)) throw cause;
      return reply.code(409).send(error(request, 'DL31_REPORT_INTEGRITY', 'Сохранённый отчёт H2 не прошёл проверку целостности.'));
    }
  });
}
