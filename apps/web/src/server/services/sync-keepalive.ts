/**
 * Sincronização de reserva disparada pelo próprio uso do sistema (Fase 16).
 *
 * O agendador externo (GitHub Actions a cada 20 min) não é garantido: a plataforma atrasa ou pula
 * execuções e depende de segredos do repositório. Para o intervalo de 20 minutos valer na prática,
 * qualquer requisição autenticada ao resumo de sincronização (feita pelo cabeçalho a cada minuto por
 * quem está usando o sistema) verifica se há fonte vencida e, se houver, roda um lote em segundo plano
 * depois de responder (`after()` do Next, mantido vivo pela Vercel), com um bloqueio por organização para
 * não disparar lotes concorrentes.
 */
import { after } from 'next/server';
import { prisma } from '../db.js';
import { currentOrgId, runWithOrg } from '../tenant.js';
import { rateLimit } from '../rate-limit.js';
import { STALE_RUNNING_MS, syncBatch } from './sync.js';

/** Intervalo alvo da sincronização automática. */
export const SYNC_INTERVAL_MS = 20 * 60_000;
/** Orçamento de um lote disparado em segundo plano (precisa caber no maxDuration da rota). */
export const KEEPALIVE_BUDGET_MS = 40_000;

export interface KeepaliveDecision { due: boolean; reason: 'no-sources' | 'recent-run' | 'in-progress' | 'due' }

/** Decide, sem efeitos colaterais, se um lote automático deve rodar agora. Exportada para testes. */
export function decide(input: { dueSources: number; lastScheduledAt: Date | null; inProgress: number; now?: Date }): KeepaliveDecision {
  const now = input.now ?? new Date();
  if (input.dueSources === 0) return { due: false, reason: 'no-sources' };
  if (input.inProgress > 0) return { due: false, reason: 'in-progress' };
  if (input.lastScheduledAt && now.getTime() - input.lastScheduledAt.getTime() < SYNC_INTERVAL_MS) return { due: false, reason: 'recent-run' };
  return { due: true, reason: 'due' };
}

/**
 * Verifica a organização atual e agenda um lote em segundo plano se estiver vencida.
 * Nunca lança: qualquer falha só é registrada no log, para não afetar a resposta da rota.
 */
export async function ensureFreshSync(): Promise<KeepaliveDecision & { scheduled: boolean }> {
  const orgId = currentOrgId();
  const now = new Date();
  try {
    const [dueSources, lastScheduled, inProgress] = await Promise.all([
      prisma.dataSource.count({ where: { deletedAt: null, isActive: true, syncEnabled: true, entity: { isActive: true, deletedAt: null }, OR: [{ lastSyncAt: null }, { lastSyncAt: { lt: new Date(now.getTime() - SYNC_INTERVAL_MS) } }] } }),
      prisma.syncRun.findFirst({ where: { trigger: 'SCHEDULED' }, orderBy: { queuedAt: 'desc' }, select: { queuedAt: true } }),
      prisma.syncRun.count({ where: { status: { in: ['QUEUED', 'RUNNING'] }, queuedAt: { gte: new Date(now.getTime() - STALE_RUNNING_MS) } } }),
    ]);
    const d = decide({ dueSources, lastScheduledAt: lastScheduled?.queuedAt ?? null, inProgress, now });
    if (!d.due) return { ...d, scheduled: false };
    // bloqueio compartilhado entre instâncias: no máximo um disparo por organização a cada intervalo
    try { await rateLimit(`sync-auto:${orgId}`, { limit: 1, windowMs: SYNC_INTERVAL_MS }); }
    catch { return { ...d, scheduled: false }; }
    after(async () => {
      try {
        const r = await runWithOrg(orgId, () => syncBatch({ trigger: 'SCHEDULED', budgetMs: KEEPALIVE_BUDGET_MS }));
        console.info('[sync] lote automático (reserva) concluído', { orgId, processed: r.processed, failed: r.failed, remaining: r.remaining });
      } catch (e) { console.error('[sync] lote automático (reserva) falhou', e); }
    });
    return { ...d, scheduled: true };
  } catch (e) {
    console.error('[sync] verificação de reserva falhou', e);
    return { due: false, reason: 'no-sources', scheduled: false };
  }
}
