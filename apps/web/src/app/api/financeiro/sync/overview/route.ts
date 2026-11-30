import { route } from '@/server/http';
import { overview } from '@/server/services/sync';
import { ensureFreshSync } from '@/server/services/sync-keepalive';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
/** A verificação de reserva pode agendar um lote em segundo plano após a resposta (after()). */
export const maxDuration = 60;

/**
 * GET /api/financeiro/sync/overview — fontes, execuções das últimas 24h, em andamento e agenda do cron.
 * Também serve de batimento da sincronização de reserva: se houver fonte vencida há mais de 20 min e
 * nenhum lote em andamento, um lote roda em segundo plano (ver services/sync-keepalive.ts).
 */
export const GET = route(['sync.read'], async () => {
  const keepalive = await ensureFreshSync();
  return { ...(await overview()), keepalive };
});
