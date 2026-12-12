import type { FastifyInstance } from 'fastify';
import { checkDatabaseConnection } from '@dota/db';

export function registerReadiness(app: FastifyInstance, connectionString: string) {
  let inFlight: Promise<boolean> | undefined;
  let previous: boolean | undefined;

  app.get('/ready', { exposeHeadRoute: false }, async (request, reply) => {
    inFlight ??= checkDatabaseConnection(connectionString).finally(() => { inFlight = undefined; });
    const ready = await inFlight;
    if (ready && previous === false) {
      request.log.info({ event: 'database_readiness_recovered', request_id: request.id });
    } else if (!ready && previous !== false) {
      request.log.warn({ event: 'database_readiness_failed', request_id: request.id });
    }
    previous = ready;
    return reply.header('Cache-Control', 'no-store').code(ready ? 200 : 503)
      .send({ status: ready ? 'ready' : 'unavailable' });
  });
}
