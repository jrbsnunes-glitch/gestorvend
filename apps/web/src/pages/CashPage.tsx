import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { CrudSearchFilterLeading } from '../components/CrudSearchFilterLeading';
import { ListPagination } from '../components/ListPagination';
import { FormModalBackdrop } from '../components/FormModalBackdrop';
import { NumericInput } from '../components/NumericInput';
import '../components/crud-toolbar.css';
import { api } from '../lib/api';
import { queueCashMovementAutoPrint } from '../lib/cash-movement-print';
import { isManager } from '../lib/auth';
import { cashSessionFromPreviousDay } from '../lib/cash-session-day';
import { restoreDesktopKeyboard } from '../lib/desktop-input-unlock';
import { formatBRL, formatBrMoney, formatDate, parseBrMoney } from '../lib/format';
import {
  analyzeCashExpenseDiff,
  analyticalExpenseReconFootnote,
  expectedFinalForReconKey,
  expensePresentedTotalHint,
  formatCashExpectedHint,
  presentedTotalFromSession,
  reconDiffDisplay,
  reconciliationTotalLabel,
  sumReconciliationTotals,
  type CashMovementBreakdown,
} from '../lib/cash-reconciliation';
import { useListPagination } from '../hooks/useListPagination';
import {
  FilterControlRangeFields,
  FilterModalActions,
  FilterPeriodRangeFields,
} from '../components/ListFilterFields';
import { CostCenterSelect } from '../components/CostCenterSelect';
import {
  controlRangeActive,
  dateInInclusiveRange,
  matchesControlValue,
  trimFilterPeriod,
  validateFilterPeriodRange,
} from '../lib/list-filters';
import {
  cardBrandLabel,
  cardOperationLabel,
  type PaymentForm,
} from '../lib/payment-forms';

type ReconciliationExpenseDetailLine = {
  amount: number;
  notes: string | null;
  referentialAccountId: string;
  cashMovementId?: string;
  /** Preenchido só na resposta GET (conferência) para exibição legível. */
  referentialAccount?: { id: string; code: string; description: string } | null;
};

type CashUser = { id: string; name: string; email: string };

type CashSessionRow = {
  id: string;
  /** Número de controle humano-legível ("controle") da sessão. */
  controlNumber: number;
  status: 'OPEN' | 'CLOSED';
  openingBalance: string;
  closingBalance: string | null;
  closingByMethod: Record<string, number | string> | null;
  closingNotes: string | null;
  reconciledAt?: string | null;
  reconciledByUserId?: string | null;
  reconciliationNotes?: string | null;
  /** Linhas opcionais de despesa na conferência (valor + observação + centro). */
  reconciliationExpenseDetails?: ReconciliationExpenseDetailLine[] | null;
  reconciledBy?: { id: string; name: string; email?: string } | null;
  openedAt: string;
  closedAt: string | null;
  userId: string;
  user: CashUser | null;
  movementsIn: number;
  movementsOut: number;
  /** Total de vendas COMPLETED na janela do caixa (mesmo critério do detalhe). */
  totalCompletedSales: number;
  totalReceivedAtSale?: number;
  totalRequisitionAtSale?: number;
  totalCreditAtSale?: number;
  totalReceivableCollectionsViaCash?: number;
  totalDeferredSales?: number;
  /** Declarado total − esperado total (Conciliação); null se não há fechamento/rubrica declarada. */
  reconciliationDifference: number | null;
};

type SaleItemRow = {
  id: string;
  quantity: string;
  unitPrice: string;
  totalLine: string;
  variant: {
    id: string;
    sku: string;
    barcode: string | null;
    /** Preço de venda padrão cadastrado na variação. */
    retailPrice: string;
    product: { name: string; description: string | null };
  };
};

type SaleRow = {
  id: string;
  number: number;
  status: 'DRAFT' | 'COMPLETED' | 'CANCELLED';
  source: 'PDV' | 'WHATSAPP';
  total: string;
  subtotal: string;
  discount: string;
  createdAt: string;
  customer: { id: string; name: string } | null;
  payments: Array<{
    method: string;
    amount: string;
    installments: number;
    paymentForm?: { id: string; name: string } | null;
  }>;
  items: SaleItemRow[];
};

type CardPaymentInSession = {
  id: string;
  saleId: string;
  saleNumber: number;
  amount: number;
  installments: number;
  cardBrand: string | null;
  cardOperation: string | null;
  paymentFormId: string | null;
  paymentFormName: string | null;
  authCode: string | null;
  settlementStatus: string | null;
};

type SessionDetail = {
  session: CashSessionRow & {
    movements: Array<{
      id: string;
      type: 'IN' | 'OUT';
      amount: string;
      method: string | null;
      reason: string | null;
      createdAt: string;
      referentialAccount: { id: string; code: string; description: string } | null;
    }>;
    user: CashUser | null;
  };
  sales: SaleRow[];
  summary: {
    completedCount: number;
    cancelledCount: number;
    totalCompleted: number;
    totalReceivedAtSale?: number;
    totalRequisitionAtSale?: number;
    totalCreditAtSale?: number;
    totalReceivableCollectionsViaCash?: number;
    totalDeferredSales?: number;
    totalCancelled: number;
    itemsCount: number;
    /** Somatório de descontos em vendas concluídas (linhas + desconto no cupom). */
    totalDiscounts: number;
    /** Somatório de acréscimos comerciais (sale.surcharge) em vendas concluídas. */
    totalSurcharges: number;
    byMethod: Record<string, number>;
    salesByMethod?: Record<string, number>;
    salesByPaymentForm?: Record<string, number>;
    cardPayments?: CardPaymentInSession[];
    movementBreakdown?: CashMovementBreakdown;
  };
};

const STATUS_FILTERS = [
  { value: '', label: 'Todos (abertos e fechados)' },
  { value: 'OPEN', label: 'Somente abertos' },
  { value: 'CLOSED', label: 'Somente fechados' },
] as const;

type StatusFilter = (typeof STATUS_FILTERS)[number]['value'];

const CASH_SESSIONS_PAGE_SIZE = 20;

/** Caixa aberto primeiro; demais por número de controle decrescente (mais recente no topo). */
function compareCashSessionsForList(a: CashSessionRow, b: CashSessionRow): number {
  const aOpen = a.status === 'OPEN' ? 1 : 0;
  const bOpen = b.status === 'OPEN' ? 1 : 0;
  if (aOpen !== bOpen) return bOpen - aOpen;
  if (a.controlNumber !== b.controlNumber) return b.controlNumber - a.controlNumber;
  return new Date(b.openedAt).getTime() - new Date(a.openedAt).getTime();
}

/** Acima disso, as vendas do caixa aparecem em lista suspensa minimizada. */
const SALES_COLLAPSE_THRESHOLD = 5;

const PAYMENT_LABELS: Record<string, string> = {
  CASH: 'Dinheiro',
  CARD: 'Cartão',
  CARD_CREDIT: 'Cartão de crédito',
  CARD_DEBIT: 'Cartão de débito',
  PIX: 'Pix',
  CREDIT: 'Crediário',
  REQUISITION: 'Requisição',
  OTHER: 'Outro',
  EXPENSE: 'Despesa',
};

function paymentFormDisplayName(key: string): string {
  const raw = key.trim();
  return PAYMENT_LABELS[raw] ?? PAYMENT_LABELS[raw.toUpperCase()] ?? raw;
}

/** Coluna lista: mesma paleta das diferenças na conciliação do detalhe. */
function listReconciliationDiffCell(value: number | null): ReactNode {
  if (value == null)
    return <span style={{ color: 'var(--color-text-muted)' }}>—</span>;
  if (Math.abs(value) < 0.005)
    return (
      <span style={{ fontVariantNumeric: 'tabular-nums', fontWeight: 700, color: '#15803d' }}>
        {formatBRL(0)}
      </span>
    );
  const positivo = value > 0;
  return (
    <span
      style={{
        fontVariantNumeric: 'tabular-nums',
        fontWeight: 700,
        color: positivo ? '#1d4ed8' : '#b91c1c',
      }}
    >
      {positivo ? '+' : ''}
      {formatBRL(value)}
    </span>
  );
}

/** Lista cartões da sessão com edição (corrige captura errada na conferência). */
function SessionCardPaymentsEditor({
  cards,
  onUpdated,
}: {
  cards: CardPaymentInSession[];
  onUpdated: () => void;
}) {
  const qc = useQueryClient();
  const [edit, setEdit] = useState<CardPaymentInSession | null>(null);
  const [form, setForm] = useState({ paymentFormId: '', amount: '', installments: '1', authCode: '' });
  const [err, setErr] = useState<string | null>(null);

  const formsQ = useQuery({
    queryKey: ['payment-forms', 'card'],
    queryFn: () => api<PaymentForm[]>('/payment-forms?kind=CARD'),
    enabled: Boolean(edit),
  });

  const patch = useMutation({
    mutationFn: () =>
      api(`/card-transactions/${edit!.id}`, {
        method: 'PATCH',
        json: {
          paymentFormId: form.paymentFormId || undefined,
          amount: parseBrMoney(form.amount),
          installments: Number(form.installments) || 1,
          authCode: form.authCode || null,
        },
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['cash'] });
      qc.invalidateQueries({ queryKey: ['card-transactions'] });
      setEdit(null);
      setErr(null);
      onUpdated();
    },
    onError: (e: Error) => setErr(e.message),
  });

  if (!cards.length) return null;

  return (
    <div className="card" style={{ marginBottom: '1rem' }}>
      <strong style={{ display: 'block', marginBottom: '0.5rem', fontSize: '0.9rem' }}>
        Cartões nesta sessão
      </strong>
      <p style={{ margin: '0 0 0.5rem', fontSize: '0.8rem', color: 'var(--color-text-muted)' }}>
        Se houver erro na captura, edite a forma/valor antes de marcar a conferência.
      </p>
      <div className="cash-detail-stack">
        {cards.map((c) => (
          <div key={c.id} className="cash-detail-card">
            <div className="cash-detail-card__top">
              <div className="cash-detail-card__title">
                Venda #{c.saleNumber}
                <div className="cash-detail-card__sub" style={{ fontWeight: 500 }}>
                  {c.paymentFormName ?? 'Cartão'} · {cardBrandLabel(c.cardBrand)} ·{' '}
                  {cardOperationLabel(c.cardOperation)}
                </div>
              </div>
              <div className="cash-detail-card__value">{formatBRL(c.amount)}</div>
            </div>
            <div style={{ marginTop: '0.5rem' }}>
              <button
                type="button"
                className="btn btn-secondary btn-compact"
                style={{ width: '100%' }}
                onClick={() => {
                  setEdit(c);
                  setForm({
                    paymentFormId: c.paymentFormId ?? '',
                    amount: formatBrMoney(Number(c.amount) || 0),
                    installments: String(c.installments),
                    authCode: c.authCode ?? '',
                  });
                  setErr(null);
                }}
              >
                Editar
              </button>
            </div>
          </div>
        ))}
      </div>

      {edit && (
        <FormModalBackdrop onClose={() => setEdit(null)}>
          <div className="modal" role="dialog">
            <h2>Editar cartão — venda #{edit.saleNumber}</h2>
            {err && <div className="alert alert-error">{err}</div>}
            <div className="field">
              <label>Forma</label>
              <select
                value={form.paymentFormId}
                onChange={(e) => setForm((f) => ({ ...f, paymentFormId: e.target.value }))}
              >
                <option value="">—</option>
                {(formsQ.data ?? []).map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="form-row">
              <div className="field">
                <label>Valor (R$)</label>
                <NumericInput
                  money
                  min={0}
                  value={form.amount}
                  onChange={(raw) => setForm((f) => ({ ...f, amount: raw }))}
                  placeholder="0,00"
                />
              </div>
              <div className="field">
                <label>Parcelas</label>
                <input
                  value={form.installments}
                  onChange={(e) => setForm((f) => ({ ...f, installments: e.target.value }))}
                />
              </div>
            </div>
            <div className="field">
              <label>NSU / autorização</label>
              <input
                value={form.authCode}
                onChange={(e) => setForm((f) => ({ ...f, authCode: e.target.value }))}
              />
            </div>
            <div className="modal-actions">
              <button type="button" className="btn btn-secondary" onClick={() => setEdit(null)}>
                Cancelar
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={patch.isPending}
                onClick={() => patch.mutate()}
              >
                {patch.isPending ? 'Salvando…' : 'Salvar'}
              </button>
            </div>
          </div>
        </FormModalBackdrop>
      )}
    </div>
  );
}

function fmtDateTime(iso: string | null): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('pt-BR');
}

/** Data em uma linha e hora na outra — ocupa menos largura na tabela de caixa. */
function CompactSessionDatetime({ iso }: { iso: string | null }): ReactNode {
  if (!iso)
    return <span style={{ color: 'var(--color-text-muted)' }}>—</span>;
  const d = new Date(iso);
  const datePart = d.toLocaleDateString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
  });
  const timePart = d.toLocaleTimeString('pt-BR', {
    hour: '2-digit',
    minute: '2-digit',
  });
  const full = d.toLocaleString('pt-BR');
  return (
    <span className="cash-ss-datetime" title={full}>
      <span>{datePart}</span>
      <span>{timePart}</span>
    </span>
  );
}

function todayISO(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * Cartão do seletor de tipo de relatório no modal de impressão.
 */
function ModeCard({
  active,
  onClick,
  title,
  hint,
}: {
  active: boolean;
  onClick: () => void;
  title: string;
  hint: string;
}) {
  return (
    <button
      type="button"
      className={'print-mode-card' + (active ? ' is-active' : '')}
      onClick={onClick}
    >
      <strong>{title}</strong>
      <span>{hint}</span>
    </button>
  );
}

export function CashPage() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const manager = isManager();
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [draftSearch, setDraftSearch] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [filterErr, setFilterErr] = useState<string | null>(null);
  const [draftStatusFilter, setDraftStatusFilter] = useState<StatusFilter>('');
  const [draftControlMin, setDraftControlMin] = useState('');
  const [draftControlMax, setDraftControlMax] = useState('');
  const [draftPeriodFrom, setDraftPeriodFrom] = useState('');
  const [draftPeriodTo, setDraftPeriodTo] = useState('');
  const [appliedControlMin, setAppliedControlMin] = useState('');
  const [appliedControlMax, setAppliedControlMax] = useState('');
  const [appliedPeriodFrom, setAppliedPeriodFrom] = useState('');
  const [appliedPeriodTo, setAppliedPeriodTo] = useState('');
  const [detailId, setDetailId] = useState<string | null>(null);
  const [movOpenForId, setMovOpenForId] = useState<string | null>(null);
  const [movType, setMovType] = useState<'IN' | 'OUT'>('OUT');
  const [movOutKind, setMovOutKind] = useState<'WITHDRAWAL' | 'EXPENSE'>('WITHDRAWAL');
  const [movRefId, setMovRefId] = useState('');
  const [movAmount, setMovAmount] = useState('');
  const [movReason, setMovReason] = useState('');
  const [movErr, setMovErr] = useState<string | null>(null);
  const [printOpen, setPrintOpen] = useState(false);
  /** Datas em branco por padrão — só entram no filtro se o usuário preencher. */
  const [printFrom, setPrintFrom] = useState('');
  const [printTo, setPrintTo] = useState('');
  /** Tipo de saída: caixas (sessão+conferência) ou itens vendidos. */
  const [printKind, setPrintKind] = useState<'sessions' | 'items'>('sessions');
  const [printUserId, setPrintUserId] = useState<string>('');
  const [printControlFrom, setPrintControlFrom] = useState<string>('');
  const [printControlTo, setPrintControlTo] = useState<string>('');
  /** Status do caixa: ALL | OPEN | CLOSED | RECONCILED */
  const [printSessionStatus, setPrintSessionStatus] = useState<
    'ALL' | 'OPEN' | 'CLOSED' | 'RECONCILED'
  >('ALL');
  const [printItemsStatus, setPrintItemsStatus] = useState<'COMPLETED' | 'CANCELLED' | 'ALL'>(
    'COMPLETED',
  );
  const [printIncludeItems, setPrintIncludeItems] = useState(false);

  /**
   * Lista de operadores para o seletor "Caixa do dia de um operador".
   * Carregada sob demanda apenas para gerentes (caixa só vê o próprio).
   */
  const operatorsList = useQuery({
    queryKey: ['users'],
    queryFn: () => api<Array<{ id: string; name: string; email: string }>>('/users'),
    enabled: printOpen && manager,
    staleTime: 5 * 60_000,
  });

  const companyQ = useQuery({
    queryKey: ['company'],
    queryFn: () => api<{ cashExpenseInPresentedTotal?: boolean }>('/company'),
  });
  const includeExpenseInPresentedTotal = Boolean(companyQ.data?.cashExpenseInPresentedTotal);

  /** Intervalo atual de números de controle, para pré-preencher o modo Controle. */
  const controlRange = useQuery({
    queryKey: ['cash', 'control-range'],
    queryFn: () =>
      api<{ min: number | null; max: number | null; count: number }>('/cash/control-range'),
    enabled: printOpen,
    staleTime: 30_000,
  });

  function buildCashPrintQuery(): URLSearchParams | null {
    const qs = new URLSearchParams();
    if (printControlFrom.trim()) qs.set('controlFrom', printControlFrom.trim());
    if (printControlTo.trim()) qs.set('controlTo', printControlTo.trim());
    const hasControl = Boolean(printControlFrom.trim() || printControlTo.trim());
    const hasDate = Boolean(printFrom && printTo);
    // Só envia data se o usuário preencheu as duas; com controle sozinho, não restringe por dia.
    if (hasDate) {
      qs.set('from', printFrom);
      qs.set('to', printTo);
    }
    if (!hasControl && !hasDate) return null;
    if (printUserId) qs.set('userId', printUserId);
    if (printSessionStatus !== 'ALL') qs.set('status', printSessionStatus);
    if (printIncludeItems) qs.set('includeItems', '1');
    return qs;
  }

  const list = useQuery({
    queryKey: ['cash', 'sessions', statusFilter],
    queryFn: () =>
      api<CashSessionRow[]>(
        `/cash/sessions${statusFilter ? `?status=${statusFilter}` : ''}`,
      ),
    refetchOnMount: 'always',
  });

  const detail = useQuery({
    queryKey: ['cash', 'sessions', detailId, 'detail'],
    queryFn: () => api<SessionDetail>(`/cash/sessions/${detailId}`),
    enabled: !!detailId,
  });

  useEffect(() => {
    if (movType === 'IN') {
      setMovOutKind('WITHDRAWAL');
      setMovRefId('');
    }
  }, [movType]);

  const filtersActive =
    statusFilter !== '' ||
    controlRangeActive({ controlMin: appliedControlMin, controlMax: appliedControlMax }) ||
    appliedPeriodFrom.trim() !== '' ||
    appliedPeriodTo.trim() !== '';

  const filtered = useMemo(() => {
    let data = list.data ?? [];
    const term = appliedSearch.trim().toLowerCase();
    if (term) {
      data = data.filter((s) => {
        const name = s.user?.name?.toLowerCase() ?? '';
        const email = s.user?.email?.toLowerCase() ?? '';
        return name.includes(term) || email.includes(term);
      });
    }
    if (controlRangeActive({ controlMin: appliedControlMin, controlMax: appliedControlMax })) {
      data = data.filter((s) =>
        matchesControlValue(s.controlNumber, appliedControlMin, appliedControlMax),
      );
    }
    if (appliedPeriodFrom.trim() || appliedPeriodTo.trim()) {
      data = data.filter((s) =>
        dateInInclusiveRange(s.openedAt, appliedPeriodFrom, appliedPeriodTo),
      );
    }
    return [...data].sort(compareCashSessionsForList);
  }, [list.data, appliedSearch, appliedControlMin, appliedControlMax, appliedPeriodFrom, appliedPeriodTo]);

  const {
    page: sessionsPage,
    setPage: setSessionsPage,
    pageItems: sessionsPageItems,
    totalPages: sessionsTotalPages,
    totalItems: sessionsTotalItems,
  } = useListPagination(filtered, CASH_SESSIONS_PAGE_SIZE);

  /**
   * Caixa alvo do lançamento. O gerente pode movimentar o caixa aberto de
   * qualquer operador; por isso o `sessionId` vai explícito para a API.
   */
  const movTarget = useMemo(() => {
    if (!movOpenForId) return null;
    const fromList = (list.data ?? []).find((s) => s.id === movOpenForId);
    if (fromList) return fromList;
    const fromDetail = detail.data?.session;
    return fromDetail && fromDetail.id === movOpenForId ? fromDetail : null;
  }, [movOpenForId, list.data, detail.data]);

  const movement = useMutation({
    mutationFn: () => {
      const amount = parseBrMoney(movAmount) ?? 0;
      if (amount <= 0) {
        throw new Error('Informe um valor válido.');
      }
      if (movType === 'OUT' && movOutKind === 'EXPENSE' && !movRefId.trim()) {
        throw new Error('Selecione o centro de custo para despesas.');
      }
      const json: Record<string, unknown> = {
        type: movType,
        amount,
        reason: movReason.trim() || null,
        sessionId: movOpenForId,
      };
      if (movType === 'OUT') {
        if (movOutKind === 'EXPENSE') {
          json.method = 'EXPENSE';
          json.referentialAccountId = movRefId.trim();
        } else {
          json.method = null;
        }
      }
      return api<{ id: string }>('/cash/movement', {
        method: 'POST',
        json,
      });
    },
    onSuccess: (created) => {
      qc.invalidateQueries({ queryKey: ['cash', 'sessions'] });
      qc.invalidateQueries({ queryKey: ['cash', 'session'] });
      setMovAmount('');
      setMovReason('');
      setMovRefId('');
      setMovOutKind('WITHDRAWAL');
      setMovErr(null);
      setMovOpenForId(null);
      if (created?.id) queueCashMovementAutoPrint(created.id);
    },
    onError: (e: Error) => setMovErr(e.message),
  });

  return (
    <div className="page page-cash">
      <div className="cash-page-toolbar">
        <div>
          <h1 className="page-title">Caixa</h1>
          <p className="page-desc" style={{ marginBottom: 0 }}>
            {manager
              ? 'Visualize todos os caixas do tenant, abra detalhes para conferir vendas e produtos vendidos.'
              : 'Consulte seus caixas abertos e fechados, abra detalhes para conferir as vendas.'}
          </p>
        </div>
        <div className="cash-page-toolbar__actions">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => setPrintOpen(true)}
            title="Imprimir relatório de caixa"
          >
            🖨 Imprimir
          </button>
        </div>
      </div>

      <div className="crud-toolbar no-print" style={{ marginBottom: '0.75rem' }}>
        <div className="crud-toolbar-group crud-toolbar-primary-slot">
          {manager ? (
            <CrudSearchFilterLeading
              onSearch={() => {
                setDraftSearch(appliedSearch);
                setSearchOpen(true);
              }}
              onFilters={() => {
                setDraftStatusFilter(statusFilter);
                setDraftControlMin(appliedControlMin);
                setDraftControlMax(appliedControlMax);
                setDraftPeriodFrom(appliedPeriodFrom);
                setDraftPeriodTo(appliedPeriodTo);
                setFiltersOpen(true);
              }}
              filtersActive={filtersActive}
            />
          ) : (
            <button
              type="button"
              className={filtersActive ? 'btn btn-primary' : 'btn btn-secondary'}
              onClick={() => {
                setDraftStatusFilter(statusFilter);
                setDraftControlMin(appliedControlMin);
                setDraftControlMax(appliedControlMax);
                setDraftPeriodFrom(appliedPeriodFrom);
                setDraftPeriodTo(appliedPeriodTo);
                setFiltersOpen(true);
              }}
            >
              Filtros{filtersActive ? ' ●' : ''}
            </button>
          )}
        </div>
      </div>

      {manager && searchOpen && (
        <FormModalBackdrop className="no-print" onClose={() => setSearchOpen(false)}>
          <div className="modal" role="dialog" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 420 }}>
            <h2>Pesquisar caixas</h2>
            <p style={{ margin: '0 0 0.75rem', fontSize: '0.88rem', color: 'var(--color-text-secondary)' }}>
              Nome ou e-mail do operador (gerente).
            </p>
            <div className="field">
              <label htmlFor="cash-search-q">Termo</label>
              <input
                id="cash-search-q"
                type="text"
                inputMode="search"
                autoFocus
                value={draftSearch}
                onChange={(e) => setDraftSearch(e.target.value)}
                placeholder="Ex.: Maria, operador@…"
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
                  setSearchOpen(false);
                }}
              >
                Aplicar
              </button>
            </div>
          </div>
        </FormModalBackdrop>
      )}

      {filtersOpen && (
        <FormModalBackdrop className="no-print" onClose={() => setFiltersOpen(false)}>
          <div
            className="modal modal--filters-compact"
            role="dialog"
            onClick={(e) => e.stopPropagation()}
          >
            <h2>Filtros da listagem</h2>
            {filterErr ? <div className="alert alert-error">{filterErr}</div> : null}
            <FilterControlRangeFields
              idPrefix="cash"
              controlMin={draftControlMin}
              controlMax={draftControlMax}
              onControlMinChange={setDraftControlMin}
              onControlMaxChange={setDraftControlMax}
            />
            <FilterPeriodRangeFields
              idPrefix="cash"
              from={draftPeriodFrom}
              to={draftPeriodTo}
              onFromChange={setDraftPeriodFrom}
              onToChange={setDraftPeriodTo}
            />
            <div className="field filter-modal-row">
              <label htmlFor="cash-filter-status">Situação do caixa</label>
              <select
                id="cash-filter-status"
                value={draftStatusFilter}
                onChange={(e) => setDraftStatusFilter(e.target.value as StatusFilter)}
              >
                {STATUS_FILTERS.map((f) => (
                  <option key={f.value || 'ALL'} value={f.value}>
                    {f.label}
                  </option>
                ))}
              </select>
            </div>
            <FilterModalActions
              onClear={() => {
                setDraftStatusFilter('');
                setDraftControlMin('');
                setDraftControlMax('');
                setDraftPeriodFrom('');
                setDraftPeriodTo('');
                setStatusFilter('');
                setAppliedControlMin('');
                setAppliedControlMax('');
                setAppliedPeriodFrom('');
                setAppliedPeriodTo('');
                setFilterErr(null);
                setFiltersOpen(false);
              }}
              onCancel={() => setFiltersOpen(false)}
              onApply={() => {
                const periodErr = validateFilterPeriodRange(draftPeriodFrom, draftPeriodTo);
                if (periodErr) {
                  setFilterErr(periodErr);
                  return;
                }
                setFilterErr(null);
                const { from, to } = trimFilterPeriod(draftPeriodFrom, draftPeriodTo);
                setStatusFilter(draftStatusFilter);
                setAppliedControlMin(draftControlMin.trim());
                setAppliedControlMax(draftControlMax.trim());
                setAppliedPeriodFrom(from);
                setAppliedPeriodTo(to);
                setFiltersOpen(false);
              }}
            />
          </div>
        </FormModalBackdrop>
      )}

      <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
        {list.isLoading && (
          <div style={{ padding: '1.25rem', color: 'var(--color-text-secondary)' }}>
            Carregando caixas…
          </div>
        )}
        {list.isError && (
          <div className="alert alert-error" style={{ margin: '1rem' }}>
            {(list.error as Error)?.message ?? 'Erro ao carregar.'}
          </div>
        )}
        {!list.isLoading && !list.isError && (
          <div className="table-wrap table-wrap-cash-sessions">
            <table className="data-table cash-sessions-table">
              <colgroup>
                <col style={{ width: '5%' }} />
                <col style={{ width: '12%' }} />
                <col style={{ width: '6.5%' }} />
                <col style={{ width: '8%' }} />
                <col style={{ width: '8%' }} />
                <col style={{ width: '7%' }} />
                <col style={{ width: '10%' }} />
                <col style={{ width: '10%' }} />
                <col style={{ width: '8%' }} />
                <col style={{ width: '9%' }} />
                <col style={{ width: '8%' }} />
                <col style={{ width: '8.5%' }} />
              </colgroup>
              <thead>
                <tr>
                  <th>Nº</th>
                  <th>Operador</th>
                  <th>Estado</th>
                  <th title="Conferência pelo gerente">Conf.</th>
                  <th className="cash-ss-num">
                    Faturado
                    <br />
                    <span className="cash-ss-th-sub">Rec. caixa</span>
                  </th>
                  <th
                    className="cash-ss-num"
                    title="Diferença de conferência: declarado menos esperado (mesmo critério do detalhe)"
                  >
                    Dif.
                    <br />
                    conf.
                  </th>
                  <th title="Abertura do caixa">
                    Aberto
                    <br />
                    em
                  </th>
                  <th title="Fechado em">
                    Fechado
                    <br />
                    em
                  </th>
                  <th className="cash-ss-num" title="Saldo inicial">
                    Sd.
                    <br />
                    inicial
                  </th>
                  <th className="cash-ss-num" title="Suprimentos (+) e sangrias / retiradas (−)">
                    +/-
                    <br />
                    cx.
                  </th>
                  <th className="cash-ss-num" title="Saldo final declarado">
                    Sd.
                    <br />
                    final
                  </th>
                  <th className="col-actions cash-ss-num" title="Ir ao detalhe da sessão">
                    Ações
                  </th>
                </tr>
              </thead>
              <tbody>
                {sessionsTotalItems === 0 && (
                  <tr>
                    <td colSpan={12} style={{ padding: '1.5rem', textAlign: 'center', color: 'var(--color-text-secondary)' }}>
                      Nenhum caixa encontrado para este filtro.
                    </td>
                  </tr>
                )}
                {sessionsPageItems.map((s) => (
                  <tr key={s.id} className="cash-ss-row">
                    <td className="cash-ss-num" data-label="Nº">
                      <span
                        style={{
                          display: 'inline-block',
                          padding: '0.08rem 0.35rem',
                          background: 'var(--color-surface-elevated)',
                          border: '1px solid var(--color-border-strong)',
                          borderRadius: 5,
                          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
                          fontWeight: 700,
                          fontSize: '0.76rem',
                        }}
                        title={`ID: ${s.id}`}
                      >
                        #{s.controlNumber}
                      </span>
                    </td>
                    <td
                      className="cash-ss-col-operator"
                      data-label="Operador"
                      title={[s.user?.name, s.user?.email].filter(Boolean).join(' · ') || undefined}
                    >
                      <span className="cash-ss-operator-name">{s.user?.name ?? '—'}</span>
                      {s.user?.email ? <span className="cash-ss-operator-mail">{s.user.email}</span> : null}
                    </td>
                    <td data-label="Estado">
                      <span
                        className="cash-ss-chip"
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '0.18rem',
                          whiteSpace: 'nowrap',
                          verticalAlign: 'middle',
                          padding: '0.1rem 0.38rem',
                          borderRadius: '999px',
                          fontSize: '0.72rem',
                          fontWeight: 700,
                          lineHeight: 1.2,
                          maxWidth: '100%',
                          boxSizing: 'border-box',
                          background: s.status === 'OPEN' ? 'rgba(22,163,74,0.12)' : 'rgba(148,163,184,0.18)',
                          color: s.status === 'OPEN' ? '#15803d' : '#64748b',
                        }}
                      >
                        {s.status === 'OPEN' ? (
                          <>
                            <span aria-hidden style={{ lineHeight: 1 }}>
                              ●
                            </span>
                            Aberto
                          </>
                        ) : (
                          'Fechado'
                        )}
                      </span>
                    </td>
                    <td style={{ fontSize: '0.75rem', lineHeight: 1.2 }} data-label="Conferência">
                      {s.status === 'OPEN' ? (
                        <span style={{ color: 'var(--color-text-muted)' }}>—</span>
                      ) : s.reconciledAt ? (
                        <span
                          title={
                            [
                              'Conferido',
                              s.reconciledBy?.name ? `por ${s.reconciledBy.name}` : '',
                            ]
                              .filter(Boolean)
                              .join(' ')
                          }
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            whiteSpace: 'nowrap',
                            verticalAlign: 'middle',
                            padding: '0.1rem 0.38rem',
                            borderRadius: '999px',
                            fontSize: '0.7rem',
                            fontWeight: 700,
                            lineHeight: 1.15,
                            maxWidth: '100%',
                            overflow: 'hidden',
                            background: 'rgba(22,163,74,0.16)',
                            color: '#15803d',
                          }}
                        >
                          Conc.
                        </span>
                      ) : (
                        <span
                          title={manager ? 'Pendente de conferência' : 'Aguardando conferência'}
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            whiteSpace: 'nowrap',
                            verticalAlign: 'middle',
                            padding: '0.1rem 0.38rem',
                            borderRadius: '999px',
                            fontSize: '0.7rem',
                            fontWeight: 700,
                            lineHeight: 1.15,
                            maxWidth: '100%',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            background: 'rgba(234,179,8,0.18)',
                            color: '#a16207',
                          }}
                        >
                          {manager ? 'Pend.' : 'Aguard.'}
                        </span>
                      )}
                    </td>
                    <td className="cash-ss-num" style={{ fontWeight: 600 }} data-label="Faturado">
                      {formatBRL(s.totalCompletedSales)}
                      <span className="cash-ss-cell-sub">
                        {formatBRL(s.totalReceivedAtSale ?? s.totalCompletedSales)}
                      </span>
                    </td>
                    <td className="cash-ss-num" data-label="Dif. conf.">
                      {listReconciliationDiffCell(s.reconciliationDifference)}
                    </td>
                    <td data-label="Aberto em">
                      <CompactSessionDatetime iso={s.openedAt} />
                    </td>
                    <td data-label="Fechado em">
                      <CompactSessionDatetime iso={s.closedAt} />
                    </td>
                    <td className="cash-ss-num" data-label="Sd. inicial">
                      {formatBRL(s.openingBalance)}
                    </td>
                    <td className="cash-ss-num cash-ss-movements-cell" data-label="+/- cx.">
                      <span style={{ color: '#15803d' }}>+{formatBRL(s.movementsIn)}</span>
                      <br />
                      <span style={{ color: '#b91c1c' }}>−{formatBRL(s.movementsOut)}</span>
                    </td>
                    <td className="cash-ss-num" data-label="Sd. final">
                      {(() => {
                        const total = presentedTotalFromSession(
                          s.closingByMethod,
                          s.closingBalance,
                          { includeExpenseInPresentedTotal },
                        );
                        return total != null ? formatBRL(total) : '—';
                      })()}
                    </td>
                    <td className="col-actions cash-ss-num" data-label="">
                      <button
                        type="button"
                        className="btn btn-ghost cash-ss-details-btn"
                        title="Ver detalhes da sessão"
                        style={{ padding: '0.26rem 0.45rem', fontSize: '0.74rem', whiteSpace: 'nowrap' }}
                        onClick={() => setDetailId(s.id)}
                      >
                        Detalhes
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <ListPagination
              page={sessionsPage}
              totalPages={sessionsTotalPages}
              totalItems={sessionsTotalItems}
              pageSize={CASH_SESSIONS_PAGE_SIZE}
              onPageChange={setSessionsPage}
              itemLabel="caixa(s)"
            />
          </div>
        )}
      </div>

      {detailId && (
        <SessionDetailDrawer
          detail={detail.data}
          loading={detail.isLoading}
          error={detail.isError ? (detail.error as Error).message : null}
          onClose={() => setDetailId(null)}
          onRefresh={() => {
            void list.refetch();
            void detail.refetch();
          }}
          onOpenMovement={(sessionId) => {
            setMovOpenForId(sessionId);
            setMovType('OUT');
            setMovOutKind('WITHDRAWAL');
            setMovRefId('');
            setMovAmount('');
            setMovReason('');
            setMovErr(null);
          }}
        />
      )}

      {printOpen && (
        <div
          className="modal-backdrop"
          role="presentation"
          onClick={() => setPrintOpen(false)}
        >
          <div
            className="modal"
            role="dialog"
            onClick={(e) => e.stopPropagation()}
            style={{ maxWidth: 560 }}
          >
            <h2>Imprimir caixa</h2>
            <p style={{ marginTop: 0, fontSize: '0.88rem', color: 'var(--color-text-secondary)' }}>
              Preencha só o que quiser filtrar. Campos em branco são ignorados — controle e data
              só se combinam se ambos forem informados.
            </p>

            <div className="print-modes" style={{ gridTemplateColumns: '1fr 1fr' }}>
              <ModeCard
                active={printKind === 'sessions'}
                onClick={() => setPrintKind('sessions')}
                title="Caixas"
                hint="Abertura, fechamento e conferência"
              />
              <ModeCard
                active={printKind === 'items'}
                onClick={() => setPrintKind('items')}
                title="Itens vendidos"
                hint="Detalhe das vendas"
              />
            </div>

            <div className="print-mode-panel">
              <div className="form-row" style={{ alignItems: 'flex-end' }}>
                <div className="field" style={{ flex: 1, marginBottom: 0 }}>
                  <label htmlFor="print-control-from">Controle mín.</label>
                  <NumericInput
                    id="print-control-from"
                    integer
                    min={1}
                    placeholder={controlRange.data?.min ? `#${controlRange.data.min}` : '#1'}
                    value={printControlFrom}
                    onChange={(raw) => setPrintControlFrom(raw)}
                  />
                </div>
                <div className="field" style={{ flex: 1, marginBottom: 0 }}>
                  <label htmlFor="print-control-to">Controle máx.</label>
                  <NumericInput
                    id="print-control-to"
                    integer
                    min={1}
                    placeholder={controlRange.data?.max ? `#${controlRange.data.max}` : '#999'}
                    value={printControlTo}
                    onChange={(raw) => setPrintControlTo(raw)}
                  />
                </div>
              </div>

              <div className="form-row" style={{ alignItems: 'flex-end', marginTop: '0.45rem' }}>
                <div className="field" style={{ flex: 1, marginBottom: 0 }}>
                  <label htmlFor="print-from">Data inicial</label>
                  <input
                    id="print-from"
                    type="date"
                    value={printFrom}
                    onChange={(e) => setPrintFrom(e.target.value)}
                  />
                </div>
                <div className="field" style={{ flex: 1, marginBottom: 0 }}>
                  <label htmlFor="print-to">Data final</label>
                  <input
                    id="print-to"
                    type="date"
                    value={printTo}
                    onChange={(e) => setPrintTo(e.target.value)}
                  />
                </div>
              </div>

              <div className="form-row" style={{ alignItems: 'flex-end', marginTop: '0.45rem' }}>
                {manager && (
                  <div className="field" style={{ flex: 2, marginBottom: 0 }}>
                    <label htmlFor="print-user">Funcionário</label>
                    <select
                      id="print-user"
                      value={printUserId}
                      onChange={(e) => setPrintUserId(e.target.value)}
                    >
                      <option value="">Todos</option>
                      {(operatorsList.data ?? []).map((u) => (
                        <option key={u.id} value={u.id}>
                          {u.name}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
                {printKind === 'sessions' ? (
                  <div className="field" style={{ flex: 1, marginBottom: 0 }}>
                    <label htmlFor="print-session-status">Status do caixa</label>
                    <select
                      id="print-session-status"
                      value={printSessionStatus}
                      onChange={(e) =>
                        setPrintSessionStatus(
                          e.target.value as 'ALL' | 'OPEN' | 'CLOSED' | 'RECONCILED',
                        )
                      }
                    >
                      <option value="ALL">Todos</option>
                      <option value="OPEN">Aberto</option>
                      <option value="CLOSED">Fechado</option>
                      <option value="RECONCILED">Conferido</option>
                    </select>
                  </div>
                ) : (
                  <div className="field" style={{ flex: 1, marginBottom: 0 }}>
                    <label htmlFor="print-items-status">Status da venda</label>
                    <select
                      id="print-items-status"
                      value={printItemsStatus}
                      onChange={(e) =>
                        setPrintItemsStatus(e.target.value as 'COMPLETED' | 'CANCELLED' | 'ALL')
                      }
                    >
                      <option value="COMPLETED">Concluídas</option>
                      <option value="CANCELLED">Canceladas</option>
                      <option value="ALL">Todas</option>
                    </select>
                  </div>
                )}
              </div>

              {printKind === 'sessions' && (
                <label
                  className="print-mode-check"
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '0.45rem',
                    marginTop: '0.65rem',
                    fontSize: '0.88rem',
                    cursor: 'pointer',
                    userSelect: 'none',
                  }}
                >
                  <input
                    type="checkbox"
                    checked={printIncludeItems}
                    onChange={(e) => setPrintIncludeItems(e.target.checked)}
                  />
                  Incluir itens vendidos no relatório
                </label>
              )}

              {controlRange.data && (
                <p style={{ margin: '0.55rem 0 0', fontSize: '0.78rem', color: 'var(--color-text-muted)' }}>
                  Controles no sistema: #{controlRange.data.min ?? '—'} a #{controlRange.data.max ?? '—'} (
                  {controlRange.data.count})
                </p>
              )}

              <div className="print-mode-actions">
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => {
                    const t = todayISO();
                    setPrintFrom(t);
                    setPrintTo(t);
                  }}
                >
                  Hoje
                </button>
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => {
                    setPrintFrom('');
                    setPrintTo('');
                    setPrintControlFrom('');
                    setPrintControlTo('');
                    setPrintUserId('');
                    setPrintSessionStatus('ALL');
                    setPrintItemsStatus('COMPLETED');
                    setPrintIncludeItems(false);
                  }}
                >
                  Limpar
                </button>
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => {
                    if (controlRange.data?.min != null) {
                      setPrintControlFrom(String(controlRange.data.min));
                    }
                    if (controlRange.data?.max != null) {
                      setPrintControlTo(String(controlRange.data.max));
                    }
                  }}
                >
                  Todos os controles
                </button>
                <div style={{ flex: 1 }} />
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={
                    !(printControlFrom.trim() || printControlTo.trim()) &&
                    !(printFrom && printTo)
                  }
                  onClick={() => {
                    if (printKind === 'items') {
                      const qs = new URLSearchParams({ status: printItemsStatus });
                      if (printControlFrom.trim()) qs.set('controlFrom', printControlFrom.trim());
                      if (printControlTo.trim()) qs.set('controlTo', printControlTo.trim());
                      const hasControl = Boolean(
                        printControlFrom.trim() || printControlTo.trim(),
                      );
                      const hasDate = Boolean(printFrom && printTo);
                      if (hasDate) {
                        qs.set('from', printFrom);
                        qs.set('to', printTo);
                      }
                      if (!hasControl && !hasDate) return;
                      if (printUserId) qs.set('userId', printUserId);
                      navigate(`/caixa/impressao/itens?${qs.toString()}`);
                      return;
                    }
                    const qs = buildCashPrintQuery();
                    if (!qs) return;
                    navigate(`/caixa/impressao?${qs.toString()}`);
                  }}
                >
                  Gerar relatório
                </button>
              </div>
            </div>

            <div className="modal-actions">
              <button type="button" className="btn btn-ghost" onClick={() => setPrintOpen(false)}>
                Fechar
              </button>
            </div>
          </div>
        </div>
      )}

      {movOpenForId && (
        <FormModalBackdrop className="modal-backdrop--cadastro" onClose={() => setMovOpenForId(null)}>
          <div
            className="modal form-cadastro-modal form-cadastro-modal--sm"
            role="dialog"
            onClick={(e) => e.stopPropagation()}
          >
            <h2>
              Movimentar caixa
              {movTarget ? ` #${movTarget.controlNumber}` : ''}
            </h2>
            <p style={{ marginTop: 0, color: 'var(--color-text-secondary)', fontSize: '0.88rem' }}>
              Lance sangria, suprimento ou <strong>despesa</strong> (com centro de custo do plano
              referencial){' '}
              {movTarget?.user?.name ? (
                <>
                  no caixa de <strong>{movTarget.user.name}</strong>.
                </>
              ) : (
                'no caixa selecionado.'
              )}{' '}
              {manager
                ? 'Como gerente, você pode lançar em qualquer caixa aberto.'
                : 'Operadores só podem movimentar o próprio caixa.'}
            </p>
            {movErr && <div className="alert alert-error">{movErr}</div>}
            <div className="form-row">
              <div className="field">
                <label>Tipo</label>
                <select
                  value={movType}
                  onChange={(e) => setMovType(e.target.value as 'IN' | 'OUT')}
                >
                  <option value="OUT">Saída</option>
                  <option value="IN">Entrada (suprimento)</option>
                </select>
              </div>
              {movType === 'OUT' && (
                <div className="field">
                  <label>Saída</label>
                  <select
                    value={movOutKind}
                    onChange={(e) =>
                      setMovOutKind(e.target.value as 'WITHDRAWAL' | 'EXPENSE')
                    }
                  >
                    <option value="WITHDRAWAL">Sangria</option>
                    <option value="EXPENSE">Despesa (centro de custo)</option>
                  </select>
                </div>
              )}
              <div className="field">
                <label>Valor (R$)</label>
                <NumericInput
                  money
                  value={movAmount}
                  onChange={(raw) => setMovAmount(raw)}
                  min={0}
                  placeholder="0,00"
                  autoFocus
                />
              </div>
            </div>
            {movType === 'OUT' && movOutKind === 'EXPENSE' && (
              <CostCenterSelect
                flow="EXPENSE"
                id="cash-mov-cost-center"
                value={movRefId}
                onChange={setMovRefId}
                allowEmpty={false}
                emptyLabel="— Selecione —"
                label="Centro de custo *"
              />
            )}
            <div className="field">
              <label>Observações</label>
              <input value={movReason} onChange={(e) => setMovReason(e.target.value)} />
            </div>
            <div className="modal-actions">
              <button type="button" className="btn btn-secondary" onClick={() => setMovOpenForId(null)}>
                Cancelar
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={movement.isPending}
                onClick={() => movement.mutate()}
              >
                Registrar
              </button>
            </div>
          </div>
        </FormModalBackdrop>
      )}
    </div>
  );
}

type CashReconRow = {
  key: string;
  expectedFinal: number;
  declaredVal: number | null;
  diff: number | null;
};

/** Formas de pagamento na conferência (despesas têm bloco próprio abaixo). */
const RECON_PAYMENT_METHOD_KEYS = [
  'CASH',
  'CARD',
  'PIX',
  'CREDIT',
  'REQUISITION',
  'OTHER',
] as const;
const RECON_MANAGEABLE_METHOD_KEYS = [...RECON_PAYMENT_METHOD_KEYS, 'EXPENSE'] as const;

function createEmptyExpenseLine(): {
  uid: string;
  amount: string;
  notes: string;
  referentialAccountId: string;
  cashMovementId?: string;
} {
  return {
    uid: crypto.randomUUID(),
    amount: '',
    notes: '',
    referentialAccountId: '',
  };
}

function sortReconMethodKeys(keys: string[]): string[] {
  const order = [...RECON_MANAGEABLE_METHOD_KEYS];
  return [...keys].sort((a, b) => {
    const ia = order.indexOf(a as (typeof RECON_MANAGEABLE_METHOD_KEYS)[number]);
    const ib = order.indexOf(b as (typeof RECON_MANAGEABLE_METHOD_KEYS)[number]);
    if (ia === -1 && ib === -1) return a.localeCompare(b);
    if (ia === -1) return 1;
    if (ib === -1) return -1;
    return ia - ib;
  });
}

function buildCashReconciliationRows(
  session: SessionDetail['session'],
  expected: Record<string, number>,
): CashReconRow[] {
  const declared = session.closingByMethod ?? null;
  const methodKeys = Array.from(
    new Set([...Object.keys(expected), ...Object.keys(declared ?? {}), 'CASH']),
  );
  if (methodKeys.length === 0) return [];
  const opening = parseFloat(session.openingBalance) || 0;
  const rows = methodKeys.map((key) => {
    const expectedFinal = expectedFinalForReconKey(key, expected, opening);
    const rawDeclared = declared ? declared[key] : null;
    const declaredVal =
      rawDeclared == null
        ? null
        : typeof rawDeclared === 'number'
          ? rawDeclared
          : parseBrMoney(String(rawDeclared));
    const diff = declaredVal == null ? null : declaredVal - expectedFinal;
    return { key, expectedFinal, declaredVal, diff };
  });
  return sortReconMethodKeys(
    rows.filter((r) => r.expectedFinal > 0 || r.declaredVal != null).map((r) => r.key),
  ).map((key) => rows.find((r) => r.key === key)!);
}

/** Linhas editáveis: movimentações apuradas + o que já veio no fechamento + linhas extras do gerente. */
function mergeManagerReconciliationKeys(
  visibleRows: CashReconRow[],
  closingByMethod: Record<string, number | string> | null | undefined,
  addedMethodKeys: string[],
): string[] {
  const s = new Set<string>();
  for (const r of visibleRows) s.add(r.key);
  if (closingByMethod && typeof closingByMethod === 'object') {
    for (const k of Object.keys(closingByMethod)) s.add(k);
  }
  for (const k of addedMethodKeys) s.add(k);
  return sortReconMethodKeys([...s]);
}

function ManagerCashReconciliation({
  session,
  expected,
  movementBreakdown,
  includeExpenseInPresentedTotal,
  onUpdated,
}: {
  session: SessionDetail['session'];
  expected: Record<string, number>;
  movementBreakdown?: CashMovementBreakdown;
  includeExpenseInPresentedTotal: boolean;
  onUpdated: () => void;
}) {
  const qc = useQueryClient();
  const [notes, setNotes] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [addedMethodKeys, setAddedMethodKeys] = useState<string[]>([]);
  const [pickToAdd, setPickToAdd] = useState('');
  const [confirmReconcile, setConfirmReconcile] = useState(false);
  const [confirmUnreconcile, setConfirmUnreconcile] = useState(false);

  useEffect(() => {
    setAddedMethodKeys([]);
    setPickToAdd('');
    setConfirmReconcile(false);
    setConfirmUnreconcile(false);
  }, [session.id]);

  const visible = useMemo(() => buildCashReconciliationRows(session, expected), [session, expected]);

  const declJson = useMemo(() => JSON.stringify(session.closingByMethod ?? {}), [session.closingByMethod]);

  const opening = useMemo(() => parseFloat(session.openingBalance) || 0, [session.openingBalance]);

  const mergedKeys = useMemo(
    () =>
      mergeManagerReconciliationKeys(visible, session.closingByMethod, addedMethodKeys),
    [visible, session.closingByMethod, addedMethodKeys],
  );

  const [draft, setDraft] = useState<Record<string, string>>({});

  type ExpenseLineDraft = {
    uid: string;
    amount: string;
    notes: string;
    referentialAccountId: string;
    cashMovementId?: string;
  };

  const [expenseLineDrafts, setExpenseLineDrafts] = useState<ExpenseLineDraft[]>([]);

  const reconciliationExpenseSig = useMemo(
    () => JSON.stringify(session.reconciliationExpenseDetails ?? null),
    [session.reconciliationExpenseDetails],
  );

  /** Somatório das linhas de despesa com valor numérico &gt; 0 (feedback na UI). */
  const expenseDetailedSumPositive = useMemo(() => {
    let sum = 0;
    for (const row of expenseLineDrafts) {
      const n = parseBrMoney(row.amount);
      if (n != null && n > 0) sum += Math.round(n * 100) / 100;
    }
    return Math.round(sum * 100) / 100;
  }, [expenseLineDrafts]);

  const paymentMethodKeys = useMemo(
    () => mergedKeys.filter((k) => k !== 'EXPENSE'),
    [mergedKeys],
  );

  /** Linhas de despesa com valor válido + centro — usadas no salvamento. */
  const expenseCompleteDraftLines = useMemo(
    () =>
      expenseLineDrafts.filter((r) => {
        const n = parseBrMoney(r.amount);
        return n != null && n > 0 && r.referentialAccountId.trim() !== '';
      }),
    [expenseLineDrafts],
  );

  const hasCommittedExpenseLines = expenseCompleteDraftLines.length > 0;

  function addExpenseLine() {
    setExpenseLineDrafts((rows) => [...rows, createEmptyExpenseLine()]);
  }

  function buildDeclaredAmountsPayload():
    | {
        closingByMethod: Record<string, number>;
        reconciliationExpenseDetails?: unknown | null;
      }
    | null {
    const closingByMethod: Record<string, number> = {};

    let expenseDetailPayload: Array<{
      amount: number;
      notes: string | null;
      referentialAccountId: string;
      cashMovementId?: string;
    }> | null = null;

    if (expenseLineDrafts.length > 0) {
      const candidateRows = expenseLineDrafts.filter((r) => {
        const amt = r.amount.trim();
        const cc = r.referentialAccountId.trim();
        const nt = r.notes.trim();
        return amt !== '' || cc !== '' || nt !== '';
      });
      const completeRows = candidateRows.filter((r) => {
        const n = parseBrMoney(r.amount);
        return n != null && n > 0 && r.referentialAccountId.trim() !== '';
      });
      if (candidateRows.length > completeRows.length) {
        setErr('Preencha valor e centro de custo em cada despesa, ou remova a linha.');
        return null;
      }
      if (completeRows.length > 0) {
        expenseDetailPayload = completeRows.map((r) => {
          const amt = parseBrMoney(r.amount) ?? 0;
          const rounded = Math.round(amt * 100) / 100;
          const nt = r.notes.trim();
          return {
            amount: rounded,
            notes: nt !== '' ? nt : null,
            referentialAccountId: r.referentialAccountId.trim(),
            ...(r.cashMovementId?.trim() ? { cashMovementId: r.cashMovementId.trim() } : {}),
          };
        });
      }
    }

    let expenseTotalFromLines: number | null = null;
    if (expenseDetailPayload?.length) {
      expenseTotalFromLines = expenseDetailPayload.reduce((a, b) => a + b.amount, 0);
      expenseTotalFromLines = Math.round(expenseTotalFromLines * 100) / 100;
    }

    for (const key of mergedKeys) {
      if (key === 'EXPENSE') continue;
      const raw = (draft[key] ?? '').trim();
      if (raw === '') continue;
      const n = parseBrMoney(raw);
      if (n == null || n < 0) {
        setErr(`Valor inválido em ${PAYMENT_LABELS[key] ?? key}.`);
        return null;
      }
      closingByMethod[key] = Math.round(n * 100) / 100;
    }
    if (expenseTotalFromLines != null) {
      closingByMethod.EXPENSE = expenseTotalFromLines;
    }
    if (Object.keys(closingByMethod).length === 0) {
      setErr('Informe ao menos um valor nos apresentados (ou mantenha linhas já preenchidas).');
      return null;
    }
    const reconciliationExpenseDetails: unknown | null =
      expenseDetailPayload?.length ? expenseDetailPayload : null;
    setErr(null);
    return { closingByMethod, reconciliationExpenseDetails };
  }

  /** Declarado oficial no servidor — não ressincroniza a cada recálculo do esperado (apaga a digitação). */
  useEffect(() => {
    const decl = session.closingByMethod;
    const keys = mergeManagerReconciliationKeys(
      buildCashReconciliationRows(session, expected),
      decl,
      [],
    );
    const next: Record<string, string> = {};
    for (const k of keys) {
      const raw = decl?.[k];
      const n = raw == null ? null : parseBrMoney(typeof raw === 'number' ? raw : String(raw));
      next[k] = n == null ? '' : formatBrMoney(n);
    }
    setDraft(next);
    setAddedMethodKeys([]);
    // expected/abertura ficam de fora de propósito: o rascunho local não pode
    // ser zerado enquanto o gerente ainda está digitando os apresentados.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- só o declarado oficial
  }, [session.id, session.reconciledAt, declJson]);

  useEffect(() => {
    const raw = session.reconciliationExpenseDetails;
    if (Array.isArray(raw) && raw.length > 0) {
      setExpenseLineDrafts(
        raw.map((row) => ({
          uid: crypto.randomUUID(),
          amount: (() => {
            const n =
              typeof row.amount === 'number' && Number.isFinite(row.amount)
                ? row.amount
                : parseBrMoney(row.amount != null ? String(row.amount) : '');
            return n == null ? '' : formatBrMoney(n);
          })(),
          notes: row.notes ? String(row.notes) : '',
          referentialAccountId: row.referentialAccountId ? String(row.referentialAccountId) : '',
          ...(row.cashMovementId ? { cashMovementId: String(row.cashMovementId) } : {}),
        })),
      );
      return;
    }
    const expRaw = session.closingByMethod?.EXPENSE;
    if (expRaw != null && String(expRaw).trim() !== '') {
      setExpenseLineDrafts([
        {
          uid: crypto.randomUUID(),
          amount: (() => {
            const n = parseBrMoney(typeof expRaw === 'number' ? expRaw : String(expRaw));
            return n == null ? '' : formatBrMoney(n);
          })(),
          notes: '',
          referentialAccountId: '',
        },
      ]);
    } else {
      setExpenseLineDrafts([]);
    }
  }, [session.id, reconciliationExpenseSig, declJson]);

  /** Linhas extras incluídas pelo gerente (antes de gravar ou após servidor sem esse campo). */
  useEffect(() => {
    if (addedMethodKeys.length === 0) return;
    const decl = session.closingByMethod;
    setDraft((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const k of addedMethodKeys) {
        if (!(k in next)) {
          const raw = decl?.[k];
          const n = raw == null ? null : parseBrMoney(typeof raw === 'number' ? raw : String(raw));
          next[k] = n == null ? '' : formatBrMoney(n);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [addedMethodKeys.join('|'), declJson]);

  const patchDeclared = useMutation({
    mutationFn: (payload: {
      closingByMethod: Record<string, number>;
      reconciliationExpenseDetails?: unknown | null;
    }) => {
      const json: Record<string, unknown> = { closingByMethod: payload.closingByMethod };
      if (payload.reconciliationExpenseDetails !== undefined) {
        json.reconciliationExpenseDetails = payload.reconciliationExpenseDetails;
      }
      return api(`/cash/sessions/${session.id}/declared-amounts`, {
        method: 'PATCH',
        json,
      });
    },
    onSuccess: () => {
      setErr(null);
      void qc.invalidateQueries({ queryKey: ['financial-overview'] });
      onUpdated();
    },
    onError: (e: Error) => setErr(e.message),
  });

  const reconcile = useMutation({
    mutationFn: () =>
      api(`/cash/sessions/${session.id}/reconcile`, {
        method: 'POST',
        json: { notes: notes.trim() || null },
      }),
    onSuccess: () => {
      setErr(null);
      setNotes('');
      onUpdated();
    },
    onError: (e: Error) => setErr(e.message),
  });

  const unreconcile = useMutation({
    mutationFn: () => api(`/cash/sessions/${session.id}/unreconcile`, { method: 'POST' }),
    onSuccess: () => {
      setErr(null);
      onUpdated();
    },
    onError: (e: Error) => setErr(e.message),
  });

  const availableToAdd = useMemo(
    () => RECON_PAYMENT_METHOD_KEYS.filter((k) => !mergedKeys.includes(k)),
    [mergedKeys],
  );

  if (!isManager()) return null;
  if (session.status !== 'CLOSED') return null;

  if (session.reconciledAt) {
    return (
      <div className="card" style={{ marginBottom: '1rem', padding: '0.9rem 1rem' }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            justifyContent: 'space-between',
            gap: '1rem',
            flexWrap: 'wrap',
          }}
        >
          <div>
            <strong style={{ fontSize: '0.92rem', color: '#15803d' }}>Conferência finalizada</strong>
            <p style={{ margin: '0.35rem 0 0', fontSize: '0.82rem', color: 'var(--color-text-secondary)' }}>
              Conferido em <strong>{fmtDateTime(session.reconciledAt)}</strong>
              {session.reconciledBy ? (
                <>
                  {' '}
                  por <strong>{session.reconciledBy.name}</strong>
                </>
              ) : null}
              .
            </p>
            {session.reconciliationNotes ? (
              <p style={{ margin: '0.5rem 0 0', fontSize: '0.85rem', whiteSpace: 'pre-wrap' }}>
                <em>Notas da conferência:</em> {session.reconciliationNotes}
              </p>
            ) : null}
          </div>
          {confirmUnreconcile ? (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem', alignItems: 'center' }}>
              <span style={{ fontSize: '0.8rem', color: '#9a3412' }}>
                Reabrir conferência? Os apresentados poderão ser alterados.
              </span>
              <button
                type="button"
                className="btn btn-ghost"
                disabled={unreconcile.isPending}
                onClick={() => setConfirmUnreconcile(false)}
              >
                Voltar
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                style={{ fontSize: '0.82rem' }}
                disabled={unreconcile.isPending}
                onClick={() => {
                  setConfirmUnreconcile(false);
                  unreconcile.mutate();
                }}
              >
                {unreconcile.isPending ? 'Reabrindo…' : 'Confirmar'}
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="btn btn-secondary"
              style={{ fontSize: '0.82rem' }}
              disabled={unreconcile.isPending}
              onClick={() => setConfirmUnreconcile(true)}
            >
              Reabrir conferência
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="card" style={{ marginBottom: '1rem', padding: '0.9rem 1rem' }}>
      <strong style={{ fontSize: '0.92rem' }}>Conferência do gerente</strong>
      <p style={{ margin: '0.35rem 0 0.75rem', fontSize: '0.8rem', color: 'var(--color-text-muted)' }}>
        Informe o que foi contado em cada forma de pagamento. Despesas são opcionais
        {includeExpenseInPresentedTotal
          ? ' e, neste estabelecimento, somam junto com o dinheiro no total apresentado.'
          : ' e ficam separadas do total apresentado.'}
      </p>
      {err && (
        <div className="alert alert-error" style={{ marginBottom: '0.65rem' }}>
          {err}
        </div>
      )}
      <div style={{ display: 'grid', gap: '0.5rem', marginBottom: '0.65rem' }}>
        {paymentMethodKeys.map((key) => {
          const exp = expectedFinalForReconKey(key, expected, opening);
          const isManualExtra = addedMethodKeys.includes(key);
          return (
            <div
              key={key}
              className="mgr-recon-row"
              style={{
                display: 'grid',
                gridTemplateColumns: isManualExtra ? 'minmax(0,1fr) auto auto' : 'minmax(0,1fr) auto',
                gap: '0.5rem',
                alignItems: 'center',
                fontSize: '0.85rem',
              }}
            >
              <div>
                <span style={{ fontWeight: 600 }}>{PAYMENT_LABELS[key] ?? key}</span>
                <span
                  style={{
                    display: 'block',
                    fontSize: '0.75rem',
                    color: 'var(--color-text-muted)',
                  }}
                >
                  Esperado (referência) <strong>{formatBRL(exp)}</strong>
                  {key === 'CASH' ? <> · {formatCashExpectedHint(opening, movementBreakdown)}</> : null}
                </span>
              </div>
              {isManualExtra ? (
                <button
                  type="button"
                  className="btn btn-ghost"
                  title="Remover linha só desta conferência."
                  disabled={patchDeclared.isPending}
                  style={{ padding: '0.2rem 0.45rem', fontSize: '0.76rem', color: '#b91c1c' }}
                  onClick={() => {
                    setAddedMethodKeys((a) => a.filter((x) => x !== key));
                    setDraft((d) => {
                      const n = { ...d };
                      delete n[key];
                      return n;
                    });
                  }}
                >
                  Remover
                </button>
              ) : null}
              <label
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'flex-end',
                  gap: '0.35rem',
                }}
              >
                <span aria-hidden="true" style={{ fontSize: '0.82rem', fontWeight: 600, color: 'var(--color-text-muted)' }}>
                  R$
                </span>
                <NumericInput
                  aria-label={`Apresentado ${PAYMENT_LABELS[key] ?? key}`}
                  money
                  min={0}
                  value={draft[key] ?? ''}
                  onChange={(raw) => setDraft((prev) => ({ ...prev, [key]: raw }))}
                  placeholder="0,00"
                  selectOnFocus
                  style={{
                    width: 110,
                    padding: '0.4rem 0.5rem',
                    textAlign: 'right',
                    borderRadius: 6,
                    border: '1px solid var(--color-border-strong)',
                    fontSize: '0.9rem',
                  }}
                />
              </label>
            </div>
          );
        })}
      </div>

      <div
        style={{
          marginBottom: '0.75rem',
          padding: '0.75rem',
          borderRadius: 8,
          border: '1px solid var(--color-border-strong)',
          background: 'rgba(148,163,184,0.05)',
        }}
      >
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '0.5rem',
            marginBottom: expenseLineDrafts.length > 0 ? '0.55rem' : 0,
          }}
        >
          <div>
            <strong style={{ fontSize: '0.85rem' }}>Despesas do caixa</strong>
            <span
              style={{
                display: 'block',
                fontSize: '0.74rem',
                color: 'var(--color-text-muted)',
                marginTop: '0.15rem',
              }}
            >
              Opcional · valor + centro de custo · {expensePresentedTotalHint(includeExpenseInPresentedTotal)}
            </span>
          </div>
          {hasCommittedExpenseLines ? (
            <strong style={{ fontSize: '0.9rem', fontVariantNumeric: 'tabular-nums' }}>
              Total {formatBRL(expenseDetailedSumPositive)}
            </strong>
          ) : null}
        </div>

        {expenseLineDrafts.length > 0 ? (
          <div style={{ display: 'grid', gap: '0.45rem' }}>
            <div
              className="mgr-expense-head"
              style={{
                display: 'grid',
                gridTemplateColumns: 'minmax(72px, 88px) minmax(0, 1fr) minmax(0, 1fr) auto',
                gap: '0.4rem',
                fontSize: '0.72rem',
                color: 'var(--color-text-muted)',
                paddingBottom: '0.15rem',
              }}
            >
              <span>Valor</span>
              <span>Centro de custo</span>
              <span>Observação</span>
              <span aria-hidden="true" style={{ width: 28 }} />
            </div>
            {expenseLineDrafts.map((row) => (
              <div
                key={row.uid}
                className="mgr-expense-row"
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'minmax(72px, 88px) minmax(0, 1fr) minmax(0, 1fr) auto',
                  gap: '0.4rem',
                  alignItems: 'center',
                }}
              >
                <NumericInput
                  money
                  min={0}
                  value={row.amount}
                  onChange={(raw) =>
                    setExpenseLineDrafts((prev) =>
                      prev.map((r) => (r.uid === row.uid ? { ...r, amount: raw } : r)),
                    )
                  }
                  placeholder="0,00"
                  selectOnFocus
                  disabled={patchDeclared.isPending}
                  style={{
                    padding: '0.38rem 0.45rem',
                    borderRadius: 6,
                    border: '1px solid var(--color-border-strong)',
                    fontSize: '0.85rem',
                    textAlign: 'right',
                    width: '100%',
                  }}
                />
                <CostCenterSelect
                  id={`exp-line-cc-${row.uid}`}
                  flow="EXPENSE"
                  label=""
                  emptyLabel="Selecionar…"
                  allowEmpty={true}
                  value={row.referentialAccountId}
                  onChange={(id) =>
                    setExpenseLineDrafts((prev) =>
                      prev.map((r) => (r.uid === row.uid ? { ...r, referentialAccountId: id } : r)),
                    )
                  }
                  disabled={patchDeclared.isPending}
                />
                <input
                  value={row.notes}
                  onChange={(e) =>
                    setExpenseLineDrafts((prev) =>
                      prev.map((r) => (r.uid === row.uid ? { ...r, notes: e.target.value } : r)),
                    )
                  }
                  placeholder="Opcional"
                  disabled={patchDeclared.isPending}
                  style={{
                    padding: '0.38rem 0.45rem',
                    borderRadius: 6,
                    border: '1px solid var(--color-border-strong)',
                    fontSize: '0.85rem',
                    width: '100%',
                  }}
                />
                <button
                  type="button"
                  className="btn btn-ghost"
                  title="Remover despesa"
                  disabled={patchDeclared.isPending}
                  style={{ padding: '0.2rem 0.45rem', fontSize: '1rem', color: '#b91c1c', lineHeight: 1 }}
                  onClick={() =>
                    setExpenseLineDrafts((prev) => prev.filter((r) => r.uid !== row.uid))
                  }
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        ) : null}

        <button
          type="button"
          className="btn btn-secondary"
          disabled={patchDeclared.isPending}
          style={{ marginTop: expenseLineDrafts.length > 0 ? '0.55rem' : 0, padding: '0.35rem 0.65rem', fontSize: '0.82rem' }}
          onClick={addExpenseLine}
        >
          + Adicionar despesa
        </button>
      </div>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', alignItems: 'center', marginBottom: '0.45rem' }}>
        {availableToAdd.length > 0 ? (
          <>
            <label style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)' }} htmlFor="mgr-add-pay-method">
              Incluir forma
            </label>
            <select
              id="mgr-add-pay-method"
              value={pickToAdd}
              onChange={(e) => setPickToAdd(e.target.value)}
              style={{
                padding: '0.35rem 0.5rem',
                borderRadius: 6,
                border: '1px solid var(--color-border-strong)',
                fontSize: '0.85rem',
              }}
            >
              <option value="">Selecionar…</option>
              {availableToAdd.map((k) => (
                <option key={k} value={k}>
                  {PAYMENT_LABELS[k] ?? k}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="btn btn-secondary"
              style={{ padding: '0.35rem 0.65rem', fontSize: '0.82rem' }}
              disabled={!pickToAdd || patchDeclared.isPending}
              onClick={() => {
                if (!pickToAdd) return;
                if (mergedKeys.includes(pickToAdd)) {
                  setPickToAdd('');
                  return;
                }
                setAddedMethodKeys((a) => [...a, pickToAdd]);
                setPickToAdd('');
              }}
            >
              Adicionar
            </button>
          </>
        ) : (
          <span style={{ fontSize: '0.78rem', color: 'var(--color-text-muted)' }}>
            Todas as formas previstas já estão na lista.
          </span>
        )}
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', alignItems: 'center' }}>
        <button
          type="button"
          className="btn btn-secondary"
          disabled={patchDeclared.isPending}
          onClick={() => {
            const payload = buildDeclaredAmountsPayload();
            if (!payload) return;
            patchDeclared.mutate(payload);
          }}
        >
          {patchDeclared.isPending ? 'Salvando…' : 'Salvar apresentados'}
        </button>
      </div>
      <div
        style={{
          marginTop: '0.85rem',
          paddingTop: '0.85rem',
          borderTop: '1px solid var(--color-border-strong)',
        }}
      >
        <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, marginBottom: '0.25rem' }}>
          Notas da conferência (opcional)
        </label>
        <textarea
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          rows={2}
          placeholder="Ex.: diferença em cartão conferida com o fecho da maquineta…"
          style={{
            width: '100%',
            padding: '0.5rem',
            fontSize: '0.85rem',
            borderRadius: 6,
            border: '1px solid var(--color-border-strong)',
          }}
        />
        {confirmReconcile ? (
          <div
            style={{
              marginTop: '0.6rem',
              padding: '0.7rem 0.75rem',
              borderRadius: 8,
              border: '1px solid #fca5a5',
              background: '#fef2f2',
            }}
          >
            <p style={{ margin: 0, fontSize: '0.85rem', color: '#991b1b' }}>
              Confirmar que este caixa foi conferido e encerrado pela conferência do gerente?
            </p>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.45rem', marginTop: '0.55rem' }}>
              <button
                type="button"
                className="btn btn-ghost"
                disabled={reconcile.isPending || patchDeclared.isPending}
                onClick={() => setConfirmReconcile(false)}
              >
                Voltar
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={reconcile.isPending || patchDeclared.isPending}
                onClick={async () => {
                  setErr(null);
                  try {
                    const payload = buildDeclaredAmountsPayload();
                    if (!payload) return;
                    await patchDeclared.mutateAsync(payload);
                    await reconcile.mutateAsync();
                    setConfirmReconcile(false);
                  } catch (e) {
                    setErr(e instanceof Error ? e.message : 'Erro ao conferir caixa.');
                  }
                }}
              >
                {reconcile.isPending || patchDeclared.isPending ? 'Registrando…' : 'Confirmar conferência'}
              </button>
            </div>
          </div>
        ) : (
          <button
            type="button"
            className="btn btn-primary"
            style={{ marginTop: '0.6rem' }}
            disabled={reconcile.isPending || patchDeclared.isPending}
            onClick={() => setConfirmReconcile(true)}
          >
            Marcar como conferido e fechado
          </button>
        )}
      </div>
    </div>
  );
}

function SessionDetailDrawer({
  detail,
  loading,
  error,
  onClose,
  onOpenMovement,
  onRefresh,
}: {
  detail: SessionDetail | undefined;
  loading: boolean;
  error: string | null;
  onClose: () => void;
  onOpenMovement: (id: string) => void;
  onRefresh: () => void;
}) {
  const s = detail?.session;
  const sales = detail?.sales ?? [];
  const sum = detail?.summary;
  const [expandedSale, setExpandedSale] = useState<string | null>(null);

  const companyQ = useQuery({
    queryKey: ['company'],
    queryFn: () => api<{ cashExpenseInPresentedTotal?: boolean }>('/company'),
  });
  const includeExpenseInPresentedTotal = Boolean(companyQ.data?.cashExpenseInPresentedTotal);

  /** Muitas vendas: vira lista suspensa, minimizada por padrão. */
  const salesCollapsible = sales.length > SALES_COLLAPSE_THRESHOLD;
  const [salesOpen, setSalesOpen] = useState(true);
  useEffect(() => {
    setSalesOpen(!salesCollapsible);
    setExpandedSale(null);
  }, [s?.id, salesCollapsible]);

  useEffect(() => {
    restoreDesktopKeyboard();
    return () => {
      window.setTimeout(() => restoreDesktopKeyboard(), 0);
    };
  }, [s?.id]);

  const node = (
    <div className="pos-history-drawer" role="presentation" onClick={onClose}>
      <div
        className="pos-history-panel cash-session-detail"
        role="dialog"
        onClick={(e) => e.stopPropagation()}
        style={{ width: 'min(720px, 100%)' }}
      >
        <div className="pos-history-header" style={{ flexDirection: 'column', alignItems: 'stretch', gap: '0.4rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '0.5rem' }}>
            <h2 style={{ margin: 0, fontSize: '1.05rem', minWidth: 0, overflowWrap: 'anywhere' }}>
              Detalhe do caixa{' '}
              {s && (
                <span
                  style={{
                    display: 'inline-block',
                    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
                    fontSize: '0.95rem',
                    color: 'var(--color-primary, #1d4ed8)',
                  }}
                >
                  #{s.controlNumber}
                </span>
              )}
            </h2>
            <button type="button" className="btn btn-ghost" onClick={onClose} style={{ flexShrink: 0 }}>
              Fechar
            </button>
          </div>
          {s && s.status === 'OPEN' && cashSessionFromPreviousDay(s.openedAt) && (
            <div className="alert alert-warning" role="alert" style={{ margin: '0 0 0.75rem' }}>
              Este caixa foi aberto em <strong>{formatDate(s.openedAt)}</strong>, em outro dia.
              Feche o caixa em aberto para começar as vendas do dia de hoje.
            </div>
          )}
          {s && (
            <div className="cash-detail-meta">
              Operador: <strong style={{ color: 'var(--color-text)' }}>{s.user?.name ?? '—'}</strong>
              <br />
              Status:{' '}
              <strong style={{ color: s.status === 'OPEN' ? '#15803d' : '#64748b' }}>
                {s.status === 'OPEN' ? 'Aberto' : 'Fechado'}
              </strong>
              <span
                style={{
                  marginLeft: '0.45rem',
                  fontSize: '0.72rem',
                  color: 'var(--color-text-muted)',
                  fontFamily: 'ui-monospace, monospace',
                }}
                title="Identificador único"
              >
                ID {s.id.slice(0, 8)}…
              </span>
            </div>
          )}
        </div>

        <div className="pos-history-list cash-session-detail__body">
          {loading && <div className="pos-items-empty">Carregando…</div>}
          {error && <div className="alert alert-error">{error}</div>}
          {!loading && !error && s && sum && (
            <>
              <div className="cash-detail-kpis">
                <KpiCard label="Aberto em" value={fmtDateTime(s.openedAt)} small />
                <KpiCard label="Fechado em" value={fmtDateTime(s.closedAt)} small />
                <KpiCard label="Vendas concluídas" value={String(sum.completedCount)} />
                <KpiCard label="Total faturado" value={formatBRL(sum.totalCompleted)} />
                <KpiCard
                  label="Recebido no ato"
                  value={formatBRL(sum.totalReceivedAtSale ?? sum.totalCompleted)}
                  highlight
                />
                {(sum.totalRequisitionAtSale ?? 0) > 0 ? (
                  <KpiCard
                    label="Em requisição"
                    value={formatBRL(sum.totalRequisitionAtSale ?? 0)}
                    small
                  />
                ) : null}
                {(sum.totalReceivableCollectionsViaCash ?? 0) > 0 ? (
                  <KpiCard
                    label="Títulos recebidos no caixa"
                    value={formatBRL(sum.totalReceivableCollectionsViaCash ?? 0)}
                    small
                  />
                ) : null}
                {sum.totalDiscounts > 0 ? (
                  <KpiCard label="Descontos totais" value={formatBRL(sum.totalDiscounts)} />
                ) : null}
                {(sum.totalSurcharges ?? 0) > 0 ? (
                  <KpiCard label="Acréscimos totais" value={formatBRL(sum.totalSurcharges)} />
                ) : null}
                <KpiCard label="Itens vendidos" value={String(sum.itemsCount)} />
                <KpiCard label="Vendas canceladas" value={String(sum.cancelledCount)} small />
                <KpiCard label="Saldo inicial" value={formatBRL(s.openingBalance)} />
                {(() => {
                  const total = presentedTotalFromSession(
                    s.closingByMethod,
                    s.closingBalance,
                    { includeExpenseInPresentedTotal },
                  );
                  return total != null ? (
                    <KpiCard
                      label={includeExpenseInPresentedTotal ? 'Apresentado (total)' : 'Apresentado (meios)'}
                      value={formatBRL(total)}
                      highlight
                    />
                  ) : null;
                })()}
              </div>

              {sum.salesByPaymentForm && Object.keys(sum.salesByPaymentForm).length > 0 && (
                <div className="card" style={{ marginBottom: '1rem' }}>
                  <strong style={{ display: 'block', marginBottom: '0.5rem', fontSize: '0.9rem' }}>
                    Vendas por forma cadastrada
                  </strong>
                  <div className="cash-detail-kv">
                    {Object.entries(sum.salesByPaymentForm)
                      .sort((a, b) => b[1] - a[1])
                      .map(([name, amt]) => (
                        <div key={name} className="cash-detail-kv__row">
                          <span className="cash-detail-kv__label cash-detail-kv__label--emphasis">
                            {paymentFormDisplayName(name)}
                          </span>
                          <span className="cash-detail-kv__value">{formatBRL(amt)}</span>
                        </div>
                      ))}
                  </div>
                </div>
              )}

              <PaymentReconciliation
                session={s}
                expected={sum.byMethod}
                salesByMethod={sum.salesByMethod}
                movementBreakdown={sum.movementBreakdown}
                includeExpenseInPresentedTotal={includeExpenseInPresentedTotal}
              />

              <SessionCardPaymentsEditor
                cards={sum.cardPayments ?? []}
                onUpdated={onRefresh}
              />

              <ManagerCashReconciliation
                key={s.id}
                session={s}
                expected={sum.byMethod}
                movementBreakdown={sum.movementBreakdown}
                includeExpenseInPresentedTotal={includeExpenseInPresentedTotal}
                onUpdated={onRefresh}
              />

              {s.closingNotes && (
                <div className="card" style={{ marginBottom: '1rem' }}>
                  <strong style={{ display: 'block', marginBottom: '0.3rem', fontSize: '0.85rem' }}>
                    Observações do operador no fechamento
                  </strong>
                  <p style={{ margin: 0, fontSize: '0.88rem', color: 'var(--color-text-secondary)', whiteSpace: 'pre-wrap' }}>
                    {s.closingNotes}
                  </p>
                </div>
              )}

              {/* Sangrias / suprimentos */}
              {s.movements.length > 0 && (
                <div className="card" style={{ marginBottom: '1rem' }}>
                  <strong style={{ display: 'block', marginBottom: '0.5rem', fontSize: '0.88rem' }}>
                    Suprimentos, sangrias e despesas
                  </strong>
                  <div className="cash-detail-stack">
                    {s.movements.map((m) => (
                      <div key={m.id} className="cash-detail-card">
                        <div className="cash-detail-card__top">
                          <div className="cash-detail-card__title" style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem', alignItems: 'center' }}>
                            <span
                              style={{
                                padding: '0.1rem 0.5rem',
                                borderRadius: '999px',
                                fontSize: '0.75rem',
                                fontWeight: 700,
                                background: m.type === 'IN' ? 'rgba(22,163,74,0.12)' : 'rgba(220,38,38,0.12)',
                                color: m.type === 'IN' ? '#15803d' : '#b91c1c',
                              }}
                            >
                              {m.type === 'IN'
                                ? 'Suprimento'
                                : m.method === 'EXPENSE'
                                  ? 'Despesa'
                                  : 'Sangria'}
                            </span>
                            <span style={{ fontSize: '0.8rem', fontWeight: 500, color: 'var(--color-text-secondary)' }}>
                              {m.method ? PAYMENT_LABELS[m.method] ?? m.method : '—'}
                            </span>
                          </div>
                          <div className="cash-detail-card__value">{formatBRL(m.amount)}</div>
                        </div>
                        <div className="cash-detail-card__sub">
                          {fmtDateTime(m.createdAt)}
                          {m.referentialAccount
                            ? ` · ${m.referentialAccount.code} — ${m.referentialAccount.description}`
                            : ''}
                          {m.reason ? ` · ${m.reason}` : ''}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {salesCollapsible ? (
                <button
                  type="button"
                  className="cash-detail-sales-toggle"
                  onClick={() => setSalesOpen((v) => !v)}
                  aria-expanded={salesOpen}
                >
                  <span>Vendas realizadas ({sales.length})</span>
                  <span className="cash-detail-sales-toggle__hint">
                    {salesOpen ? '▾ ocultar' : '▸ ver vendas'}
                  </span>
                </button>
              ) : (
                <strong style={{ display: 'block', margin: '0.5rem 0 0.5rem', fontSize: '0.9rem' }}>
                  Vendas realizadas ({sales.length})
                </strong>
              )}

              {sales.length === 0 ? (
                <div className="pos-items-empty">Nenhuma venda no período.</div>
              ) : !salesOpen ? null : (
                <div className="cash-detail-stack">
                  {sales.map((sale) => {
                    const expanded = expandedSale === sale.id;
                    const statusLabel =
                      sale.status === 'COMPLETED'
                        ? 'Concluída'
                        : sale.status === 'CANCELLED'
                          ? 'Cancelada'
                          : 'Rascunho';
                    const statusBg =
                      sale.status === 'COMPLETED'
                        ? 'rgba(22,163,74,0.12)'
                        : sale.status === 'CANCELLED'
                          ? 'rgba(220,38,38,0.12)'
                          : 'rgba(245,158,11,0.12)';
                    const statusColor =
                      sale.status === 'COMPLETED'
                        ? '#15803d'
                        : sale.status === 'CANCELLED'
                          ? '#b91c1c'
                          : '#b45309';
                    return (
                      <div key={sale.id}>
                        <button
                          type="button"
                          className="cash-detail-sale"
                          style={
                            expanded
                              ? { borderBottomLeftRadius: 0, borderBottomRightRadius: 0 }
                              : undefined
                          }
                          onClick={() => setExpandedSale(expanded ? null : sale.id)}
                          aria-expanded={expanded}
                        >
                          <div className="cash-detail-sale__head">
                            <div style={{ minWidth: 0 }}>
                              <div className="cash-detail-card__title">
                                #{sale.number}{' '}
                                <span
                                  style={{
                                    padding: '0.1rem 0.45rem',
                                    borderRadius: '999px',
                                    fontSize: '0.72rem',
                                    fontWeight: 700,
                                    background: statusBg,
                                    color: statusColor,
                                    marginLeft: '0.25rem',
                                  }}
                                >
                                  {statusLabel}
                                </span>
                              </div>
                              <div className="cash-detail-card__sub" style={{ marginTop: '0.2rem' }}>
                                {fmtDateTime(sale.createdAt)} · {sale.customer?.name ?? 'Balcão'}
                              </div>
                            </div>
                            <div style={{ textAlign: 'right', flexShrink: 0 }}>
                              <div className="cash-detail-card__value">{formatBRL(sale.total)}</div>
                              <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)' }}>
                                {expanded ? '▾ detalhes' : '▸ detalhes'}
                              </div>
                            </div>
                          </div>
                        </button>
                        {expanded && (
                          <div
                            className="cash-detail-sale__expand"
                            style={{
                              marginTop: '-0.15rem',
                              padding: '0.65rem 0.8rem 0.75rem',
                              border: '1px solid var(--color-border-strong)',
                              borderTop: 'none',
                              borderRadius: '0 0 10px 10px',
                              background: 'var(--color-surface-elevated)',
                            }}
                          >
                            <strong style={{ fontSize: '0.82rem', display: 'block', marginBottom: '0.35rem' }}>
                              Itens vendidos
                            </strong>
                            {sale.items.map((it) => {
                              const list = Number(it.variant.retailPrice ?? 0);
                              const paid = Number(it.unitPrice ?? 0);
                              const delta = paid - list;
                              const showDelta = Math.abs(delta) > 0.005;
                              return (
                                <div key={it.id} className="cash-detail-item">
                                  <div className="cash-detail-item__name">{it.variant.product.name}</div>
                                  <div className="cash-detail-item__meta">
                                    SKU {it.variant.sku}
                                    {it.variant.barcode ? ` · EAN ${it.variant.barcode}` : ''}
                                    {it.variant.product.description
                                      ? ` · ${it.variant.product.description}`
                                      : ''}
                                  </div>
                                  <div className="cash-detail-item__nums">
                                    <span>Qtd {Number(it.quantity).toLocaleString('pt-BR')}</span>
                                    <span style={{ color: 'var(--color-text-muted)' }}>
                                      Lista {formatBRL(it.variant.retailPrice)}
                                    </span>
                                    <span>
                                      Unit. <strong>{formatBRL(it.unitPrice)}</strong>
                                      {showDelta && (
                                        <span
                                          style={{
                                            marginLeft: '0.25rem',
                                            color: delta < 0 ? '#b91c1c' : '#15803d',
                                            fontSize: '0.72rem',
                                          }}
                                        >
                                          ({delta < 0 ? '▼' : '▲'} {formatBRL(Math.abs(delta))})
                                        </span>
                                      )}
                                    </span>
                                    <span>
                                      Total <strong>{formatBRL(it.totalLine)}</strong>
                                    </span>
                                  </div>
                                </div>
                              );
                            })}
                            {sale.payments.length > 0 && (
                              <div className="cash-detail-chips">
                                {sale.payments.map((p, i) => (
                                  <span key={i} className="cash-detail-chip">
                                    {PAYMENT_LABELS[p.method] ?? p.method}
                                    {p.installments > 1 ? ` ${p.installments}×` : ''}: {formatBRL(p.amount)}
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {s.status === 'OPEN' && (
                <div style={{ marginTop: '1rem', display: 'flex', justifyContent: 'stretch' }}>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    style={{ width: '100%' }}
                    onClick={() => onOpenMovement(s.id)}
                  >
                    Lançar movimento (sangria / despesa / suprimento)
                    {s.user?.name ? ` — caixa de ${s.user.name}` : ''}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
  if (typeof document === 'undefined') return node;
  return createPortal(node, document.body);
}

/**
 * Compara o esperado (apurado via vendas concluídas) com o declarado (o que
 * o operador disse ter em mãos no fechamento). Quando a sessão ainda está
 * aberta ou o operador não informou o breakdown, mostramos apenas o esperado.
 */
function PaymentReconciliation({
  session,
  expected,
  salesByMethod,
  movementBreakdown,
  includeExpenseInPresentedTotal,
}: {
  session: SessionDetail['session'];
  expected: Record<string, number>;
  salesByMethod?: Record<string, number>;
  movementBreakdown?: CashMovementBreakdown;
  includeExpenseInPresentedTotal: boolean;
}) {
  const declared = session.closingByMethod ?? null;
  const visible = buildCashReconciliationRows(session, expected);
  if (visible.length === 0) return null;

  const opening = parseFloat(session.openingBalance) || 0;

  const cashRow = visible.find((r) => r.key === 'CASH');
  const expenseRow = visible.find((r) => r.key === 'EXPENSE');
  const expenseExpected = expenseRow?.expectedFinal ?? movementBreakdown?.despesas ?? 0;
  const cashExpenseExplain = analyzeCashExpenseDiff({
    includeExpenseInPresentedTotal,
    cashExpected: cashRow?.expectedFinal ?? 0,
    cashDeclared: cashRow?.declaredVal ?? null,
    expenseExpected,
    expenseDeclared: expenseRow?.declaredVal ?? null,
    grossCashSales: salesByMethod?.CASH,
  });

  const { totalExpected, totalDeclared } = sumReconciliationTotals(
    visible,
    includeExpenseInPresentedTotal,
  );
  const totalDiff = declared ? totalDeclared - totalExpected : null;
  const reconTotalLabels = reconciliationTotalLabel(includeExpenseInPresentedTotal);
  const expenseFootnote =
    !includeExpenseInPresentedTotal && expenseExpected > 0
      ? analyticalExpenseReconFootnote(expenseExpected)
      : null;

  const reconExpenseLines =
    Array.isArray(session.reconciliationExpenseDetails) && session.reconciliationExpenseDetails.length
      ? session.reconciliationExpenseDetails
      : null;

  return (
    <div className="card cash-detail-recon-card" style={{ marginBottom: '1rem', padding: 0, overflow: 'visible' }}>
      <div className="cash-detail-recon-card__head">
        <strong>Conciliação por forma de pagamento</strong>
        <span>
          {session.reconciledAt
            ? 'Conferência registrada — apresentados conferidos pelo gerente'
            : declared
              ? 'Esperado × Apresentado no fechamento'
              : 'Esperado (caixa ainda não fechado)'}
        </span>
      </div>
      <div>
        {visible.map((r) => {
          const label = PAYMENT_LABELS[r.key] ?? r.key;
          const diffDisplay = reconDiffDisplay(
            r.diff,
            r.key === 'CASH' ? cashExpenseExplain : null,
            r.key === 'CASH',
          );
          const hint =
            r.key === 'CASH'
              ? formatCashExpectedHint(opening, movementBreakdown)
              : r.key === 'EXPENSE'
                ? `${expensePresentedTotalHint(includeExpenseInPresentedTotal)}${reconExpenseLines ? ' · detalhes abaixo' : ''}`
                : null;
          return (
            <div key={r.key} className="cash-detail-recon-row">
              <div className="cash-detail-recon-row__title">
                <strong>{label}</strong>
                {hint ? <span className="cash-detail-recon-row__hint">{hint}</span> : null}
              </div>
              <div className="cash-detail-recon-grid">
                <div>
                  <span>Esperado</span>
                  {formatBRL(r.expectedFinal)}
                </div>
                <div>
                  <span>Apresentado</span>
                  {r.declaredVal == null ? '—' : formatBRL(r.declaredVal)}
                </div>
                <div>
                  <span>Diferença</span>
                  {r.diff == null ? (
                    '—'
                  ) : (
                    <>
                      <span className={`cash-detail-recon-diff ${diffDisplay.tone === 'explained' ? 'is-explained' : diffDisplay.tone === 'ok' ? 'is-ok' : diffDisplay.tone === 'over' ? 'is-over' : 'is-short'}`}>
                        {diffDisplay.label}
                      </span>
                      {diffDisplay.explainNote ? (
                        <span className="cash-detail-recon-explained-note">{diffDisplay.explainNote}</span>
                      ) : null}
                    </>
                  )}
                </div>
              </div>
              {r.key === 'EXPENSE' && reconExpenseLines
                ? reconExpenseLines.map((line, ix) => {
                    const cc = line.referentialAccount
                      ? `${line.referentialAccount.code} — ${line.referentialAccount.description}`
                      : line.referentialAccountId
                        ? `Conta (${line.referentialAccountId.slice(0, 8)}…)`
                        : '—';
                    const amt =
                      typeof line.amount === 'number' && Number.isFinite(line.amount)
                        ? line.amount
                        : parseFloat(String(line.amount ?? '').replace(',', '.'));
                    return (
                      <div
                        key={`${r.key}-recon-detail-${ix}`}
                        className="cash-detail-recon-expense-detail"
                      >
                        <strong style={{ fontVariantNumeric: 'tabular-nums' }}>{formatBRL(amt)}</strong>
                        <span style={{ color: 'var(--color-text-muted)', marginLeft: '0.5rem' }}>· {cc}</span>
                        {line.notes ? (
                          <span
                            style={{
                              display: 'block',
                              marginTop: '0.2rem',
                              color: 'var(--color-text-secondary)',
                              whiteSpace: 'pre-wrap',
                            }}
                          >
                            {line.notes}
                          </span>
                        ) : null}
                      </div>
                    );
                  })
                : null}
            </div>
          );
        })}
        <div className="cash-detail-recon-row cash-detail-recon-row--total">
          <div className="cash-detail-recon-row__title">
            <strong>{reconTotalLabels.title}</strong>
            <span className="cash-detail-recon-row__hint">{reconTotalLabels.subtitle}</span>
          </div>
          <div className="cash-detail-recon-grid">
            <div>
              <span>Esperado</span>
              {formatBRL(totalExpected)}
            </div>
            <div>
              <span>Apresentado</span>
              {declared ? formatBRL(totalDeclared) : '—'}
            </div>
            <div>
              <span>Diferença</span>
              {totalDiff == null ? '—' : (totalDiff > 0 ? '+' : '') + formatBRL(totalDiff)}
            </div>
          </div>
        </div>
        {expenseFootnote ? (
          <p className="cash-detail-recon-footnote">{expenseFootnote}</p>
        ) : null}
      </div>
    </div>
  );
}

function KpiCard({ label, value, highlight, small }: { label: string; value: string; highlight?: boolean; small?: boolean }) {
  return (
    <div
      className="card"
      style={{
        padding: '0.65rem 0.85rem',
        background: highlight ? 'var(--color-primary-muted)' : 'var(--color-surface)',
      }}
    >
      <div style={{ fontSize: '0.7rem', color: 'var(--color-text-muted)', textTransform: 'uppercase', letterSpacing: '0.04em', fontWeight: 700 }}>
        {label}
      </div>
      <div
        style={{
          fontSize: small ? '0.85rem' : '1.05rem',
          fontWeight: 700,
          color: highlight ? 'var(--color-primary)' : 'var(--color-text)',
          fontVariantNumeric: 'tabular-nums',
          marginTop: '0.15rem',
        }}
      >
        {value}
      </div>
    </div>
  );
}
