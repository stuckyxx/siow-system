import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ASSESI_API_FUNCTION_URL, assesiPortalToken, competenceOf, fetchApiDocument, fetchApiSnapshot, isAssesiApiDocument, mapContract, mapSnapshot, parseAssesiInvoiceUrl, type ApiPortal } from './api.js';

const TOKEN = '556f7329a05d7798eda1c72cc11e5769894c2b47a345a766';
const URL_OK = `https://assesi.com/portal/${TOKEN}`;
const fixture = JSON.parse(readFileSync(new URL('./__fixtures__/api_portal_pm_esperantinopolis.json', import.meta.url), 'utf8')) as ApiPortal;

describe('assesi api — reconhecimento da URL', () => {
  it('extrai o token do novo portal', () => {
    expect(assesiPortalToken(URL_OK)).toBe(TOKEN);
    expect(assesiPortalToken(`https://www.assesi.com/portal/${TOKEN}/`)).toBe(TOKEN);
  });
  it('não confunde com o portal antigo nem com outros sites', () => {
    expect(assesiPortalToken('https://www.assesi.com.br/adm_faturas/index.php?e=522484&t=1')).toBeNull();
    expect(assesiPortalToken(`https://exemplo.com/portal/${TOKEN}`)).toBeNull();
    expect(assesiPortalToken('https://assesi.com/portal/abc')).toBeNull();
  });
});

describe('assesi api — competência', () => {
  it('ano vem da emissão; dezembro emitido em janeiro é do ano anterior', () => {
    expect(competenceOf('11', '2026-11-24')).toEqual({ month: 11, year: 2026 });
    expect(competenceOf('12', '2026-01-10')).toEqual({ month: 12, year: 2025 });
    expect(competenceOf('01', '2026-02-05')).toEqual({ month: 1, year: 2026 });
    expect(competenceOf(null, '2026-02-05')).toBeNull(); expect(competenceOf('13', '2026-02-05')).toBeNull();
  });
});

describe('assesi api — mapeamento para o snapshot', () => {
  const snap = mapSnapshot(fixture, URL_OK, TOKEN, new Map([[fixture.certidoes![0]!.id, 'https://exemplo/cert.pdf']]));
  it('entidade e contratos (número + aditivo, vigência, código externo = id da API)', () => {
    expect(snap.entity.name).toBe('PREFEITURA MUNICIPAL DE ESPERANTINÓPOLIS'); expect(snap.entity.uf).toBe('MA');
    const c = snap.contracts.find((x) => x.number === '3101011/2025')!;
    expect(c.amendmentSequence).toBe(1); expect(c.startDate).toBe('2025-01-31'); expect(c.endDate).toBe('2027-01-30'); expect(c.externalCode).toBe('51dfeb33-595a-4dba-8dcc-d24bcb401041');
    expect(mapContract({ id: 'x', numero_cont: null, instituicao: null, data_inicio: '2022-04-06', data_fim: '2023-04-06', valor: 2100 }).number).toBe('S/N');
  });
  it('notas: paga quando há data de pagamento, pendente sem; PDF só quando tem_pdf; vínculo ao contrato pelo id', () => {
    const paid = snap.invoices.find((i) => i.number === '51689')!; const open = snap.invoices.find((i) => i.number === '243')!;
    expect(paid.status).toBe('PAID'); expect(paid.paidAt).toBe('2026-12-01'); expect(paid.competenceMonth).toBe(11); expect(paid.competenceYear).toBe(2026); expect(paid.amount).toBe(1488.5);
    expect(paid.documents[0]).toMatchObject({ kind: 'INVOICE', url: `${URL_OK}?nota=${paid.externalId}`, method: 'POST' });
    expect(parseAssesiInvoiceUrl(paid.documents[0]!.url)).toEqual({ token: TOKEN, notaId: paid.externalId });
    expect(open.status).toBe('PENDING'); expect(open.paidAt).toBeNull(); expect(open.documents).toHaveLength(0); expect(open.contractExternalCode).toBe('51dfeb33-595a-4dba-8dcc-d24bcb401041');
    expect(snap.invoices.find((i) => i.number === '99999')!.competenceYear).toBe(2025);
    expect(snap.invoiceListComplete).toBe(true);
  });
  it('resumo e certidões', () => {
    expect(snap.summary.pendingCount).toBe(2); expect(snap.summary.paidCount).toBe(4); expect(snap.summary.totalDebt).toBe(2977); expect(snap.summary.lastPaymentAt).toBe('2026-12-01');
    expect(snap.certificates[0]).toMatchObject({ name: 'Certidão Negativa de Débitos Municipais', validUntil: '2027-03-07', url: 'https://exemplo/cert.pdf' });
  });
});

describe('assesi api — chamadas HTTP (fetch simulado)', () => {
  const calls: Array<Record<string, unknown>> = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (u === ASSESI_API_FUNCTION_URL) {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>; calls.push(body);
      if (!body.acao) return new Response(JSON.stringify(fixture), { status: 200, headers: { 'content-type': 'application/json' } });
      if (body.acao === 'certidao') return new Response(JSON.stringify({ url: `https://storage.exemplo/${body.certidao_id}.pdf` }), { status: 200 });
      if (body.acao === 'nota') return new Response(JSON.stringify(body.nota_id === 'sem' ? { error: 'Arquivo da nota indisponível' } : { url: 'https://storage.exemplo/nota.pdf' }), { status: body.nota_id === 'sem' ? 404 : 200 });
    }
    if (u.endsWith('.pdf')) return new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46]), { status: 200, headers: { 'content-type': 'application/pdf' } });
    return new Response('nope', { status: 404 });
  }) as typeof fetch;
  const ctx = { timeoutMs: 5000, userAgent: 'test', fetchImpl };
  it('snapshot completo com URLs das certidões', async () => {
    const snap = await fetchApiSnapshot(URL_OK, TOKEN, ctx);
    expect(snap.invoices).toHaveLength(6); expect(snap.certificates).toHaveLength(3); expect(snap.certificates.every((c) => c.url.startsWith('https://storage.exemplo/'))).toBe(true);
    expect(calls[0]).toEqual({ token: TOKEN }); expect(calls.filter((c) => c.acao === 'certidao')).toHaveLength(3);
  });
  it('documento: só com o link persistido (sem formulário) obtém a URL pela ação e baixa o PDF; indisponível vira erro não repetível', async () => {
    const ref = { kind: 'INVOICE' as const, url: `${URL_OK}?nota=0f0e0d0c-0b0a-4908-8706-050403020100`, method: 'POST' as const, form: { idNota: 'ok' } };
    expect(isAssesiApiDocument(ref)).toBe(true); expect(isAssesiApiDocument({ kind: 'INVOICE', url: 'https://www.assesi.com.br/adm_faturas/x.php', method: 'POST' })).toBe(false);
    const f = await fetchApiDocument(ref, ctx);
    expect(calls.at(-1)).toEqual({ token: TOKEN, acao: 'nota', nota_id: '0f0e0d0c-0b0a-4908-8706-050403020100' });
    expect(f.mimeType).toBe('application/pdf'); expect(f.size).toBe(4); expect(f.fileName).toBe('nota.pdf');
    await expect(fetchApiDocument({ kind: 'INVOICE', url: ASSESI_API_FUNCTION_URL, method: 'POST', form: { token: TOKEN, acao: 'nota', nota_id: 'sem' } }, ctx)).rejects.toThrow(/arquivo da nota indisponível/);
  });
});
