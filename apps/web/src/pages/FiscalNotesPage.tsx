/**
 * Módulo Notas Fiscais — listagem NFC-e / NF-e, filtros combináveis, impressões e detalhe.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { CrudSearchFilterLeading } from '../components/CrudSearchFilterLeading';
import { CrudToolbar } from '../components/CrudToolbar';
import { FormModalBackdrop } from '../components/FormModalBackdrop';
import { NumericInput } from '../components/NumericInput';
import { ListPagination, LIST_PAGE_SIZE } from '../components/ListPagination';
import { ModuleReportsModal } from '../components/ModuleReportsModal';
import { ReportPrintSticker } from '../components/ReportPrintSticker';
import {
  RecordViewModal,
  RecordViewSections,
  type RecordViewSection,
} from '../components/RecordViewModal';
import { api, apiDownload } from '../lib/api';
import { formatBRL, formatDate } from '../lib/format';
import { trimFilterPeriod, validateFilterPeriodRange } from '../lib/list-filters';
import { matchesListSearch } from '../lib/list-search';
import { fiscalNoteNumberLabel } from '../lib/fiscal-note-number';
import {
  canEditFiscalNoteSaleContent,
  FiscalNoteSaleEditor,
} from '../components/FiscalNoteSaleEditor';
import { queueSaleReceiptAutoPrint } from '../lib/sale-receipt-print';

type FiscalKind = 'NFC_E' | 'NF_E';
type TabKind = FiscalKind | 'SALES';

type SalePendingRow = {
  id: string;
  number: number;
  status: string;
  total: string;
  createdAt: string;
  customer: { name: string } | null;
  fiscalDocument: { id: string; kind: string; status: string } | null;
};

type FiscalDocRow = {
  id: string;
  saleId: string;
  kind: TabKind;
  status: string;
  accessKey: string | null;
  serie?: number | null;
  nNF?: number | null;
  protocol: string | null;
  tpEmis: number;
  xmlPath?: string | null;
  lastError: string | null;
  createdAt: string;
  sale: {
    id: string;
    number: number;
    total: string;
    createdAt: string;
    customerId: string | null;
    customer: { id: string; name: string; document: string | null; segment: string | null } | null;
  };
};

type FiscalDocDetail = FiscalDocRow & {
  sale: FiscalDocRow['sale'] & {
    customerId?: string | null;
    items?: Array<{
      variantId: string;
      quantity: string;
      unitPrice: string;
      totalLine?: string;
      variant?: { sku?: string; product?: { id?: string; name?: string } };
    }>;
    payments?: unknown[];
  };
};

type ListResponse = { total: number; take: number; skip: number; items: FiscalDocRow[] };

type CustomerOpt = { id: string; name: string; segment: string | null };
type CategoryOpt = { id: string; name: string };
type ProductOpt = { id: string; name: string };

type Filters = {
  dateFrom: string;
  dateTo: string;
  controlMin: string;
  controlMax: string;
  noteMin: string;
  noteMax: string;
  customerId: string;
  customerSegment: string;
  authorized: boolean;
  contingency: boolean;
};

const EMPTY_FILTERS: Filters = {
  dateFrom: '',
  dateTo: '',
  controlMin: '',
  controlMax: '',
  noteMin: '',
  noteMax: '',
  customerId: '',
  customerSegment: '',
  authorized: false,
  contingency: false,
};

function statusLabel(s: string): string {
  switch (s) {
    case 'AUTHORIZED':
      return 'Autorizada';
    case 'CONTINGENCY':
      return 'Contingência';
    case 'QUEUED':
      return 'Na fila';
    case 'BUILDING_XML':
      return 'Gerando XML';
    case 'DRAFT':
      return 'Rascunho';
    case 'SENT':
      return 'Enviada';
    case 'REJECTED':
      return 'Rejeitada';
    case 'ERROR':
      return 'Erro';
    case 'CANCELLED':
      return 'Cancelada';
    default:
      return s;
  }
}

function canSendFiscalNote(status: string): boolean {
  return !['AUTHORIZED', 'CANCELLED'].includes(status);
}

type BatchSendResult = {
  total: number;
  processedNow: number;
  queuedForWorker: number;
  authorized: number;
  failed: number;
};

function summarizeBatch(r: BatchSendResult): string {
  const parts = [
    `${r.authorized} autorizada(s)`,
    r.failed ? `${r.failed} com erro` : null,
    r.queuedForWorker ? `${r.queuedForWorker} na fila do worker` : null,
  ].filter(Boolean);
  return `Envio: ${r.total} nota(s) · ${parts.join(' · ')}.`;
}

function statusClass(s: string): string {
  switch (s) {
    case 'AUTHORIZED':
      return 'badge badge-success';
    case 'CONTINGENCY':
      return 'badge badge-warn';
    case 'REJECTED':
    case 'ERROR':
      return 'badge badge-danger';
    case 'CANCELLED':
      return 'badge badge-muted';
    default:
      return 'badge';
  }
}

function tabFromSearch(raw: string | null): TabKind {
  if (raw === 'NF_E') return 'NF_E';
  if (raw === 'VENDAS') return 'SALES';
  return 'NFC_E';
}

function tabToSearch(tab: TabKind): string {
  if (tab === 'NF_E') return 'NF_E';
  if (tab === 'SALES') return 'VENDAS';
  return 'NFC_E';
}

function buildQuery(kind: FiscalKind, f: Filters, page: number, search: string): string {
  const p = new URLSearchParams();
  p.set('kind', kind);
  p.set('take', String(LIST_PAGE_SIZE));
  p.set('skip', String((page - 1) * LIST_PAGE_SIZE));
  if (f.dateFrom) p.set('dateFrom', f.dateFrom);
  if (f.dateTo) p.set('dateTo', f.dateTo);
  if (f.controlMin.trim()) p.set('controlMin', f.controlMin.trim());
  if (f.controlMax.trim()) p.set('controlMax', f.controlMax.trim());
  if (f.noteMin.trim()) p.set('noteMin', f.noteMin.trim());
  if (f.noteMax.trim()) p.set('noteMax', f.noteMax.trim());
  if (search.trim()) p.set('q', search.trim());
  if (f.customerId) p.set('customerId', f.customerId);
  if (f.customerSegment.trim()) p.set('customerSegment', f.customerSegment.trim());
  if (f.authorized) p.set('authorized', '1');
  if (f.contingency) p.set('contingency', '1');
  return p.toString();
}

export function FiscalNotesPage() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const [tab, setTab] = useState<TabKind>(() => tabFromSearch(searchParams.get('tab')));
  const [exportOpen, setExportOpen] = useState(false);
  const [exportForm, setExportForm] = useState({
    controlMin: '',
    controlMax: '',
    dateFrom: '',
    dateTo: '',
    accessKey: '',
  });
  const [exportErr, setExportErr] = useState<string | null>(null);
  const [exportBusy, setExportBusy] = useState(false);
  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS);
  const [applied, setApplied] = useState<Filters>(EMPTY_FILTERS);
  const [page, setPage] = useState(1);
  const [reportsOpen, setReportsOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [filterErr, setFilterErr] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [draftSearch, setDraftSearch] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [viewId, setViewId] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [checkedIds, setCheckedIds] = useState<string[]>([]);
  const [sendingId, setSendingId] = useState<string | null>(null);

  const fiscalTab = tab === 'SALES' ? 'NFC_E' : tab;
  const qs = useMemo(
    () => buildQuery(fiscalTab, applied, page, appliedSearch),
    [fiscalTab, applied, page, appliedSearch],
  );

  const company = useQuery({
    queryKey: ['company', 'fiscal-notes'],
    queryFn: () =>
      api<{ pdvDocumentMode?: 'NON_FISCAL_RECEIPT' | 'ELECTRONIC_FISCAL_PLANNED' }>('/company'),
  });
  const showVendasTab = company.data?.pdvDocumentMode === 'NON_FISCAL_RECEIPT';

  const salesQs = useMemo(() => {
    const p = new URLSearchParams();
    if (applied.dateFrom) p.set('from', applied.dateFrom);
    if (applied.dateTo) p.set('to', applied.dateTo);
    return p.toString();
  }, [applied.dateFrom, applied.dateTo]);

  const list = useQuery({
    queryKey: ['fiscal', 'documents', qs],
    queryFn: () => api<ListResponse>(`/fiscal/documents?${qs}`),
    enabled: tab !== 'SALES',
  });

  const salesPending = useQuery({
    queryKey: ['sales', 'fiscal-pending', salesQs],
    queryFn: () => api<SalePendingRow[]>(`/sales${salesQs ? `?${salesQs}` : ''}`),
    enabled: tab === 'SALES' && showVendasTab,
  });

  const customers = useQuery({
    queryKey: ['customers', 'fiscal-notes'],
    queryFn: () => api<CustomerOpt[]>('/customers'),
  });

  const categories = useQuery({
    queryKey: ['categories'],
    queryFn: () => api<CategoryOpt[]>('/categories'),
  });

  const products = useQuery({
    queryKey: ['products', 'names'],
    queryFn: () => api<Array<{ id: string; name: string }>>('/products?view=names'),
  });

  const detail = useQuery({
    queryKey: ['fiscal', 'documents', viewId ?? openId],
    queryFn: () => api<FiscalDocDetail>(`/fiscal/documents/${viewId ?? openId}`),
    enabled: Boolean(viewId || openId),
  });

  const sendContingency = useMutation({
    mutationFn: (id: string) =>
      api<FiscalDocRow>(`/fiscal/documents/${id}/send-contingency`, { method: 'POST', json: {} }),
    onSuccess: (data) => {
      qc.invalidateQueries({ queryKey: ['fiscal', 'documents'] });
      qc.invalidateQueries({ queryKey: ['sales'] });
      if (data.status === 'AUTHORIZED') {
        window.alert(`${data.kind === 'NF_E' ? 'NF-e' : 'NFC-e'} autorizada pela SEFAZ.`);
        return;
      }
      if (data.lastError?.trim()) window.alert(data.lastError.trim());
    },
    onError: (err: Error) => window.alert(err.message),
  });

  const sendBatch = useMutation({
    mutationFn: (body: {
      ids?: string[];
      contingencyOnly?: boolean;
      kind: FiscalKind;
      dateFrom?: string;
      dateTo?: string;
      controlMin?: number;
      controlMax?: number;
    }) => api<BatchSendResult>('/fiscal/documents/send-batch', { method: 'POST', json: body }),
    onSuccess: (data) => {
      qc.invalidateQueries({ queryKey: ['fiscal', 'documents'] });
      qc.invalidateQueries({ queryKey: ['sales'] });
      setCheckedIds([]);
      window.alert(summarizeBatch(data));
    },
    onError: (err: Error) => window.alert(err.message),
  });

  const cancelDoc = useMutation({
    mutationFn: ({ id, xJust }: { id: string; xJust: string }) =>
      api(`/fiscal/documents/${id}/cancel`, {
        method: 'POST',
        json: { xJust },
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['fiscal', 'documents'] });
      setViewId(null);
      setOpenId(null);
    },
  });

  const inutilizar = useMutation({
    mutationFn: (body: {
      kind: FiscalKind;
      serie: number;
      nNFIni: number;
      nNFFin: number;
      xJust: string;
    }) => api('/fiscal/documents/inutilizar', { method: 'POST', json: body }),
  });

  const emitFromSale = useMutation({
    mutationFn: ({ saleId, kind }: { saleId: string; kind: FiscalKind }) =>
      api('/fiscal/documents/queue', { method: 'POST', json: { saleId, kind } }),
    onSuccess: (_data, vars) => {
      qc.invalidateQueries({ queryKey: ['sales'] });
      qc.invalidateQueries({ queryKey: ['fiscal', 'documents'] });
      switchTab(vars.kind);
    },
    onError: (err: Error) => window.alert(err.message),
  });

  const sendNow = useMutation({
    mutationFn: (id: string) => {
      setSendingId(id);
      return api<FiscalDocRow>(`/fiscal/documents/${id}/send`, { method: 'POST', json: {} });
    },
    onSettled: () => setSendingId(null),
    onSuccess: (data) => {
      qc.invalidateQueries({ queryKey: ['fiscal', 'documents'] });
      qc.invalidateQueries({ queryKey: ['sales'] });
      if (data.status === 'AUTHORIZED') {
        window.alert(
          `${data.kind === 'NF_E' ? 'NF-e' : 'NFC-e'} autorizada pela SEFAZ` +
            (data.protocol ? ` (prot. ${data.protocol}).` : '.'),
        );
        return;
      }
      if (data.status === 'CONTINGENCY') {
        window.alert('A SEFAZ não autorizou agora — a nota ficou em contingência.');
        return;
      }
      if (data.lastError?.trim()) {
        window.alert(data.lastError.trim());
      }
    },
    onError: (err: Error) => window.alert(err.message),
  });

  /** Mesma janela: nova janela no Desktop abre sem a sessão do login, e o navegador bloqueia pop-up após await. */
  function openDanfe(docId: string) {
    setOpenId(null);
    setViewId(null);
    navigate(`/notas-fiscais/danfe/${encodeURIComponent(docId)}`);
  }

  const emitDoc = useMutation({
    mutationFn: async (row: FiscalDocRow) => {
      if (row.status === 'AUTHORIZED') return row;
      if (row.status === 'DRAFT' || row.status === 'REJECTED' || row.status === 'ERROR') {
        return api<FiscalDocRow>(`/fiscal/documents/${row.id}/send`, {
          method: 'POST',
          json: {},
        });
      }
      return api<FiscalDocRow>('/fiscal/documents/queue', {
        method: 'POST',
        json: { saleId: row.saleId, kind: row.kind },
      });
    },
    onSuccess: (data, row) => {
      qc.invalidateQueries({ queryKey: ['fiscal', 'documents'] });
      const res = data as Partial<FiscalDocRow> | undefined;
      if ((res?.status === 'REJECTED' || res?.status === 'ERROR') && res.lastError?.trim()) {
        window.alert(res.lastError.trim());
        return;
      }
      openDanfe(row.id);
    },
    onError: (err: Error) => window.alert(err.message),
  });

  const deleteUnsent = useMutation({
    mutationFn: (id: string) =>
      api(`/fiscal/documents/${id}/delete-unsent`, { method: 'POST', json: {} }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['fiscal', 'documents'] });
      setSelectedId(null);
    },
  });

  const cceDoc = useMutation({
    mutationFn: ({ id, text }: { id: string; text: string }) =>
      api(`/fiscal/documents/${id}/cce`, { method: 'POST', json: { text } }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['fiscal', 'documents'] });
      window.alert('Carta de correção registrada.');
    },
  });

  const consultDoc = useMutation({
    mutationFn: (id: string) =>
      api<{ status: string; hint: string; accessKey: string | null; protocol: string | null }>(
        `/fiscal/documents/${id}/consult`,
      ),
  });

  const [inutOpen, setInutOpen] = useState(false);
  const [inutForm, setInutForm] = useState({
    serie: '1',
    nNFIni: '',
    nNFFin: '',
    xJust: '',
  });
  const [inutMsg, setInutMsg] = useState<string | null>(null);

  const segments = useMemo(() => {
    const set = new Set<string>();
    for (const c of customers.data ?? []) {
      if (c.segment?.trim()) set.add(c.segment.trim());
    }
    return [...set].sort((a, b) => a.localeCompare(b, 'pt-BR'));
  }, [customers.data]);

  const total = list.data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / LIST_PAGE_SIZE));

  function switchTab(next: TabKind) {
    setTab(next);
    setPage(1);
    setSelectedId(null);
    setCheckedIds([]);
    setSearchParams({ tab: tabToSearch(next) }, { replace: true });
  }

  useEffect(() => {
    const next = tabFromSearch(searchParams.get('tab'));
    setTab((cur) => (cur === next ? cur : next));
  }, [searchParams]);

  useEffect(() => {
    if (!company.data) return;
    if (!showVendasTab && tab === 'SALES') {
      switchTab('NFC_E');
      return;
    }
    if (showVendasTab && !searchParams.get('tab')) {
      switchTab('SALES');
    }
  }, [company.data, showVendasTab, tab, searchParams]);

  function openFiltersModal() {
    setFilters({ ...applied });
    setFiltersOpen(true);
  }

  function applyFilters() {
    const periodErr = validateFilterPeriodRange(filters.dateFrom, filters.dateTo);
    if (periodErr) {
      setFilterErr(periodErr);
      return;
    }
    setFilterErr(null);
    const { from, to } = trimFilterPeriod(filters.dateFrom, filters.dateTo);
    setApplied({ ...filters, dateFrom: from, dateTo: to });
    setPage(1);
    setCheckedIds([]);
    setFiltersOpen(false);
  }

  function clearFilters() {
    setFilters(EMPTY_FILTERS);
    setApplied(EMPTY_FILTERS);
    setFilterErr(null);
    setPage(1);
    setCheckedIds([]);
    setFiltersOpen(false);
  }

  const filtersActive =
    applied.dateFrom !== '' ||
    applied.dateTo !== '' ||
    applied.controlMin.trim() !== '' ||
    applied.controlMax.trim() !== '' ||
    applied.noteMin.trim() !== '' ||
    applied.noteMax.trim() !== '' ||
    applied.customerId !== '' ||
    applied.customerSegment.trim() !== '' ||
    applied.authorized ||
    applied.contingency;

  const rows = list.data?.items ?? [];

  const sendableRows = useMemo(
    () => rows.filter((r) => canSendFiscalNote(r.status)),
    [rows],
  );
  const allSendableChecked =
    sendableRows.length > 0 && sendableRows.every((r) => checkedIds.includes(r.id));
  const contingencyOnPage = rows.filter((r) => r.status === 'CONTINGENCY').length;
  const batchBusy = sendBatch.isPending || sendNow.isPending || sendContingency.isPending;

  function toggleChecked(id: string, on: boolean) {
    setCheckedIds((prev) => {
      if (on) return prev.includes(id) ? prev : [...prev, id];
      return prev.filter((x) => x !== id);
    });
  }

  function toggleAllSendable(on: boolean) {
    setCheckedIds(on ? sendableRows.map((r) => r.id) : []);
  }

  function runSendSelected() {
    const ids = checkedIds.filter((id) => sendableRows.some((r) => r.id === id));
    if (ids.length === 0) {
      window.alert('Marque ao menos uma nota para enviar.');
      return;
    }
    if (
      !window.confirm(
        `Enviar ${ids.length} nota(s) selecionada(s) à SEFAZ agora? Até 15 saem nesta chamada.`,
      )
    ) {
      return;
    }
    sendBatch.mutate({ ids, kind: fiscalTab });
  }

  function runSendContingencyFilter() {
    if (
      !window.confirm(
        'Enviar as notas em contingência deste filtro (tipo + período/controle) à SEFAZ? Até 15 agora; o restante entra na fila.',
      )
    ) {
      return;
    }
    sendBatch.mutate({
      contingencyOnly: true,
      kind: fiscalTab,
      dateFrom: applied.dateFrom || undefined,
      dateTo: applied.dateTo || undefined,
      controlMin: applied.controlMin.trim() ? Number(applied.controlMin) : undefined,
      controlMax: applied.controlMax.trim() ? Number(applied.controlMax) : undefined,
    });
  }

  const pendingSales = useMemo(() => {
    const items = (salesPending.data ?? []).filter(
      (s) => s.status === 'COMPLETED' && !s.fiscalDocument,
    );
    const q = appliedSearch.trim();
    if (!q) return items;
    return items.filter((s) => matchesListSearch([String(s.number), s.customer?.name], q));
  }, [salesPending.data, appliedSearch]);

  return (
    <div className="page print-area">
      <h1 className="page-title">Notas Fiscais</h1>
      <p className="page-desc">
        NFC-e (modelo 65) e NF-e (modelo 55). Após erro ou rejeição o botão Enviar permanece nas
        ações. Notas em contingência podem ser reenviadas uma a uma ou em lote (marcando a lista
        ou pelo filtro + Enviar contingência).
      </p>

      <nav className="stock-subnav no-print" aria-label="Tipo de documento">
        <button
          type="button"
          className={tab === 'NFC_E' ? 'active' : ''}
          onClick={() => switchTab('NFC_E')}
        >
          NFC-e
        </button>
        <button
          type="button"
          className={tab === 'NF_E' ? 'active' : ''}
          onClick={() => switchTab('NF_E')}
        >
          NF-e
        </button>
        {showVendasTab && (
          <button
            type="button"
            className={tab === 'SALES' ? 'active' : ''}
            onClick={() => switchTab('SALES')}
          >
            Vendas
          </button>
        )}
      </nav>

      <CrudToolbar
        onPrint={() => window.print()}
        onReports={() => setReportsOpen(true)}
        onInclude={
          tab === 'SALES'
            ? undefined
            : () => {
                if (tab === 'NF_E') {
                  navigate('/notas-fiscais/nfe/nova');
                  return;
                }
                setInutMsg(null);
                setInutOpen(true);
              }
        }
        includeLabel={tab === 'NF_E' ? 'Incluir NF-e' : 'Inutilizar numeração'}
        trailingExtra={
          tab !== 'SALES' ? (
            <>
              <button
                type="button"
                className="btn btn-primary"
                disabled={batchBusy || checkedIds.length === 0}
                title="Envia à SEFAZ as notas marcadas na lista"
                onClick={runSendSelected}
              >
                {sendBatch.isPending ? 'Enviando…' : `Enviar selecionadas${checkedIds.length ? ` (${checkedIds.length})` : ''}`}
              </button>
              {tab === 'NFC_E' ? (
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={batchBusy}
                  title="Reenvia NFC-e em contingência do filtro atual (ou todas, se não houver filtro)"
                  onClick={runSendContingencyFilter}
                >
                  Enviar contingência
                  {contingencyOnPage > 0 ? ` (${contingencyOnPage} na página)` : ''}
                </button>
              ) : null}
              <button type="button" className="btn btn-secondary" onClick={() => {
                setExportErr(null);
                setExportForm({
                  controlMin: applied.controlMin,
                  controlMax: applied.controlMax,
                  dateFrom: applied.dateFrom,
                  dateTo: applied.dateTo,
                  accessKey: '',
                });
                setExportOpen(true);
              }}>
                Exportar XML
              </button>
            </>
          ) : null
        }
        leadingPrimary={
          <>
            <CrudSearchFilterLeading
              onSearch={() => {
                setDraftSearch(appliedSearch);
                setSearchOpen(true);
              }}
              onFilters={openFiltersModal}
              filtersActive={filtersActive}
            />
            {tab === 'NF_E' && (
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => {
                  setInutMsg(null);
                  setInutOpen(true);
                }}
              >
                Inutilizar
              </button>
            )}
          </>
        }
      />

      {searchOpen && (
        <FormModalBackdrop className="no-print" onClose={() => setSearchOpen(false)}>
          <div className="modal" role="dialog" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 420 }}>
            <h2>Pesquisar notas</h2>
            <p style={{ margin: '0 0 0.75rem', fontSize: '0.88rem', color: 'var(--color-text-secondary)' }}>
              Controle da venda, número da NF-e/NFC-e ou nome do cliente. A busca vale para toda a lista, não só a página atual.
            </p>
            <div className="field">
              <label htmlFor="fn-search-q">Termo</label>
              <input
                id="fn-search-q"
                type="text"
                inputMode="search"
                autoFocus
                value={draftSearch}
                onChange={(e) => setDraftSearch(e.target.value)}
                placeholder="Ex.: 34, 839, João…"
              />
            </div>
            <div className="modal-actions">
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => {
                  setDraftSearch('');
                  setAppliedSearch('');
                  setSearchOpen(false);
                }}
              >
                Limpar
              </button>
              <button type="button" className="btn btn-secondary" onClick={() => setSearchOpen(false)}>
                Cancelar
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  setAppliedSearch(draftSearch.trim());
                  setPage(1);
                  setSearchOpen(false);
                }}
              >
                Aplicar
              </button>
            </div>
          </div>
        </FormModalBackdrop>
      )}

      <ModuleReportsModal
        open={reportsOpen}
        title="Notas Fiscais — Impressões"
        wide
        compactLauncher
        onClose={() => setReportsOpen(false)}
      >
        <FiscalNotesReportsPanel
          kind={fiscalTab}
          customers={customers.data ?? []}
          categories={categories.data ?? []}
          products={(products.data ?? []) as ProductOpt[]}
          selectedId={selectedId}
          onClose={() => setReportsOpen(false)}
        />
      </ModuleReportsModal>

      {filtersOpen && (
        <FormModalBackdrop className="no-print" onClose={() => setFiltersOpen(false)}>
          <div
            className="modal"
            role="dialog"
            onClick={(e) => e.stopPropagation()}
            style={{ maxWidth: 560 }}
          >
            <h2>Filtros da listagem</h2>
            {filterErr ? <div className="alert alert-error">{filterErr}</div> : null}
            <div className="form-row form-row--4">
              <div className="field">
                <label htmlFor="fn-df">Data mín.</label>
                <input
                  id="fn-df"
                  type="date"
                  value={filters.dateFrom}
                  onChange={(e) => setFilters((f) => ({ ...f, dateFrom: e.target.value }))}
                />
              </div>
              <div className="field">
                <label htmlFor="fn-dt">Data máx.</label>
                <input
                  id="fn-dt"
                  type="date"
                  value={filters.dateTo}
                  onChange={(e) => setFilters((f) => ({ ...f, dateTo: e.target.value }))}
                />
              </div>
              <div className="field">
                <label htmlFor="fn-cmin">Controle mín.</label>
                <NumericInput
                  id="fn-cmin"
                  integer
                  min={1}
                  value={filters.controlMin}
                  onChange={(raw) => setFilters((f) => ({ ...f, controlMin: raw }))}
                />
              </div>
              <div className="field">
                <label htmlFor="fn-cmax">Controle máx.</label>
                <NumericInput
                  id="fn-cmax"
                  integer
                  min={1}
                  value={filters.controlMax}
                  onChange={(raw) => setFilters((f) => ({ ...f, controlMax: raw }))}
                />
              </div>
            </div>
            <div className="form-row form-row--2">
              <div className="field">
                <label htmlFor="fn-nmin">Número da nota mín.</label>
                <NumericInput
                  id="fn-nmin"
                  integer
                  min={1}
                  value={filters.noteMin}
                  onChange={(raw) => setFilters((f) => ({ ...f, noteMin: raw }))}
                />
              </div>
              <div className="field">
                <label htmlFor="fn-nmax">Número da nota máx.</label>
                <NumericInput
                  id="fn-nmax"
                  integer
                  min={1}
                  value={filters.noteMax}
                  onChange={(raw) => setFilters((f) => ({ ...f, noteMax: raw }))}
                />
              </div>
            </div>
            <div className="form-row form-row--2">
              <div className="field">
                <label htmlFor="fn-cli">Cliente</label>
                <select
                  id="fn-cli"
                  value={filters.customerId}
                  onChange={(e) => setFilters((f) => ({ ...f, customerId: e.target.value }))}
                >
                  <option value="">— Todos —</option>
                  {(customers.data ?? []).map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor="fn-grp">Grupo de clientes</label>
                <input
                  id="fn-grp"
                  list="fn-segments"
                  value={filters.customerSegment}
                  onChange={(e) => setFilters((f) => ({ ...f, customerSegment: e.target.value }))}
                  placeholder="Segmento / grupo"
                />
                <datalist id="fn-segments">
                  {segments.map((s) => (
                    <option key={s} value={s} />
                  ))}
                </datalist>
              </div>
            </div>
            <div className="inline-checks" style={{ marginBottom: '0.65rem' }}>
              <label>
                <input
                  type="checkbox"
                  checked={filters.authorized}
                  onChange={(e) => setFilters((f) => ({ ...f, authorized: e.target.checked }))}
                />
                Autorizadas
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={filters.contingency}
                  onChange={(e) => setFilters((f) => ({ ...f, contingency: e.target.checked }))}
                />
                Contingências
              </label>
            </div>
            <div className="modal-actions">
              <button type="button" className="btn btn-ghost" onClick={clearFilters}>
                Limpar
              </button>
              <button type="button" className="btn btn-secondary" onClick={() => setFiltersOpen(false)}>
                Cancelar
              </button>
              <button type="button" className="btn btn-primary" onClick={applyFilters}>
                Aplicar
              </button>
            </div>
          </div>
        </FormModalBackdrop>
      )}

      {exportOpen && tab !== 'SALES' && (
        <FormModalBackdrop className="no-print" onClose={() => setExportOpen(false)}>
          <div
            className="modal"
            role="dialog"
            onClick={(e) => e.stopPropagation()}
            style={{ maxWidth: 520 }}
          >
            <h2>Exportar XML — {tab === 'NF_E' ? 'NF-e' : 'NFC-e'}</h2>
            <p className="page-desc">
              Informe faixa de numeração (controle), período e/ou chave. Um XML é baixado sozinho;
              vários arquivos saem em ZIP.
            </p>
            {exportErr ? <div className="alert alert-error">{exportErr}</div> : null}
            <div className="form-row form-row--2">
              <div className="field">
                <label htmlFor="ex-nmin">Número inicial</label>
                <NumericInput
                  id="ex-nmin"
                  integer
                  min={1}
                  value={exportForm.controlMin}
                  onChange={(raw) => setExportForm((f) => ({ ...f, controlMin: raw }))}
                />
              </div>
              <div className="field">
                <label htmlFor="ex-nmax">Número final</label>
                <NumericInput
                  id="ex-nmax"
                  integer
                  min={1}
                  value={exportForm.controlMax}
                  onChange={(raw) => setExportForm((f) => ({ ...f, controlMax: raw }))}
                />
              </div>
            </div>
            <div className="form-row form-row--2">
              <div className="field">
                <label htmlFor="ex-df">Data inicial</label>
                <input
                  id="ex-df"
                  type="date"
                  value={exportForm.dateFrom}
                  onChange={(e) => setExportForm((f) => ({ ...f, dateFrom: e.target.value }))}
                />
              </div>
              <div className="field">
                <label htmlFor="ex-dt">Data final</label>
                <input
                  id="ex-dt"
                  type="date"
                  value={exportForm.dateTo}
                  onChange={(e) => setExportForm((f) => ({ ...f, dateTo: e.target.value }))}
                />
              </div>
            </div>
            <div className="field">
              <label htmlFor="ex-key">Chave da nota</label>
              <input
                id="ex-key"
                value={exportForm.accessKey}
                onChange={(e) => setExportForm((f) => ({ ...f, accessKey: e.target.value }))}
                placeholder="44 dígitos"
              />
            </div>
            <div className="modal-actions">
              <button type="button" className="btn btn-secondary" onClick={() => setExportOpen(false)}>
                Cancelar
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={exportBusy}
                onClick={() => {
                  void (async () => {
                    const key = exportForm.accessKey.replace(/\D/g, '');
                    if (
                      !exportForm.controlMin.trim() &&
                      !exportForm.controlMax.trim() &&
                      !exportForm.dateFrom &&
                      !exportForm.dateTo &&
                      !key
                    ) {
                      setExportErr('Informe faixa de numeração, período ou chave da nota.');
                      return;
                    }
                    if (key && key.length !== 44) {
                      setExportErr('Chave da nota deve ter 44 dígitos.');
                      return;
                    }
                    const p = new URLSearchParams();
                    p.set('kind', fiscalTab);
                    if (exportForm.controlMin.trim()) p.set('controlMin', exportForm.controlMin.trim());
                    if (exportForm.controlMax.trim()) p.set('controlMax', exportForm.controlMax.trim());
                    if (exportForm.dateFrom) p.set('dateFrom', exportForm.dateFrom);
                    if (exportForm.dateTo) p.set('dateTo', exportForm.dateTo);
                    if (key) p.set('accessKey', key);
                    setExportBusy(true);
                    setExportErr(null);
                    try {
                      await apiDownload(
                        `/fiscal/documents/export-xml?${p.toString()}`,
                        `${fiscalTab === 'NF_E' ? 'nfe' : 'nfce'}.xml`,
                      );
                      setExportOpen(false);
                    } catch (e) {
                      setExportErr((e as Error).message);
                    } finally {
                      setExportBusy(false);
                    }
                  })();
                }}
              >
                {exportBusy ? 'Exportando…' : 'Exportar'}
              </button>
            </div>
          </div>
        </FormModalBackdrop>
      )}

      <ReportPrintSticker
        documentTitle={`Notas Fiscais — ${tab === 'NFC_E' ? 'NFC-e' : tab === 'NF_E' ? 'NF-e' : 'Vendas'}`}
        documentExtras={
          <p className="print-sub page-desc" style={{ marginBottom: 0 }}>
            {total} registro(s) · filtros aplicados na listagem
          </p>
        }
      />

      {tab !== 'SALES' && list.isError && (
        <div className="alert alert-error">{(list.error as Error).message}</div>
      )}
      {tab === 'SALES' && salesPending.isError && (
        <div className="alert alert-error">{(salesPending.error as Error).message}</div>
      )}

      {tab === 'SALES' ? (
      <div className="table-wrap" style={{ marginTop: '0.75rem' }}>
        <table className="data-table">
          <thead>
            <tr>
              <th className="num">Controle</th>
              <th>Data</th>
              <th>Cliente</th>
              <th className="num">Total</th>
              <th className="col-actions no-print">Ações</th>
            </tr>
          </thead>
          <tbody>
            {salesPending.isLoading && (
              <tr>
                <td colSpan={5} className="empty">
                  Carregando vendas…
                </td>
              </tr>
            )}
            {!salesPending.isLoading && pendingSales.length === 0 && (
              <tr>
                <td colSpan={5} className="empty">
                  Nenhuma venda sem nota fiscal. Após o envio, a nota aparece em NFC-e ou NF-e.
                </td>
              </tr>
            )}
            {pendingSales.map((s) => (
              <tr key={s.id}>
                <td className="num">{s.number}</td>
                <td>{formatDate(s.createdAt)}</td>
                <td>{s.customer?.name ?? 'Consumidor'}</td>
                <td className="num">{formatBRL(Number(s.total))}</td>
                <td className="col-actions no-print">
                  <div className="row-record-actions">
                    <button
                      type="button"
                      className="btn btn-secondary btn-compact"
                      title="Segunda via do comprovante de venda"
                      onClick={() => {
                        queueSaleReceiptAutoPrint(s.id, { copy: true });
                        navigate(`/vendas/impressao?id=${encodeURIComponent(s.id)}&copy=1`);
                      }}
                    >
                      2ª via
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary btn-compact"
                      disabled={emitFromSale.isPending}
                      onClick={() => {
                        if (
                          !window.confirm(
                            `Enviar NFC-e da venda #${s.number}? A nota passará a aparecer na aba NFC-e.`,
                          )
                        ) {
                          return;
                        }
                        emitFromSale.mutate({ saleId: s.id, kind: 'NFC_E' });
                      }}
                    >
                      Enviar NFC-e
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary btn-compact"
                      disabled={emitFromSale.isPending}
                      onClick={() => {
                        if (
                          !window.confirm(
                            `Enviar NF-e da venda #${s.number}? A nota passará a aparecer na aba NF-e.`,
                          )
                        ) {
                          return;
                        }
                        emitFromSale.mutate({ saleId: s.id, kind: 'NF_E' });
                      }}
                    >
                      Enviar NF-e
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      ) : (
      <div className="table-wrap" style={{ marginTop: '0.75rem' }}>
        <table className="data-table">
          <thead>
            <tr>
              <th className="no-print" style={{ width: '2.2rem' }}>
                <input
                  type="checkbox"
                  checked={allSendableChecked}
                  disabled={sendableRows.length === 0}
                  onChange={(e) => toggleAllSendable(e.target.checked)}
                  aria-label="Selecionar todas as notas da página"
                />
              </th>
              <th className="num">Controle</th>
              <th>Nota</th>
              <th>Data</th>
              <th>Cliente</th>
              <th>Situação</th>
              <th>Chave / protocolo</th>
              <th className="num">Total</th>
              <th className="col-actions no-print">Ações</th>
            </tr>
          </thead>
          <tbody>
            {list.isLoading && (
              <tr>
                <td colSpan={9} className="empty">
                  Carregando…
                </td>
              </tr>
            )}
            {!list.isLoading && rows.length === 0 && (
              <tr>
                <td colSpan={9} className="empty">
                  Nenhuma nota encontrada para {tab === 'NFC_E' ? 'NFC-e' : 'NF-e'} com os filtros atuais.
                </td>
              </tr>
            )}
            {rows.map((r) => (
              <tr
                key={r.id}
                className={selectedId === r.id ? 'is-selected' : undefined}
                onClick={() => setSelectedId(r.id)}
              >
                <td className="no-print" onClick={(e) => e.stopPropagation()}>
                  <input
                    type="checkbox"
                    checked={checkedIds.includes(r.id)}
                    disabled={!canSendFiscalNote(r.status)}
                    onChange={(e) => toggleChecked(r.id, e.target.checked)}
                    aria-label={`Selecionar nota ${r.sale.number}`}
                  />
                </td>
                <td className="num">{r.sale.number}</td>
                <td>{fiscalNoteNumberLabel(r.kind, r.accessKey, r.nNF)}</td>
                <td>{formatDate(r.sale.createdAt)}</td>
                <td>{r.sale.customer?.name ?? 'Consumidor'}</td>
                <td>
                  <span className={statusClass(r.status)}>{statusLabel(r.status)}</span>
                  {r.tpEmis > 1 ? (
                    <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)' }}>
                      tpEmis {r.tpEmis}
                    </div>
                  ) : null}
                </td>
                <td style={{ fontSize: '0.78rem', wordBreak: 'break-all' }}>
                  {r.accessKey ?? '—'}
                  {r.protocol ? <div>Prot. {r.protocol}</div> : null}
                  {r.lastError ? (
                    <div style={{ color: '#b91c1c' }}>{r.lastError.slice(0, 80)}</div>
                  ) : null}
                </td>
                <td className="num">{formatBRL(Number(r.sale.total))}</td>
                <td className="col-actions no-print">
                  <div className="row-record-actions">
                    <button
                      type="button"
                      className="btn btn-secondary btn-compact"
                      onClick={(e) => {
                        e.stopPropagation();
                        setOpenId(r.id);
                      }}
                    >
                      Abrir
                    </button>
                    {canSendFiscalNote(r.status) && (
                      <button
                        type="button"
                        className="btn btn-primary btn-compact"
                        disabled={batchBusy}
                        title={
                          r.status === 'CONTINGENCY'
                            ? 'Reenvia esta nota em contingência à SEFAZ agora'
                            : 'Transmite a nota à SEFAZ agora'
                        }
                        onClick={(e) => {
                          e.stopPropagation();
                          sendNow.mutate(r.id);
                        }}
                      >
                        {sendingId === r.id ? 'Enviando…' : r.status === 'CONTINGENCY' ? 'Reenviar' : 'Enviar'}
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-secondary btn-compact"
                      onClick={(e) => {
                        e.stopPropagation();
                        setViewId(r.id);
                      }}
                    >
                      Visualizar
                    </button>
                    {tab === 'NFC_E' && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-compact"
                        onClick={(e) => {
                          e.stopPropagation();
                          const returnTo = encodeURIComponent('/notas-fiscais?tab=NFC_E');
                          queueSaleReceiptAutoPrint(r.saleId, { copy: true });
                          navigate(
                            `/vendas/impressao?id=${encodeURIComponent(r.saleId)}&copy=1&returnTo=${returnTo}`,
                          );
                        }}
                      >
                        2ª via
                      </button>
                    )}
                    {tab === 'NF_E' && (
                      <>
                        <button
                          type="button"
                          className="btn btn-primary btn-compact"
                          disabled={emitDoc.isPending}
                          title="Enfileira (se necessário) e abre DANFE"
                          onClick={(e) => {
                            e.stopPropagation();
                            emitDoc.mutate(r);
                          }}
                        >
                          Emitir
                        </button>
                        {['DRAFT', 'QUEUED', 'ERROR', 'REJECTED', 'BUILDING_XML'].includes(
                          r.status,
                        ) && (
                          <button
                            type="button"
                            className="btn btn-secondary btn-compact"
                            onClick={(e) => {
                              e.stopPropagation();
                              navigate(`/notas-fiscais/nfe/${encodeURIComponent(r.id)}/editar`);
                            }}
                          >
                            Editar
                          </button>
                        )}
                        {r.status === 'AUTHORIZED' && tab === 'NF_E' && (
                          <button
                            type="button"
                            className="btn btn-secondary btn-compact"
                            disabled={cceDoc.isPending}
                            onClick={(e) => {
                              e.stopPropagation();
                              const text = window.prompt(
                                'Texto da carta de correção (CC-e, mín. 15 caracteres):',
                              );
                              if (!text?.trim()) return;
                              cceDoc.mutate({ id: r.id, text: text.trim() });
                            }}
                          >
                            CC-e
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-secondary btn-compact"
                          disabled={consultDoc.isPending}
                          onClick={(e) => {
                            e.stopPropagation();
                            consultDoc.mutate(r.id, {
                              onSuccess: (res) => {
                                window.alert(
                                  `${res.hint}\n\nSituação: ${res.status}${
                                    res.protocol ? `\nProtocolo: ${res.protocol}` : ''
                                  }${res.accessKey ? `\nChave: ${res.accessKey}` : ''}`,
                                );
                                qc.invalidateQueries({ queryKey: ['fiscal', 'documents'] });
                              },
                              onError: (err: Error) => window.alert(err.message),
                            });
                          }}
                        >
                          Consultar
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary btn-compact"
                          onClick={(e) => {
                            e.stopPropagation();
                            openDanfe(r.id);
                          }}
                        >
                          2ª via
                        </button>
                        {['DRAFT', 'QUEUED', 'ERROR', 'REJECTED', 'BUILDING_XML'].includes(
                          r.status,
                        ) && (
                          <button
                            type="button"
                            className="btn btn-danger btn-compact"
                            disabled={deleteUnsent.isPending}
                            onClick={(e) => {
                              e.stopPropagation();
                              if (
                                !window.confirm(
                                  `Excluir NF-e do controle #${r.sale.number}? A venda será estornada (estoque).`,
                                )
                              ) {
                                return;
                              }
                              deleteUnsent.mutate(r.id, {
                                onError: (err: Error) => window.alert(err.message),
                              });
                            }}
                          >
                            Excluir
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      )}

      {tab !== 'SALES' && (
      <ListPagination
        page={page}
        totalPages={totalPages}
        totalItems={total}
        onPageChange={setPage}
        itemLabel="nota(s)"
      />
      )}

      {viewId && !openId && (
        <RecordViewModal
          open
          wide
          title="Nota fiscal — visualização"
          onClose={() => setViewId(null)}
          loading={detail.isLoading}
          error={detail.isError ? (detail.error as Error).message : null}
          sections={detail.data ? fiscalNoteViewSections(detail.data) : []}
        />
      )}

      {openId && (
        <FormModalBackdrop
          className="modal-backdrop--cadastro modal-backdrop--wide"
          onClose={() => {
            setOpenId(null);
          }}
        >
          <div className="modal modal--wide form-cadastro-modal form-cadastro-modal--md" role="dialog">
            <h2>Cadastro da nota</h2>
            {detail.isLoading && <p>Carregando…</p>}
            {detail.isError && (
              <div className="alert alert-error">{(detail.error as Error).message}</div>
            )}
            {detail.data && (
              <FiscalNoteDetail
                doc={detail.data}
                editable
                onSaleContentSaved={() => {
                  void qc.invalidateQueries({ queryKey: ['fiscal', 'documents', openId] });
                }}
                onSendContingency={() => sendContingency.mutate(detail.data!.id)}
                sending={sendContingency.isPending}
                onCancel={() => {
                  const xJust = window.prompt(
                    'Justificativa do cancelamento (mín. 15 caracteres):',
                    'Cancelamento solicitado pelo emitente no GestorVend.',
                  );
                  if (!xJust || xJust.trim().length < 15) return;
                  cancelDoc.mutate({ id: detail.data!.id, xJust: xJust.trim() });
                }}
                cancelling={cancelDoc.isPending}
                onPrintSecondCopy={() => {
                  if (detail.data!.kind === 'NF_E') {
                    openDanfe(detail.data!.id);
                    return;
                  }
                  const returnTo = encodeURIComponent('/notas-fiscais?tab=NFC_E');
                  queueSaleReceiptAutoPrint(detail.data!.saleId, { copy: true });
                  navigate(
                    `/vendas/impressao?id=${encodeURIComponent(detail.data!.saleId)}&copy=1&returnTo=${returnTo}`,
                  );
                }}
                onEmitNfe={
                  detail.data.kind === 'NF_E'
                    ? () => emitDoc.mutate(detail.data!)
                    : undefined
                }
                emitting={emitDoc.isPending}
                onSendNow={
                  canSendFiscalNote(detail.data.status)
                    ? () => sendNow.mutate(detail.data!.id)
                    : undefined
                }
                sendingNow={sendNow.isPending}
              />
            )}
            <div className="modal-actions">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setOpenId(null)}
              >
                Fechar
              </button>
              {detail.data && (
                <Link
                  className="btn btn-primary"
                  to={`/vendas`}
                  onClick={() => setOpenId(null)}
                >
                  Ir para Vendas
                </Link>
              )}
            </div>
          </div>
        </FormModalBackdrop>
      )}

      {inutOpen && (
        <FormModalBackdrop className="modal-backdrop--cadastro" onClose={() => setInutOpen(false)}>
          <div className="modal form-cadastro-modal form-cadastro-modal--md" role="dialog">
            <h2>Inutilizar numeração ({tab === 'NFC_E' ? 'NFC-e' : 'NF-e'})</h2>
            <p className="page-desc">
              Envia inutilização à SEFAZ para faixa não usada. Requer `FISCAL_EMIT_TRANSPORT=soap` e
              certificado A1.
            </p>
            {inutMsg && (
              <div className={inutilizar.isError ? 'alert alert-error' : 'alert alert-success'}>
                {inutMsg}
              </div>
            )}
            <label className="field">
              <span>Série</span>
              <input
                value={inutForm.serie}
                onChange={(e) => setInutForm((f) => ({ ...f, serie: e.target.value }))}
              />
            </label>
            <label className="field">
              <span>Número inicial</span>
              <input
                value={inutForm.nNFIni}
                onChange={(e) => setInutForm((f) => ({ ...f, nNFIni: e.target.value }))}
              />
            </label>
            <label className="field">
              <span>Número final</span>
              <input
                value={inutForm.nNFFin}
                onChange={(e) => setInutForm((f) => ({ ...f, nNFFin: e.target.value }))}
              />
            </label>
            <label className="field">
              <span>Justificativa (mín. 15)</span>
              <textarea
                rows={3}
                value={inutForm.xJust}
                onChange={(e) => setInutForm((f) => ({ ...f, xJust: e.target.value }))}
              />
            </label>
            <div className="modal-actions">
              <button type="button" className="btn btn-secondary" onClick={() => setInutOpen(false)}>
                Fechar
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={inutilizar.isPending}
                onClick={() => {
                  setInutMsg(null);
                  inutilizar.mutate(
                    {
                      kind: fiscalTab,
                      serie: Number(inutForm.serie),
                      nNFIni: Number(inutForm.nNFIni),
                      nNFFin: Number(inutForm.nNFFin),
                      xJust: inutForm.xJust.trim(),
                    },
                    {
                      onSuccess: (res) => {
                        setInutMsg(
                          `Inutilização OK${(res as { nProt?: string }).nProt ? ` — prot ${(res as { nProt?: string }).nProt}` : ''}.`,
                        );
                      },
                      onError: (e: Error) => setInutMsg(e.message),
                    },
                  );
                }}
              >
                {inutilizar.isPending ? 'Enviando…' : 'Enviar à SEFAZ'}
              </button>
            </div>
          </div>
        </FormModalBackdrop>
      )}
    </div>
  );
}

function fiscalNoteViewSections(doc: FiscalDocDetail, omitItems = false): RecordViewSection[] {
  const items = doc.sale.items ?? [];

  const sections: RecordViewSection[] = [
    {
      title: 'Dados da nota',
      fields: [
        { label: 'Controle', value: doc.sale.number },
        { label: 'Número da nota', value: fiscalNoteNumberLabel(doc.kind, doc.accessKey, doc.nNF) },
        { label: 'Série', value: doc.serie ?? '—' },
        { label: 'Tipo', value: doc.kind === 'NFC_E' ? 'NFC-e' : 'NF-e' },
        {
          label: 'Situação',
          value: <span className={statusClass(doc.status)}>{statusLabel(doc.status)}</span>,
        },
        { label: 'Cliente', value: doc.sale.customer?.name ?? 'Consumidor' },
        { label: 'Data', value: formatDate(doc.sale.createdAt) },
        { label: 'Total', value: formatBRL(Number(doc.sale.total)) },
        { label: 'Chave', value: doc.accessKey },
        { label: 'Protocolo', value: doc.protocol },
        { label: 'XML', value: doc.xmlPath },
      ],
    },
  ];

  if (!omitItems && items.length > 0) {
    sections.push({
      title: 'Itens',
      columns: [
        'Produto',
        { label: 'Qtd', num: true },
        { label: 'Unit.', num: true },
        { label: 'Total', num: true },
      ],
      rows: items.map((it) => [
        <>
          {it.variant?.product?.name ?? '—'}
          {it.variant?.sku ? (
            <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)' }}>
              {it.variant.sku}
            </div>
          ) : null}
        </>,
        Number(it.quantity).toLocaleString('pt-BR'),
        formatBRL(Number(it.unitPrice)),
        formatBRL(
          Number(it.totalLine ?? Number(it.quantity) * Number(it.unitPrice)),
        ),
      ]),
    });
  }

  return sections;
}

function FiscalNoteDetail({
  doc,
  editable,
  onSaleContentSaved,
  onSendContingency,
  sending,
  onCancel,
  cancelling,
  onPrintSecondCopy,
  onEmitNfe,
  emitting,
  onSendNow,
  sendingNow,
}: {
  doc: FiscalDocDetail;
  editable: boolean;
  onSaleContentSaved?: () => void;
  onSendContingency: () => void;
  sending: boolean;
  onCancel: () => void;
  cancelling: boolean;
  onPrintSecondCopy: () => void;
  onEmitNfe?: () => void;
  emitting?: boolean;
  onSendNow?: () => void;
  sendingNow?: boolean;
}) {
  const saleEditable = editable && canEditFiscalNoteSaleContent(doc.status);
  return (
    <div>
      <RecordViewSections sections={fiscalNoteViewSections(doc, saleEditable)} />

      {saleEditable ? (
        <FiscalNoteSaleEditor doc={doc} onSaved={onSaleContentSaved} />
      ) : null}

      {editable && (
        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', marginTop: '0.75rem' }}>
          {doc.status === 'CONTINGENCY' && !onSendNow && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={sending}
              onClick={onSendContingency}
            >
              {sending ? 'Enviando…' : 'Enviar contingência à SEFAZ'}
            </button>
          )}
          {onSendNow && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={sendingNow}
              onClick={onSendNow}
            >
              {sendingNow
                ? 'Enviando…'
                : doc.status === 'CONTINGENCY'
                  ? 'Reenviar contingência'
                  : 'Enviar nota'}
            </button>
          )}
          {onEmitNfe && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={emitting}
              onClick={onEmitNfe}
            >
              {emitting ? 'Emitindo…' : 'Emitir (DANFE)'}
            </button>
          )}
          {doc.status !== 'CANCELLED' && (
            <button
              type="button"
              className="btn btn-danger"
              disabled={cancelling}
              onClick={onCancel}
            >
              {cancelling ? 'Cancelando…' : 'Cancelar nota'}
            </button>
          )}
          <button type="button" className="btn btn-secondary" onClick={onPrintSecondCopy}>
            {doc.kind === 'NF_E' ? 'Segunda via (DANFE)' : 'Segunda via (cupom)'}
          </button>
        </div>
      )}
    </div>
  );
}

function FiscalNotesReportsPanel({
  kind,
  customers,
  categories,
  products,
  selectedId,
  onClose,
}: {
  kind: FiscalKind;
  customers: CustomerOpt[];
  categories: CategoryOpt[];
  products: ProductOpt[];
  selectedId: string | null;
  onClose: () => void;
}) {
  const navigate = useNavigate();
  const [printKind, setPrintKind] = useState<
    'customer' | 'product' | 'category' | 'period' | 'cfop' | 'second'
  >('customer');
  const [customerId, setCustomerId] = useState('');
  const [productId, setProductId] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [cfop, setCfop] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [noteMin, setNoteMin] = useState('');
  const [noteMax, setNoteMax] = useState('');

  function openPrint() {
    const p = new URLSearchParams();
    p.set('kind', kind);
    p.set('report', printKind);
    if (customerId) p.set('customerId', customerId);
    if (productId) p.set('productId', productId);
    if (categoryId) p.set('categoryId', categoryId);
    if (cfop.trim()) p.set('cfop', cfop.trim());
    if (dateFrom) p.set('dateFrom', dateFrom);
    if (dateTo) p.set('dateTo', dateTo);
    if (noteMin.trim()) p.set('noteMin', noteMin.trim());
    if (noteMax.trim()) p.set('noteMax', noteMax.trim());
    if (printKind === 'second') {
      if (!selectedId) {
        window.alert('Selecione uma nota na listagem antes de imprimir a segunda via.');
        return;
      }
      p.set('documentId', selectedId);
    }
    p.set('tab', kind === 'NF_E' ? 'NF_E' : 'NFC_E');
    onClose();
    if (printKind === 'second' && selectedId && kind === 'NF_E') {
      navigate(`/notas-fiscais/danfe/${encodeURIComponent(selectedId)}`);
      return;
    }
    navigate(`/notas-fiscais/impressao?${p.toString()}`);
  }

  return (
    <div>
      <details className="submenu-details" open>
        <summary className="submenu-summary">Impressões</summary>
        <div className="submenu-body">
          <div className="field">
            <label htmlFor="fn-rep">Tipo de impressão</label>
            <select
              id="fn-rep"
              value={printKind}
              onChange={(e) => setPrintKind(e.target.value as typeof printKind)}
            >
              <option value="customer">Notas por cliente</option>
              <option value="product">Por produtos</option>
              <option value="category">Por categoria de produtos</option>
              <option value="period">Por período</option>
              <option value="cfop">Por CFOP</option>
              <option value="second">Segunda via (nota selecionada)</option>
            </select>
          </div>

          {printKind === 'customer' && (
            <div className="field">
              <label htmlFor="fn-rep-cli">Cliente</label>
              <select
                id="fn-rep-cli"
                value={customerId}
                onChange={(e) => setCustomerId(e.target.value)}
              >
                <option value="">— Selecione —</option>
                {customers.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>
          )}

          {printKind === 'product' && (
            <div className="field">
              <label htmlFor="fn-rep-prod">Produto</label>
              <select
                id="fn-rep-prod"
                value={productId}
                onChange={(e) => setProductId(e.target.value)}
              >
                <option value="">— Todos (linhas das notas filtradas) —</option>
                {products.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>
          )}

          {printKind === 'category' && (
            <div className="field">
              <label htmlFor="fn-rep-cat">Categoria</label>
              <select
                id="fn-rep-cat"
                value={categoryId}
                onChange={(e) => setCategoryId(e.target.value)}
              >
                <option value="">— Selecione —</option>
                {categories.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>
          )}

          {printKind === 'cfop' && (
            <div className="field">
              <label htmlFor="fn-rep-cfop">CFOP</label>
              <input
                id="fn-rep-cfop"
                value={cfop}
                onChange={(e) => setCfop(e.target.value.replace(/\D/g, '').slice(0, 4))}
                placeholder="Ex.: 5102"
              />
            </div>
          )}

          {(printKind === 'period' ||
            printKind === 'product' ||
            printKind === 'category' ||
            printKind === 'cfop' ||
            printKind === 'customer') && (
            <div className="form-row form-row--2">
              <div className="field">
                <label htmlFor="fn-rep-nmin">Número da nota mín.</label>
                <NumericInput
                  id="fn-rep-nmin"
                  integer
                  min={1}
                  value={noteMin}
                  onChange={setNoteMin}
                />
              </div>
              <div className="field">
                <label htmlFor="fn-rep-nmax">Número da nota máx.</label>
                <NumericInput
                  id="fn-rep-nmax"
                  integer
                  min={1}
                  value={noteMax}
                  onChange={setNoteMax}
                />
              </div>
            </div>
          )}

          {(printKind === 'period' ||
            printKind === 'product' ||
            printKind === 'category' ||
            printKind === 'cfop' ||
            printKind === 'customer') && (
            <div className="form-row form-row--2">
              <div className="field">
                <label htmlFor="fn-rep-df">Data mín.</label>
                <input
                  id="fn-rep-df"
                  type="date"
                  value={dateFrom}
                  onChange={(e) => setDateFrom(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="fn-rep-dt">Data máx.</label>
                <input
                  id="fn-rep-dt"
                  type="date"
                  value={dateTo}
                  onChange={(e) => setDateTo(e.target.value)}
                />
              </div>
            </div>
          )}

          {printKind === 'second' && (
            <p className="muted" style={{ fontSize: '0.85rem' }}>
              {selectedId
                ? 'Nota selecionada na listagem será usada na segunda via.'
                : 'Clique numa linha da listagem para selecionar a nota.'}
            </p>
          )}

          <button type="button" className="btn btn-primary" onClick={openPrint}>
            Gerar impressão
          </button>
        </div>
      </details>
    </div>
  );
}
