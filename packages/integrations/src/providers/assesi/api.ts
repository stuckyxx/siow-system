/**
 * Novo Portal do Cliente da Assesi (dez/2026): `https://assesi.com/portal/<token de 48 hex>`.
 *
 * A página é uma aplicação JavaScript; os dados vêm de uma função HTTP pública
 * (`POST {FUNCTION_URL}` com `{ token }`), sem chave. Este módulo converte essa resposta
 * em `BillingSnapshot`, o mesmo formato do portal HTML antigo, para que o restante do
 * sistema (sync-core, API, telas) não mude.
 *
 * Ações observadas na aplicação: (sem ação) dados completos · `nota` → { url } do PDF da nota ·
 * `danfse` → dados para renderizar a DANFSe no navegador (sem arquivo) · `certidao` → { url pública do PDF } · `certidao_pdf` → bytes do PDF ·
 * `aditivo` → detalhes do contrato · `relatorio` → recibo/solicitação (sob demanda).
 */
import { ProviderError, type BillingSnapshot, type CertificateSnapshot, type ContractSnapshot, type DocumentRef, type FetchedFile, type InvoiceSnapshot, type ProviderContext } from '../../types.js';
import { httpRequest } from '../../http/client.js';
import { parseContractHeader } from './parser.js';

export const ASSESI_API_FUNCTION_URL = 'https://vqmhbyfnobigaufhxrea.supabase.co/functions/v1/portal-cliente';
const TOKEN_RE = /(?:^|\/)portal\/([0-9a-f]{48})\/?$/;

/** Link público de uma nota no novo portal (o mesmo que a aplicação compartilha): guardado em `Invoice.documentUrl`. */
export function assesiInvoiceUrl(token: string, notaId: string): string { return `https://assesi.com/portal/${token}?nota=${notaId}`; }
/** Decompõe um link de nota do novo portal em { token, notaId } (null quando não é um). */
export function parseAssesiInvoiceUrl(url: string): { token: string; notaId: string } | null {
  const token = assesiPortalToken(url); if (!token) return null;
  try { const notaId = new URL(url).searchParams.get('nota'); return notaId && /^[0-9a-f-]{36}$/i.test(notaId) ? { token, notaId } : null; } catch { return null; }
}

/** Token do novo portal a partir da URL da fonte (null quando não é uma URL desse formato). */
export function assesiPortalToken(url: string): string | null {
  try {
    const u = new URL(url);
    if (!/^(www\.)?assesi\.com(\.br)?$/i.test(u.hostname)) return null;
    return TOKEN_RE.exec(u.pathname)?.[1] ?? null;
  } catch {
    return null;
  }
}

// ---- formato da resposta (somente os campos usados) ----
export interface ApiContrato { id: string; numero_cont: string | null; instituicao: string | null; data_inicio: string | null; data_fim: string | null; valor: number | null }
export interface ApiNota { id: string; numero: string | null; nfse_numero: string | null; competencia: string | null; data_emissao: string | null; data_pagamento: string | null; valor: number | null; valor_creditado: number | null; status: string | number | null; status_pagamento: string | null; contrato_id: string | null; tem_pdf: boolean; tem_danfse: boolean }
export interface ApiCertidao { id: string; orgao: string | null; data_emissao: string | null; data_validade: string | null; tipo: string | null; nome_reduzido: string | null }
export interface ApiPortal { organizacao?: string; cliente?: { nome?: string | null; cnpj?: string | null; uf?: string | null }; contratos?: ApiContrato[]; notas?: ApiNota[]; certidoes?: ApiCertidao[]; error?: string }

const isoDate = (v: string | null | undefined): string | null => (v && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);

/**
 * Competência: a API só informa o mês ("01".."12"); o ano vem da emissão. Nota de dezembro
 * emitida em janeiro (ou fevereiro) pertence ao ano anterior.
 */
export function competenceOf(competencia: string | null, dataEmissao: string | null): { month: number; year: number } | null {
  const month = Number(competencia);
  const issue = isoDate(dataEmissao);
  if (!month || month < 1 || month > 12 || !issue) return null;
  let year = Number(issue.slice(0, 4));
  const issueMonth = Number(issue.slice(5, 7));
  if (month > issueMonth + 1) year -= 1;
  return { month, year };
}

export function mapContract(c: ApiContrato): ContractSnapshot {
  const label = (c.numero_cont ?? '').trim() || 'S/N';
  const parsed = parseContractHeader(`CONTRATO: ${label}`, c.id);
  return { ...parsed, startDate: isoDate(c.data_inicio), endDate: isoDate(c.data_fim), rawHeader: `CONTRATO: ${label}${c.data_inicio ? ` - ${brDate(c.data_inicio)} à ${brDate(c.data_fim)}` : ''}` };
}
const brDate = (v: string | null): string => { const d = isoDate(v); return d ? `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}` : ''; };

export function mapInvoice(n: ApiNota, token: string, warnings: string[]): InvoiceSnapshot | null {
  const number = (n.numero ?? n.nfse_numero ?? '').trim();
  const comp = competenceOf(n.competencia, n.data_emissao);
  if (!number || !comp) { warnings.push(`Nota ignorada (sem número ou competência): id ${n.id}`); return null; }
  const paidAt = isoDate(n.data_pagamento);
  const status = paidAt ? 'PAID' : 'PENDING';
  // Só a URL é persistida (Invoice.documentUrl); por isso o link carrega token e id da nota e é refeito em fetchApiDocument.
  const documents: DocumentRef[] = n.tem_pdf ? [{ kind: 'INVOICE', url: assesiInvoiceUrl(token, n.id), method: 'POST', form: { token, acao: 'nota', nota_id: n.id } }] : [];
  return {
    number, externalId: n.id, contractExternalCode: n.contrato_id,
    competenceMonth: comp.month, competenceYear: comp.year,
    amount: Number(n.valor ?? 0), issueDate: isoDate(n.data_emissao), status, statusRaw: `status=${String(n.status)} pagamento=${n.data_pagamento ?? '-'}`,
    paidAt, description: null, documents,
    raw: { id: n.id, nfse_numero: n.nfse_numero, valor_creditado: n.valor_creditado, status: n.status, status_pagamento: n.status_pagamento, tem_danfse: n.tem_danfse },
  };
}

export function mapSnapshot(data: ApiPortal, sourceUrl: string, token: string, certificateUrls: Map<string, string>): BillingSnapshot {
  const warnings: string[] = [];
  const contratos = data.contratos ?? []; const notas = data.notas ?? []; const certidoes = data.certidoes ?? [];
  const institution = contratos.find((c) => c.instituicao)?.instituicao ?? null;
  const invoices = notas.map((n) => mapInvoice(n, token, warnings)).filter((x): x is InvoiceSnapshot => Boolean(x));
  const paid = invoices.filter((i) => i.status === 'PAID'); const pending = invoices.filter((i) => i.status === 'PENDING');
  const certificates: CertificateSnapshot[] = certidoes.filter((c) => c.tipo).map((c) => ({ name: c.tipo!.trim(), externalId: c.id, url: certificateUrls.get(c.id) ?? `${ASSESI_API_FUNCTION_URL}#certidao=${c.id}`, validUntil: isoDate(c.data_validade), issuedAt: isoDate(c.data_emissao) }));
  const lastPayment = paid.map((i) => i.paidAt!).sort().at(-1) ?? null;
  return {
    provider: 'ASSESI_PORTAL', sourceUrl, fetchedAt: new Date().toISOString(),
    entity: { name: institution ?? data.cliente?.nome ?? null, shortName: null, uf: data.cliente?.uf ?? null, externalCode: null, externalType: null, logoUrl: null },
    contracts: contratos.map(mapContract),
    invoices, certificates, certificatesUpdatedAt: certidoes.map((c) => isoDate(c.data_emissao)).filter(Boolean).sort().at(-1) ?? null,
    summary: { totalDebt: round2(pending.reduce((a, i) => a + i.amount, 0)), pendingCount: pending.length, paidCount: paid.length, totalPaid: round2(paid.reduce((a, i) => a + i.amount, 0)), lastPaymentAt: lastPayment, statusText: pending.length ? `${pending.length} nota(s) em aberto` : 'Em Dia' },
    invoiceListComplete: true,
    warnings,
  };
}
const round2 = (n: number): number => Math.round(n * 100) / 100;

async function callApi<T>(body: Record<string, unknown>, ctx: ProviderContext): Promise<{ status: number; json: T | null }> {
  try {
    const res = await httpRequest(ASSESI_API_FUNCTION_URL, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, timeoutMs: ctx.timeoutMs, userAgent: ctx.userAgent, fetchImpl: ctx.fetchImpl });
    let json: T | null = null;
    try { json = JSON.parse(res.text()) as T; } catch { json = null; }
    return { status: res.status, json };
  } catch (err) {
    // A API responde 4xx com { error } (link revogado, arquivo indisponível): erro definitivo, sem nova tentativa.
    const status = err instanceof ProviderError ? err.statusCode : undefined;
    if (status && status >= 400 && status < 500) {
      const what = body.acao === 'nota' || body.acao === 'relatorio' ? 'arquivo da nota indisponível' : body.acao === 'certidao' || body.acao === 'certidao_pdf' ? 'certidão indisponível' : 'link inválido ou revogado';
      throw new ProviderError(`Portal da Assesi: ${what} (HTTP ${status})`, false, status, { cause: err });
    }
    throw err;
  }
}

/** Dados completos do portal + URLs públicas das certidões. */
export async function fetchApiSnapshot(sourceUrl: string, token: string, ctx: ProviderContext): Promise<BillingSnapshot> {
  const { status, json } = await callApi<ApiPortal>({ token }, ctx);
  if (!json || json.error || !Array.isArray(json.notas)) throw new ProviderError(json?.error ? `Portal da Assesi: ${json.error}` : 'Conteúdo inesperado: a resposta do portal da Assesi não tem a lista de notas', false, status);
  const certificateUrls = new Map<string, string>();
  const certs = json.certidoes ?? [];
  // URLs das certidões (públicas e estáveis) em paralelo limitado; falha individual vira aviso.
  const queue = [...certs]; const failures: string[] = [];
  await Promise.all(Array.from({ length: Math.min(4, queue.length || 1) }, async () => {
    for (let c = queue.shift(); c; c = queue.shift()) {
      try { const r = await callApi<{ url?: string; error?: string }>({ token, acao: 'certidao', certidao_id: c.id }, ctx); if (r.json?.url) certificateUrls.set(c.id, r.json.url); else failures.push(c.tipo ?? c.id); }
      catch { failures.push(c.tipo ?? c.id); }
    }
  }));
  const snapshot = mapSnapshot(json, sourceUrl, token, certificateUrls);
  if (failures.length) snapshot.warnings.push(`Certidões sem arquivo disponível: ${failures.join(', ')}`);
  snapshot.certificates = snapshot.certificates.filter((c) => certificateUrls.has(c.externalId!));
  return snapshot;
}

/** A referência é do novo portal? (link de nota `…/portal/<token>?nota=<id>` ou chamada direta à função). */
export function isAssesiApiDocument(ref: DocumentRef): boolean { return ref.url === ASSESI_API_FUNCTION_URL || parseAssesiInvoiceUrl(ref.url) !== null; }

/** Documento referenciado por ação da API: obtém a URL do arquivo e baixa. */
export async function fetchApiDocument(ref: DocumentRef, ctx: ProviderContext): Promise<FetchedFile> {
  const link = parseAssesiInvoiceUrl(ref.url);
  const form: Record<string, unknown> = link ? { token: link.token, acao: ref.kind === 'RECEIPT' ? 'relatorio' : 'nota', nota_id: link.notaId, ...(ref.kind === 'RECEIPT' ? { documento: 'recibo', validacao: true } : {}) } : (ref.form ?? {});
  const { status, json } = await callApi<{ url?: string; error?: string }>(form, ctx);
  if (!json?.url) throw new ProviderError(json?.error ? `Portal da Assesi: ${json.error}` : 'Portal da Assesi não devolveu a URL do documento', false, status);
  const file = await httpRequest(json.url, { timeoutMs: ctx.timeoutMs, userAgent: ctx.userAgent, fetchImpl: ctx.fetchImpl });
  const mimeType = (file.headers.get('content-type') ?? 'application/pdf').split(';')[0]!.trim();
  if (file.buffer.length === 0) throw new ProviderError('Documento vazio devolvido pelo portal da Assesi', false, file.status);
  const fileName = /\/([^/?#]+\.pdf)(?:[?#]|$)/i.exec(json.url)?.[1] ?? null;
  return { buffer: file.buffer, mimeType, fileName, size: file.buffer.length };
}
