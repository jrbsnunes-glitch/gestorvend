import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { CompanyLogo } from '../components/CompanyLogo';
import { FormModalBackdrop } from '../components/FormModalBackdrop';
import { DeliveryPendingBanner } from '../components/DeliveryPendingBanner';
import { PermissionPasswordModal } from '../components/PermissionPasswordModal';
import { SaleReturnModal } from '../components/SaleReturnModal';
import { NumericInput } from '../components/NumericInput';
import { PdvProceduresOverlay } from '../components/PdvProceduresOverlay';
import { api } from '../lib/api';
import {
  companyDisplayName,
  companyUsesCustomLogo,
  useCompanyBranding,
} from '../lib/company-branding';
import {
  hasRestaurantPlan,
  hasServiceOrderModule,
  isManager,
  profileLabel,
  type UserProfile,
} from '../lib/auth';
import { calcRestaurantFees, type RestaurantFeesCompany } from '../lib/restaurant-fees';
import { formatServiceTabLabel } from '../lib/service-tab';
import {
  hasUserPermission,
  type UserPermissionsResponse,
} from '../lib/user-permissions';
import { validateCpf } from '../lib/cpf';
import { formatBRL, formatCpf, formatCpfCnpj, formatDate } from '../lib/format';
import { fiscalNoteNumberLabel } from '../lib/fiscal-note-number';
import { openPdvDraftMirror, openPdvDraftPdf } from '../lib/sales-reservation-print';
import {
  formatSaleQty as formatCartQty,
  isFractionalSaleUnit as isFractionalTaxUnit,
  normalizeSaleUnit as normalizeTaxUnit,
  qtyStepForUnit,
  qtyUnitLabel,
  roundSaleQty as roundCartQty,
} from '../lib/sale-qty-unit';
import {
  expectedFinalForReconKey,
  buildCashClosingPresentGuide,
  computeClosingReconTotals,
  expensePresentedTotalHint,
  formatCashExpectedHint,
  reconciliationTotalLabel,
  sumDeclaredForClosingBalance,
  type CashMovementBreakdown,
} from '../lib/cash-reconciliation';
import {
  effectiveAutoPrintAfterSale,
  getPosAutoPrintMode,
  posAutoPrintModeLabel,
  queueSaleReceiptAutoPrint,
  queueSaleReceiptPdf,
  setPosAutoPrintMode,
  type PosAutoPrintMode,
} from '../lib/sale-receipt-print';
import { queueCashCloseAutoPrint } from '../lib/cash-close-print';
import { isGestorVendDesktop } from '../lib/desktop-bridge';
import { usePdvTerminal } from '../hooks/usePdvTerminal';
import {
  isDesktopPdvStation,
  withDesktopCashierLimits,
  type PdvTerminalCapabilities,
} from '../lib/pdv-terminal-context';
import {
  cashSessionFromPreviousDay,
  STALE_CASH_SALE_BLOCK_MESSAGE,
} from '../lib/cash-session-day';
import { parseBarcodeWeight, type ScaleMode } from '../lib/pos-scale';
import { usePosScale } from '../lib/use-pos-scale';
import {
  buildPaymentTileShortcuts,
  findTileByShortcutKey,
} from '../lib/payment-tile-shortcuts';
import {
  calcAdminFee,
  cardBrandLabel,
  cardOperationLabel,
  isCustomerCreditKind,
  kindIcon,
  type PaymentForm,
} from '../lib/payment-forms';
import { PixQrPaymentModal } from '../components/payments/PixQrPaymentModal';
import { MercadoPagoCardModal } from '../components/payments/MercadoPagoCardModal';
import type { PaymentIntent, PaymentPspProvider } from '../lib/payments';
import './pos.css';

const GV_POS_CHECKOUT_FAILURE_KEY = 'gv_pos_checkout_failure_v1';
/** Comanda pendente de cobrança no PDV (sobrevive ao gateway de abertura de caixa). */
const GV_PDV_COMANDA_KEY = 'gv_pdv_comanda';
const GV_MFG_DEPOSIT_PROJECT_KEY = 'gv_mfg_deposit_project_v1';

function isDeliveryChannel(fulfillment?: string | null) {
  return fulfillment === 'DELIVERY' || fulfillment === 'PICKUP';
}

/* ----------------------------------------------------------------------------
 * Tipos de domínio
 * ------------------------------------------------------------------------- */

type SaleItemRowApi = {
  id: string;
  variantId: string;
  quantity: string;
  totalLine: string;
  variant: { sku: string; product: { name: string } };
};

/** Venda como retornada por GET /sales (inclui itens quando expandido pelo backend). */
type SaleSummary = {
  id: string;
  number: number;
  status: 'DRAFT' | 'COMPLETED' | 'CANCELLED';
  total: string;
  createdAt: string;
  customer: { name: string } | null;
  items?: SaleItemRowApi[];
  fiscalIntegrationError?: string | null;
  fiscalDocument?: {
    id: string;
    kind: 'NFC_E' | 'NF_E';
    status: string;
    accessKey: string | null;
    lastError: string | null;
  } | null;
};

/** Limites do dia no fuso local (para contagem "vendas hoje" no PDV). */
function startOfLocalDay(d: Date): Date {
  const x = new Date(d.getTime());
  x.setHours(0, 0, 0, 0);
  return x;
}

function endOfLocalDay(d: Date): Date {
  const x = new Date(d.getTime());
  x.setHours(23, 59, 59, 999);
  return x;
}

type ProductSearchRow = {
  productId: string;
  productName: string;
  description: string | null;
  productControlNumber?: number;
  /** Unidade tributável (UN, KG, G, L, SERV…). */
  taxUnit?: string | null;
  /** Serviço (unidade SERV): não exige estoque. */
  isService?: boolean;
  variantId: string;
  sku: string;
  barcode: string | null;
  retailPrice: string;
  promoPrice: string | null;
  costAverage: string;
  stockTotal: string;
  minStock: string;
};

type Customer = {
  id: string;
  name: string;
  document?: string | null;
  creditLimit?: string;
  requisitionLimit?: string;
  creditAvailable?: string;
  requisitionAvailable?: string;
};
type CustomerSearchRow = {
  id: string;
  name: string;
  document: string | null;
  phone: string | null;
  creditLimit?: string;
  requisitionLimit?: string;
  creditAvailable?: string;
  requisitionAvailable?: string;
};

type CustomerCreditSummary = {
  creditLimit: string;
  requisitionLimit: string;
  creditAvailable: string;
  requisitionAvailable: string;
};

async function fetchCustomerCreditSummary(customerId: string): Promise<CustomerCreditSummary> {
  return api<CustomerCreditSummary>(`/customers/${customerId}/credit-summary`);
}

function mergeCreditIntoCustomer(c: Customer, summary: CustomerCreditSummary): Customer {
  return {
    ...c,
    creditLimit: summary.creditLimit,
    requisitionLimit: summary.requisitionLimit,
    creditAvailable: summary.creditAvailable,
    requisitionAvailable: summary.requisitionAvailable,
  };
}

type PaymentKind = 'CASH' | 'CARD' | 'PIX' | 'CREDIT' | 'REQUISITION' | 'OTHER';

type CashSession = {
  id: string;
  openingBalance: string;
  status: 'OPEN' | 'CLOSED';
  openedAt: string;
  userId?: string;
  user?: { id: string; name: string; email?: string } | null;
  controlNumber?: number;
};

/** Identidade do operador logado — usada no header do PDV/gateway. */
type Operator = {
  id: string;
  name: string;
  email: string;
  profile: UserProfile;
};

/** Resumo de um caixa aberto exibido na lista do gerente. */
type OpenSessionSummary = {
  id: string;
  status: 'OPEN' | 'CLOSED';
  controlNumber?: number;
  openingBalance: string;
  openedAt: string;
  userId: string;
  user: { id: string; name: string; email: string } | null;
  movementsIn: number;
  movementsOut: number;
};

type CartLine = {
  variantId: string;
  productName: string;
  sku: string;
  barcode: string | null;
  unitPrice: number;
  quantity: number;
  /** Desconto da linha em R$ (sempre absoluto; % é convertido na UI). */
  discount: number;
  stockTotal: number;
  minStock: number;
  /** Unidade tributável — controla qty fracionada no PDV. */
  taxUnit: string;
  /** Serviço: sem alerta/baixa de estoque. */
  isService?: boolean;
  /** Item veio da comanda: estoque já baixado no salão — não alertar no PDV. */
  fromComanda?: boolean;
  /** Sinal de projeto Fábrica: valor parcial, sem baixa de estoque do PA. */
  mfgDeposit?: boolean;
};

type PdvDraftRow = {
  id: string;
  number: number;
  status: string;
  total: string;
  discount: string;
  pdvSurcharge?: string;
  pdvSellerUserId?: string | null;
  expiresAt: string;
  updatedAt: string;
  notes?: string | null;
  customer?: { id: string; name: string } | null;
  items: Array<{
    variantId: string;
    quantity: string;
    unitPrice: string;
    discount: string;
    variant?: {
      sku: string | null;
      barcode: string | null;
      taxUnit: string | null;
      product?: { name: string; isService?: boolean; taxUnit?: string | null };
    };
  }>;
};

type CartPayment = {
  id: string;
  method: PaymentKind;
  amount: number;
  installments: number;
  paymentFormId?: string | null;
  paymentFormName?: string | null;
  paymentIntentId?: string | null;
  authCode?: string | null;
};

/* ----------------------------------------------------------------------------
 * Constantes / utilitários
 * ------------------------------------------------------------------------- */

/** Inclui `EXPENSE` só no fechamento (não é forma de pagamento de venda). */
type CloseMethodKey = PaymentKind | 'EXPENSE';

const PAY_METHODS: Array<{ key: PaymentKind; label: string; icon: string }> = [
  { key: 'CASH', label: 'Dinheiro', icon: '💵' },
  { key: 'CARD', label: 'Cartão', icon: '💳' },
  { key: 'PIX', label: 'Pix', icon: '⚡' },
  { key: 'CREDIT', label: 'Crediário', icon: '🧾' },
  { key: 'REQUISITION', label: 'Requisição', icon: '📋' },
  { key: 'OTHER', label: 'Outro', icon: '➕' },
];

const CLOSE_ROWS: Array<{ key: CloseMethodKey; label: string; icon: string }> = [
  ...PAY_METHODS,
  { key: 'EXPENSE', label: 'Despesas', icon: '📤' },
];

function uid() {
  return Math.random().toString(36).slice(2, 9);
}

function parseDecimal(v: string | number | null | undefined): number {
  if (v == null) return 0;
  const n = typeof v === 'number' ? v : parseFloat(String(v).replace(',', '.'));
  return Number.isFinite(n) ? n : 0;
}

function classifyStock(stock: number, qtyInCart: number, minStock: number) {
  const remaining = stock - qtyInCart;
  if (remaining < -1e-9) return 'out';
  if (minStock > 0 && remaining < minStock) return 'low';
  return 'ok';
}

function fiscalDocumentStatusPt(status: string): string {
  const m: Record<string, string> = {
    QUEUED: 'na fila',
    BUILDING_XML: 'montando XML',
    SENT: 'enviado à SEFAZ',
    AUTHORIZED: 'autorizado',
    REJECTED: 'rejeitado',
    ERROR: 'erro',
    CANCELLED: 'cancelado',
  };
  return m[status] ?? status;
}

/* ----------------------------------------------------------------------------
 * Página principal — decide entre Gateway de Caixa e PDV
 * ------------------------------------------------------------------------- */

function peekPendingPdvComandaId(): string {
  if (typeof window === 'undefined') return '';
  try {
    const fromUrl = new URLSearchParams(window.location.search).get('comanda')?.trim();
    if (fromUrl) return fromUrl;
    return sessionStorage.getItem(GV_PDV_COMANDA_KEY)?.trim() || '';
  } catch {
    return '';
  }
}

export function SalesPage() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [searchParams] = useSearchParams();
  const pdvTerminal = usePdvTerminal();
  const pdvCapabilities = withDesktopCashierLimits(
    pdvTerminal.capabilities,
    pdvTerminal.number,
  );
  const desktopPdvStation = isDesktopPdvStation(pdvTerminal.number);
  const hideManagerChrome = pdvCapabilities.isSatellite;

  const [localFailBump, setLocalFailBump] = useState(0);

  /**
   * Gerente/admin: ID do caixa OPEN de outro operador (ou o próprio) escolhido
   * no gateway. Quando null, usa GET /cash/session (caixa do JWT).
   */
  const [operatingSessionId, setOperatingSessionId] = useState<string | null>(null);

  /**
   * Sessão de caixa atual. Com `operatingSessionId`, carrega o detalhe da
   * sessão escolhida (gerente no caixa do Caixa); senão, o caixa do operador.
   *
   * `refetchOnMount: 'always'` garante que ao voltar ao gateway (após fechar
   * caixa, por exemplo) os dados sejam sempre buscados frescos do servidor.
   */
  const sessionQ = useQuery({
    queryKey: ['cash', 'session', operatingSessionId ?? 'own'],
    queryFn: async () => {
      if (operatingSessionId) {
        // Detalhe da sessão vem envelopado: { session, sales, summary }.
        const raw = await api<{
          session?: CashSession & { status?: string };
          status?: string;
        } & Partial<CashSession>>(`/cash/sessions/${operatingSessionId}`);
        const session = (raw?.session ?? raw) as (CashSession & { status?: string }) | null;
        if (!session?.id || session.status !== 'OPEN') return null;
        return session;
      }
      return api<CashSession | null>('/cash/session');
    },
    refetchOnMount: 'always',
  });

  /** Identidade do operador — usada para exibir nome/perfil no PDV. */
  const operatorQ = useQuery({
    queryKey: ['users', 'me'],
    queryFn: () => api<Operator>('/users/me'),
    staleTime: 0,
    refetchOnMount: 'always',
  });

  // Gerente: lista de todos os caixas abertos no tenant, para que ele possa
  // ver/escolher entre os caixas dos operadores antes de entrar no PDV.
  const managerView = isManager();
  const openSessionsQ = useQuery({
    queryKey: ['cash', 'sessions', 'OPEN'],
    queryFn: () => api<OpenSessionSummary[]>('/cash/sessions?status=OPEN'),
    enabled: managerView,
    refetchOnMount: 'always',
  });

  /**
   * Controla se o operador já passou pelo gateway nesta visita.
   * Mesmo que exista um caixa aberto, ao entrar em /vendas o usuário começa
   * pela tela de escolha (continuar/abrir) — confirma deliberadamente antes
   * de operar. Ao sair do PDV o componente desmonta e este estado é
   * resetado, garantindo a tela de escolha na próxima entrada.
   */
  const [entered, setEntered] = useState(false);

  /** Mensagem para mostrar no gateway (ex.: confirmação de fechamento). */
  const [gatewayNotice, setGatewayNotice] = useState<string | null>(null);

  const localCheckoutFailureMessage = useMemo(() => {
    try {
      const raw = sessionStorage.getItem(GV_POS_CHECKOUT_FAILURE_KEY);
      if (!raw) return null;
      const j = JSON.parse(raw) as { message?: string };
      return typeof j.message === 'string' ? j.message : raw;
    } catch {
      return sessionStorage.getItem(GV_POS_CHECKOUT_FAILURE_KEY);
    }
  }, [localFailBump]);

  const pdvReadinessQ = useQuery({
    queryKey: ['cash', 'pdv-readiness'],
    queryFn: () =>
      api<{
        allowed: boolean;
        blockReason: string | null;
        pdvDocumentMode: string;
      }>('/cash/pdv-readiness'),
    enabled: !entered,
    refetchOnMount: 'always',
  });

  const gatewayBlocked =
    Boolean(localCheckoutFailureMessage) ||
    Boolean(pdvReadinessQ.data && !pdvReadinessQ.data.allowed);

  const gatewayBlockMessages = [
    localCheckoutFailureMessage,
    pdvReadinessQ.data && !pdvReadinessQ.data.allowed ? pdvReadinessQ.data.blockReason : null,
  ].filter(Boolean) as string[];

  function exitToDashboard() {
    void qc.invalidateQueries({ queryKey: ['dashboard'] });
    navigate('/');
  }

  function enterPdv() {
    if (gatewayBlocked) return;
    setOperatingSessionId(null);
    setEntered(true);
    setGatewayNotice(null);
  }

  /** Gerente: entra no PDV de um caixa OPEN (próprio ou de outro operador). */
  function enterPdvOnSession(sessionId: string) {
    // Bloqueio fiscal do próprio operador não impede o gerente de operar
    // o caixa aberto de outro (ex.: Caixa/LOJA).
    setOperatingSessionId(sessionId);
    setEntered(true);
    setGatewayNotice(null);
  }

  // Sessão ativa = existe no cache E está com status OPEN (sanity check).
  const activeSession =
    sessionQ.data && sessionQ.data.status === 'OPEN' ? sessionQ.data : null;

  const operator = operatorQ.data ?? null;

  // Se o gerente pediu entrar num caixa e a carga falhou, volta ao gateway com aviso.
  useEffect(() => {
    if (!entered || !operatingSessionId) return;
    if (sessionQ.isLoading || sessionQ.isFetching) return;
    if (activeSession) return;
    const msg =
      sessionQ.error instanceof Error
        ? sessionQ.error.message
        : 'Não foi possível abrir este caixa no PDV. Tente novamente.';
    setGatewayNotice(msg);
    setEntered(false);
    setOperatingSessionId(null);
  }, [
    entered,
    operatingSessionId,
    sessionQ.isLoading,
    sessionQ.isFetching,
    sessionQ.error,
    activeSession,
  ]);

  const pendingComandaId =
    searchParams.get('comanda')?.trim() || peekPendingPdvComandaId();

  /**
   * Cobrar no PDV: se já há caixa aberto e veio comanda na URL/storage,
   * entra direto no PDV (sem parar no gateway) para carregar a comanda.
   * No Desktop pareado como PDV, também entra direto — a tela inicial é o
   * PDV de vendas, não o catálogo nem o restante do sistema.
   */
  useEffect(() => {
    if (entered || gatewayBlocked || sessionQ.isLoading) return;
    if (!activeSession) return;
    if (!pendingComandaId && !desktopPdvStation) return;
    setEntered(true);
  }, [
    entered,
    gatewayBlocked,
    sessionQ.isLoading,
    activeSession,
    pendingComandaId,
    desktopPdvStation,
  ]);

  if (sessionQ.isLoading) {
    return (
      <PosGatewayLoading
        operator={operator}
        onExit={exitToDashboard}
      />
    );
  }

  // Sem caixa aberto OU usuário ainda não confirmou -> Gateway
  if (!entered || !activeSession) {
    return (
      <PosGateway
        session={activeSession}
        operator={operator}
        isFetching={sessionQ.isFetching}
        notice={gatewayNotice}
        pendingComanda={Boolean(pendingComandaId)}
        isManagerView={managerView}
        openSessions={openSessionsQ.data ?? []}
        currentUserId={operator?.id ?? null}
        gatewayBlocked={gatewayBlocked}
        gatewayBlockMessages={gatewayBlockMessages}
        pdvCapabilities={pdvCapabilities}
        pdvTerminalNumber={pdvTerminal.number}
        pdvTerminalName={pdvTerminal.profile?.name ?? null}
        hideManagerChrome={hideManagerChrome}
        onDismissCheckoutFailure={() => {
          sessionStorage.removeItem(GV_POS_CHECKOUT_FAILURE_KEY);
          setLocalFailBump((n) => n + 1);
        }}
        onDismissNotice={() => setGatewayNotice(null)}
        onExit={exitToDashboard}
        onEnter={enterPdv}
        onEnterSession={enterPdvOnSession}
        onSelectOtherSession={() => navigate('/caixa')}
        onAfterOpen={(newSession) => {
          /*
           * Refresh instantâneo: já populamos o cache da query
           * ['cash','session'] com o objeto retornado pelo POST /cash/open.
           * Assim, quando o PDV monta, ele renderiza imediatamente a sessão
           * recém-aberta — sem o flicker do "Verificando caixa…" que ocorria
           * enquanto o refetch da query terminava.
           */
          setOperatingSessionId(null);
          qc.setQueryData(['cash', 'session', 'own'], newSession);
          qc.invalidateQueries({ queryKey: ['cash', 'session'] });
          setGatewayNotice(null);
          setEntered(true);
        }}
      />
    );
  }

  return (
    <PosScreen
      session={activeSession}
      operator={operator}
      pdvTerminalId={pdvTerminal.profile?.id ?? null}
      pdvTerminalNumber={pdvTerminal.number}
      pdvTerminalName={pdvTerminal.profile?.name ?? null}
      pdvCapabilities={pdvCapabilities}
      onExit={() => {
        setOperatingSessionId(null);
        setEntered(false);
        exitToDashboard();
      }}
      onCashClosed={() => {
        /*
         * Importante: usamos `setQueryData` para zerar o cache *imediatamente*
         * (síncrono). Se apenas chamássemos `invalidateQueries`, o próximo
         * render do gateway ainda mostraria a sessão antiga (ainda `OPEN`)
         * até o refetch concluir, deixando o botão "Abrir novo caixa"
         * desabilitado e permitindo que o usuário "reentrasse" num caixa
         * que já foi fechado.
         */
        setOperatingSessionId(null);
        qc.setQueryData(['cash', 'session', 'own'], null);
        qc.invalidateQueries({ queryKey: ['cash', 'session'] });
        setEntered(false);
        setGatewayNotice('Caixa fechado com sucesso. Você pode abrir um novo agora.');
      }}
    />
  );
}

/* ----------------------------------------------------------------------------
 * Gateway de caixa — abrir novo OU continuar com caixa aberto
 * ------------------------------------------------------------------------- */

function PosGatewayLoading({
  operator,
  onExit,
}: {
  operator: Operator | null;
  onExit?: () => void;
}) {
  return (
    <div className="pos-gateway">
      <PosGatewayHeader operator={operator} onExit={onExit} />
      <div className="pos-gateway-main">
        <div className="pos-gateway-loading">Verificando caixa…</div>
      </div>
    </div>
  );
}

function PosGatewayHeader({
  operator,
  onExit,
}: {
  operator: Operator | null;
  onExit?: () => void;
}) {
  const company = useCompanyBranding();
  const storeName = companyDisplayName(company.data);

  return (
    <div className="pos-gateway-header">
        <div className="pos-gateway-brand">
          <CompanyLogo
            className="pos-gateway-brand-mark"
            company={company.data ?? null}
            alt={storeName}
          />
          <div className="pos-gateway-brand-aside">
            {companyUsesCustomLogo(company.data) ? (
              <span className="pos-gateway-brand-name">{storeName}</span>
            ) : null}
            <span className="pos-gateway-brand-tag">Frente de caixa</span>
          </div>
        </div>
      <div className="pos-gateway-header-right">
        {operator && (
          <div className="pos-gateway-operator" aria-label="Operador logado">
            <span
              className="pos-gateway-operator-avatar"
              aria-hidden
              title={operator.name}
            >
              {operator.name.trim().slice(0, 1).toUpperCase()}
            </span>
            <div className="pos-gateway-operator-info">
              <strong>{operator.name}</strong>
              <span>
                {profileLabel(operator.profile)} · {operator.email}
              </span>
            </div>
          </div>
        )}
        {onExit ? (
          <button type="button" className="pos-gateway-exit" onClick={onExit}>
            ← Sair para o sistema
          </button>
        ) : null}
      </div>
    </div>
  );
}

function PosGateway({
  session,
  operator,
  isFetching,
  notice,
  pendingComanda,
  isManagerView,
  openSessions,
  currentUserId,
  gatewayBlocked,
  gatewayBlockMessages,
  onDismissCheckoutFailure,
  onDismissNotice,
  onExit,
  onEnter,
  onEnterSession,
  onSelectOtherSession,
  onAfterOpen,
  pdvCapabilities,
  pdvTerminalNumber,
  pdvTerminalName,
  hideManagerChrome,
}: {
  session: CashSession | null;
  operator: Operator | null;
  isFetching: boolean;
  notice: string | null;
  pendingComanda?: boolean;
  isManagerView: boolean;
  openSessions: OpenSessionSummary[];
  currentUserId: string | null;
  gatewayBlocked: boolean;
  gatewayBlockMessages: string[];
  onDismissCheckoutFailure: () => void;
  onDismissNotice: () => void;
  onExit?: () => void;
  onEnter: () => void;
  onEnterSession: (sessionId: string) => void;
  onSelectOtherSession: () => void;
  onAfterOpen: (session: CashSession) => void;
  pdvCapabilities: PdvTerminalCapabilities;
  pdvTerminalNumber: number | null;
  pdvTerminalName: string | null;
  hideManagerChrome?: boolean;
}) {
  const [opening, setOpening] = useState('0,00');
  const [err, setErr] = useState<string | null>(null);
  /** Gerente: caixa (de qualquer operador) escolhido para lançar movimento. */
  const [movementTarget, setMovementTarget] = useState<OpenSessionSummary | null>(null);
  const [movementNotice, setMovementNotice] = useState<string | null>(null);

  const openMut = useMutation({
    mutationFn: () =>
      api<CashSession>('/cash/open', {
        method: 'POST',
        json: { openingBalance: parseDecimal(opening) },
      }),
    onSuccess: (session) => {
      setErr(null);
      // Propaga o objeto recém-criado: o pai (SalesPage) popula o cache
      // do `GET /cash/session` instantaneamente — sem aguardar o refetch.
      onAfterOpen(session);
    },
    onError: (e: Error) => setErr(e.message),
  });

  // Só considera "tem caixa aberto" se o status real ainda for OPEN.
  // Isso evita brechas quando o cache fica desatualizado por um instante.
  const hasOpen = !!session && session.status === 'OPEN';
  const staleOpenCash = hasOpen && cashSessionFromPreviousDay(session.openedAt);

  return (
    <div className="pos-gateway">
      <PosGatewayHeader operator={operator} onExit={onExit} />
      <div className="pos-gateway-main">
        <div className="pos-gateway-content">
          <h1 className="pos-gateway-title">
            Olá{operator ? `, ${operator.name.split(' ')[0]}` : ''}
          </h1>
          <p className="pos-gateway-subtitle">
            {pdvCapabilities.isSatellite
              ? 'PDV secundário: continue o caixa já aberto para registrar vendas. Abertura e fechamento ficam no PDV mestre.'
              : 'Para começar a registrar vendas, abra um novo caixa ou continue o atendimento em um caixa já aberto.'}
          </p>

          {pdvTerminalNumber != null && (
            <p
              className="pos-gateway-subtitle"
              style={{ marginTop: '-0.5rem', fontSize: '0.88rem', opacity: 0.9 }}
            >
              Estação: PDV <strong>{pdvTerminalNumber}</strong>
              {pdvTerminalName ? ` · ${pdvTerminalName}` : ''}
              {pdvCapabilities.isSatellite ? ' · secundário' : ' · mestre'}
            </p>
          )}

          {pdvCapabilities.isSatellite && !hasOpen && (
            <div className="pos-gateway-notice" role="alert" style={{ cursor: 'default' }}>
              Não há caixa aberto. Abra o caixa no <strong>PDV mestre</strong> e volte aqui para
              continuar vendendo.
            </div>
          )}

          {pendingComanda && (
            <div
              role="status"
              style={{
                marginBottom: '1rem',
                padding: '0.85rem 1rem',
                borderRadius: 10,
                background: 'rgba(34, 197, 94, 0.18)',
                border: '1px solid rgba(134, 239, 172, 0.45)',
                color: '#bbf7d0',
                fontSize: '0.92rem',
                lineHeight: 1.45,
              }}
            >
              <strong style={{ display: 'block', marginBottom: '0.25rem' }}>
                Cobrança de comanda pendente
              </strong>
              {hasOpen
                ? 'Entre no PDV para carregar a comanda e finalizar com F2.'
                : 'Abra o caixa abaixo; a comanda será carregada automaticamente no PDV.'}
            </div>
          )}

          {gatewayBlocked && gatewayBlockMessages.length > 0 && (
            <div
              role="alert"
              style={{
                marginBottom: '1rem',
                padding: '0.85rem 1rem',
                borderRadius: 10,
                background: 'rgba(220, 38, 38, 0.22)',
                border: '1px solid rgba(252,165,165,0.5)',
                color: '#fecaca',
                fontSize: '0.92rem',
                lineHeight: 1.45,
              }}
            >
              <strong style={{ display: 'block', marginBottom: '0.45rem' }}>PDV e caixa bloqueados nesta estação</strong>
              <ul style={{ margin: 0, paddingLeft: '1.1rem' }}>
                {gatewayBlockMessages.map((m, i) => (
                  <li key={i}>{m}</li>
                ))}
              </ul>
              <div style={{ marginTop: '0.65rem', display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                <button type="button" className="pos-gateway-btn pos-gateway-btn-secondary" onClick={onDismissCheckoutFailure}>
                  Limpar aviso da última tentativa (neste navegador)
                </button>
                <span style={{ fontSize: '0.8rem', opacity: 0.85 }}>
                  Pendências gravadas na venda exigem ação do gerente: menu <strong>Vendas</strong> → cancelar erro fiscal ou usar a API «limpar fiscal».
                </span>
              </div>
            </div>
          )}

          {staleOpenCash && (
            <div className="pos-gateway-stale-cash" role="alert">
              <strong>Caixa de outro dia ainda aberto — vendas bloqueadas</strong>
              <p>
                Este caixa foi aberto em <strong>{formatDate(session.openedAt)}</strong>. O sistema
                não aceita vendas neste caixa. Feche o caixa em aberto e abra um novo para o dia de
                hoje
                {pdvCapabilities.isSatellite
                  ? ' — o fechamento é feito no PDV mestre.'
                  : ' (entre no PDV, use Fechar caixa e depois abra um caixa novo).'}
              </p>
            </div>
          )}

          {notice && (
            <div
              className="pos-gateway-notice"
              role="status"
              onClick={onDismissNotice}
              title="Clique para dispensar"
            >
              ✓ {notice}
            </div>
          )}

          <div className="pos-gateway-grid">
            {/* ----- Continuar com caixa aberto ----- */}
            <article
              className="pos-gateway-card"
              data-disabled={hasOpen ? 'false' : 'true'}
            >
              <div className="pos-gateway-card-icon is-continue" aria-hidden>
                ▶
              </div>
              <h3>Continuar com caixa aberto</h3>
              <p className="pos-gateway-card-desc">
                {pendingComanda
                  ? 'Entrar no PDV para cobrar a comanda do salão (F2).'
                  : 'Retomar o atendimento no caixa que ficou aberto do último uso.'}
              </p>

              {session ? (
                // Importante: o backend de /cash/session retorna apenas o
                // caixa do `user.sub` do JWT, então um caixa aqui sempre
                // pertence ao operador logado. Não exibimos "Operador"
                // novamente para evitar confusão — ele já aparece no header
                // e no card "Abrir novo caixa".
                <dl className="pos-gateway-card-info">
                  <dt>Aberto em</dt>
                  <dd>{formatDate(session.openedAt)}</dd>
                  <dt>Saldo inicial</dt>
                  <dd>{formatBRL(session.openingBalance)}</dd>
                </dl>
              ) : (
                <dl className="pos-gateway-card-info">
                  <dt>Status</dt>
                  <dd>Você não possui caixa em aberto</dd>
                </dl>
              )}

              <div className="pos-gateway-card-cta">
                <button
                  type="button"
                  className="pos-gateway-btn pos-gateway-btn-primary"
                  disabled={!hasOpen || isFetching || gatewayBlocked}
                  onClick={onEnter}
                  title={
                    gatewayBlocked
                      ? 'Regularize pendências antes de operar.'
                      : isFetching
                      ? 'Atualizando status do caixa…'
                      : hasOpen
                        ? 'Entrar no PDV'
                        : 'Não há caixa aberto'
                  }
                >
                  {isFetching && !hasOpen
                    ? 'Verificando…'
                    : pendingComanda
                      ? 'Cobrar comanda no PDV'
                      : 'Entrar no PDV'}
                </button>
              </div>
            </article>

            <article
              className="pos-gateway-card"
              data-disabled={pdvCapabilities.canOpenCash ? (hasOpen ? 'true' : 'false') : 'true'}
            >
              <div className="pos-gateway-card-icon is-open" aria-hidden>
                +
              </div>
              <h3>Abrir novo caixa</h3>
              <p className="pos-gateway-card-desc">
                {pdvCapabilities.canOpenCash
                  ? 'Iniciar uma nova sessão informando o saldo de troco (fundo de caixa).'
                  : 'Função do PDV mestre. Neste secundário só é possível vender no caixa já aberto.'}
              </p>

              {operator && (
                <dl className="pos-gateway-card-info">
                  <dt>Operador</dt>
                  <dd>{operator.name}</dd>
                  <dt>Perfil</dt>
                  <dd>{profileLabel(operator.profile)}</dd>
                </dl>
              )}

              {pdvCapabilities.canOpenCash ? (
                <div className="pos-gateway-card-input">
                  <label htmlFor="opening">Saldo inicial (R$)</label>
                  <input
                    id="opening"
                    inputMode="decimal"
                    value={opening}
                    disabled={hasOpen}
                    onChange={(e) => setOpening(e.target.value)}
                    onFocus={(e) => e.currentTarget.select()}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !hasOpen && !gatewayBlocked) openMut.mutate();
                    }}
                    placeholder="0,00"
                  />
                </div>
              ) : null}

              <div className="pos-gateway-card-cta">
                <button
                  type="button"
                  className="pos-gateway-btn pos-gateway-btn-secondary"
                  disabled={!pdvCapabilities.canOpenCash || hasOpen || openMut.isPending || gatewayBlocked}
                  onClick={() => {
                    if (!pdvCapabilities.canOpenCash) return;
                    openMut.mutate();
                  }}
                >
                  {pdvCapabilities.canOpenCash
                    ? openMut.isPending
                      ? 'Abrindo…'
                      : 'Abrir caixa'
                    : 'Somente no PDV mestre'}
                </button>
              </div>
            </article>
          </div>

          {hasOpen && pdvCapabilities.canOpenCash && (
            <p
              style={{
                marginTop: '1.5rem',
                textAlign: 'center',
                fontSize: '0.85rem',
                color: 'rgba(255,255,255,0.65)',
              }}
            >
              Já existe um caixa aberto para este operador. Feche-o antes de abrir
              um novo (use o botão <strong>Fechar caixa</strong> dentro do PDV).
            </p>
          )}

          {/* === Bloco exclusivo do gerente: outros caixas abertos === */}
          {isManagerView && !hideManagerChrome && !pdvCapabilities.isSatellite && (
            <ManagerOpenSessions
              sessions={openSessions}
              currentUserId={currentUserId}
              notice={movementNotice}
              gatewayBlocked={gatewayBlocked}
              onDismissNotice={() => setMovementNotice(null)}
              onSelect={onSelectOtherSession}
              onEnterSession={onEnterSession}
              onLaunchMovement={(target) => {
                setMovementNotice(null);
                setMovementTarget(target);
              }}
            />
          )}

          {err && <div className="pos-gateway-error">{err}</div>}
        </div>
      </div>

      <PdvProceduresOverlay
        open={Boolean(movementTarget)}
        sessionId={movementTarget?.id ?? null}
        sessionLabel={movementTarget ? openSessionLabel(movementTarget) : null}
        onClose={() => setMovementTarget(null)}
        onSuccess={(msg) => setMovementNotice(msg)}
      />
    </div>
  );
}

/** «#12 · Rayelle» — identifica o caixa alvo nos lançamentos do gerente. */
function openSessionLabel(session: OpenSessionSummary): string {
  const control = session.controlNumber ? `#${session.controlNumber}` : null;
  const name = session.user?.name?.trim() || null;
  return [control, name].filter(Boolean).join(' · ') || 'aberto';
}

/**
 * Lista compacta dos caixas abertos (inclusive de outros operadores) — apenas
 * visível para perfis gerentes. O gerente entra no PDV de qualquer caixa OPEN
 * (próprio ou de um operador Caixa), com opções liberadas.
 */
function ManagerOpenSessions({
  sessions,
  currentUserId,
  notice,
  gatewayBlocked,
  onDismissNotice,
  onSelect,
  onEnterSession,
  onLaunchMovement,
}: {
  sessions: OpenSessionSummary[];
  currentUserId: string | null;
  notice: string | null;
  gatewayBlocked: boolean;
  onDismissNotice: () => void;
  onSelect: () => void;
  onEnterSession: (sessionId: string) => void;
  onLaunchMovement: (session: OpenSessionSummary) => void;
}) {
  const others = sessions.filter((s) => s.userId !== currentUserId);

  return (
    <section className="pos-gateway-manager">
      <header>
        <h3>Caixas abertos no momento</h3>
        <span>
          {sessions.length}{' '}
          {sessions.length === 1 ? 'caixa aberto' : 'caixas abertos'}
        </span>
      </header>
      <p className="pos-gateway-manager-hint">
        Como <strong>gerente</strong>, use <strong>Entrar no PDV</strong> para operar o caixa
        aberto de qualquer operador (ex.: Caixa), com todas as opções liberadas.
      </p>
      {notice && (
        <p
          className="pos-gateway-manager-notice"
          role="status"
          onClick={onDismissNotice}
          title="Clique para dispensar"
        >
          ✓ {notice}
        </p>
      )}
      {sessions.length === 0 ? (
        <p className="pos-gateway-manager-empty">
          Nenhum caixa aberto no momento.
        </p>
      ) : (
        <ul>
          {sessions.map((s) => {
            const mine = s.userId === currentUserId;
            return (
              <li key={s.id} className={mine ? 'is-mine' : 'is-other'}>
                <div className="pos-gateway-manager-avatar" aria-hidden>
                  {s.user?.name?.trim().slice(0, 1).toUpperCase() ?? '?'}
                </div>
                <div className="pos-gateway-manager-info">
                  <strong>
                    {s.controlNumber ? `#${s.controlNumber} · ` : ''}
                    {s.user?.name ?? '—'}
                    {mine ? (
                      <span className="pos-gateway-manager-tag">você</span>
                    ) : (
                      <span className="pos-gateway-manager-tag is-other">operador</span>
                    )}
                  </strong>
                  <span>
                    Aberto em {new Date(s.openedAt).toLocaleString('pt-BR')} · fundo{' '}
                    {formatBRL(s.openingBalance)}
                  </span>
                </div>
                <span className="pos-gateway-manager-balance">
                  +{formatBRL(s.movementsIn)} / −{formatBRL(s.movementsOut)}
                </span>
                <div className="pos-gateway-manager-actions">
                  <button
                    type="button"
                    className={
                      'pos-gateway-manager-action' +
                      (mine ? '' : ' is-enter is-primary')
                    }
                    disabled={mine && gatewayBlocked}
                    onClick={() => onEnterSession(s.id)}
                    title={
                      mine && gatewayBlocked
                        ? 'Regularize pendências antes de operar o seu caixa.'
                        : mine
                          ? 'Entrar no seu PDV'
                          : `Entrar no PDV no caixa de ${s.user?.name ?? 'operador'} (gerente)`
                    }
                  >
                    Entrar no PDV
                  </button>
                  <button
                    type="button"
                    className="pos-gateway-manager-action"
                    onClick={() => onLaunchMovement(s)}
                    title="Sangria, despesa ou suprimento neste caixa"
                  >
                    Lançar movimento
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {others.length > 0 && (
        <button type="button" className="pos-gateway-manager-cta" onClick={onSelect}>
          Ver detalhes no menu Caixa →
        </button>
      )}
    </section>
  );
}

/* ----------------------------------------------------------------------------
 * Tela do PDV (full-screen) com o caixa já aberto
 * ------------------------------------------------------------------------- */

function PosScreen({
  session,
  operator,
  pdvTerminalId,
  pdvTerminalNumber,
  pdvTerminalName,
  pdvCapabilities,
  onExit,
  onCashClosed,
}: {
  session: CashSession;
  operator: Operator | null;
  pdvTerminalId: string | null;
  pdvTerminalNumber: number | null;
  pdvTerminalName: string | null;
  pdvCapabilities: PdvTerminalCapabilities;
  onExit: () => void;
  onCashClosed: () => void;
}) {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const qc = useQueryClient();
  const productSearchStaleMs = isGestorVendDesktop() ? 120_000 : 0;
  const staleCashBlocksSales = cashSessionFromPreviousDay(session.openedAt);

  /* --- estado do carrinho atual --- */
  const [lines, setLines] = useState<CartLine[]>([]);
  const linesRef = useRef(lines);
  linesRef.current = lines;
  /** Rascunho de qty enquanto digita (permite "0," / "1,25"). */
  const [qtyDraft, setQtyDraft] = useState<Record<string, string>>({});
  const [focusQtyVariantId, setFocusQtyVariantId] = useState<string | null>(null);
  const qtyInputRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const [discount, setDiscount] = useState(0);
  const [surcharge, setSurcharge] = useState(0);
  const [receiptNote, setReceiptNote] = useState('');
  const [customer, setCustomer] = useState<Customer | null>(null);
  /** CPF digitado no fechamento quando a venda é Balcão (sem cliente). */
  const [consumerCpf, setConsumerCpf] = useState('');
  const customerRef = useRef(customer);
  customerRef.current = customer;
  const [sellerUserId, setSellerUserId] = useState(() => {
    try {
      return localStorage.getItem('gv_pdv_seller_user_id') || '';
    } catch {
      return '';
    }
  });
  const salesStaffQ = useQuery({
    queryKey: ['users', 'for-sales'],
    queryFn: () =>
      api<Array<{ id: string; name: string; profile: UserProfile }>>('/users/for-sales'),
    staleTime: 60_000,
  });
  useEffect(() => {
    const staff = salesStaffQ.data;
    if (!staff?.length) return;
    setSellerUserId((prev) => {
      if (prev && staff.some((u) => u.id === prev)) return prev;
      const op = operator?.id && staff.some((u) => u.id === operator.id) ? operator.id : staff[0]!.id;
      return op;
    });
  }, [salesStaffQ.data, operator?.id]);
  useEffect(() => {
    if (!sellerUserId) return;
    try {
      localStorage.setItem('gv_pdv_seller_user_id', sellerUserId);
    } catch {
      /* ignore */
    }
  }, [sellerUserId]);
  const [payments, setPayments] = useState<CartPayment[]>([]);
  /** Comanda do salão sendo cobrada neste PDV (fecha após a venda). */
  const [serviceTab, setServiceTab] = useState<{
    id: string;
    number: number;
    displayName: string;
    label: string;
    guestCount: number;
    fulfillment?: 'SALON' | 'DELIVERY' | 'PICKUP' | string;
    deliveryFeeAmount?: number;
  } | null>(null);
  const serviceTabRef = useRef(serviceTab);
  serviceTabRef.current = serviceTab;
  const [serviceOrder, setServiceOrder] = useState<{
    id: string;
    number: number;
    balanceDue: number;
  } | null>(null);
  const serviceOrderRef = useRef(serviceOrder);
  serviceOrderRef.current = serviceOrder;
  const [manufacturingDeposit, setManufacturingDeposit] = useState<{
    id: string;
    number: number;
    amount: number;
  } | null>(null);
  const manufacturingDepositRef = useRef(manufacturingDeposit);
  manufacturingDepositRef.current = manufacturingDeposit;
  const [osLookup, setOsLookup] = useState('');
  const serviceTabLoadedRef = useRef<string | null>(null);
  const [tabLookup, setTabLookup] = useState('');
  const [tabLookupBusy, setTabLookupBusy] = useState(false);
  const [tabCandidates, setTabCandidates] = useState<
    Array<{ id: string; number: number; tableLabel: string; itemCount: number; total: number }>
  >([]);

  /* --- estado da UI --- */
  const [scannerValue, setScannerValue] = useState('');
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [suggestIdx, setSuggestIdx] = useState(0);
  const [customerOpen, setCustomerOpen] = useState(false);
  /** Modal aberto por crediário/requisição: não permitir voltar a “Balcão”. */
  const [customerPickRequiresIdentity, setCustomerPickRequiresIdentity] = useState(false);
  const [customerSearch, setCustomerSearch] = useState('');
  const [customerSearchIdx, setCustomerSearchIdx] = useState(0);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [returnSale, setReturnSale] = useState<{ id: string; number: number } | null>(null);
  const [draftsOpen, setDraftsOpen] = useState(false);
  const [draftNoteId, setDraftNoteId] = useState<string | null>(null);
  const [draftNoteText, setDraftNoteText] = useState('');
  const draftNoteSavedRef = useRef('');
  const [exitDraftOpen, setExitDraftOpen] = useState(false);
  const [activePdvDraftId, setActivePdvDraftId] = useState<string | null>(null);
  /** Quantidade de cada item que este rascunho mantém no local Reserva. */
  const [draftReservedByVariant, setDraftReservedByVariant] = useState<Record<string, number>>({});
  const draftReservedRef = useRef<Record<string, number>>({});
  const [closeOpen, setCloseOpen] = useState(false);
  const [closingByMethod, setClosingByMethod] = useState<Record<CloseMethodKey, string>>({
    CASH: '',
    CARD: '',
    PIX: '',
    CREDIT: '',
    REQUISITION: '',
    OTHER: '',
    EXPENSE: '',
  });
  const [closingNotes, setClosingNotes] = useState('');
  const [closeErr, setCloseErr] = useState<string | null>(null);
  const [toast, setToast] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  /**
   * Overlay full-screen do pagamento (acionado por F2). Quando aberta, o
   * teclado entra em modo "tap to pay": 1=Dinheiro, 2=Cartão, 3=Pix,
   * 4=Crediário, 5=Outro, Enter=Confirmar, Esc=Voltar.
   */
  const [paymentMenuOpen, setPaymentMenuOpen] = useState(false);
  /** Pagamento crediário/requisição aguardando seleção de cliente. */
  const [pendingCreditPayment, setPendingCreditPayment] = useState<CartPayment | null>(null);
  /** Overlay F3: sangria / despesa / suprimento no caixa aberto. */
  const [proceduresOpen, setProceduresOpen] = useState(false);
  /** Modal de desconto por item (R$ ou %). */
  const [itemDiscountDraft, setItemDiscountDraft] = useState<{
    variantId: string;
    mode: 'BRL' | 'PCT';
    value: string;
  } | null>(null);
  /** Após concluir venda: atalho para cupom não fiscal (bobina térmica). */
  const [receiptPrompt, setReceiptPrompt] = useState<{ id: string; number: number } | null>(null);

  const [printPrefsOpen, setPrintPrefsOpen] = useState(false);

  const scannerRef = useRef<HTMLInputElement>(null);
  const customerSearchRef = useRef<HTMLInputElement>(null);

  /** Devoluções / ajustes de vendas já concluídas (API: admin/manager). */
  const [saleLineRemoveDraft, setSaleLineRemoveDraft] = useState<{
    sale: SaleSummary;
    selectedItemId: string;
  } | null>(null);
  const canManagePastSales = isManager() && pdvCapabilities.canManagePastSales;
  const [permModal, setPermModal] = useState<
    | null
    | { kind: 'discount_finish' }
    | { kind: 'cancel_sale'; saleId: string; saleNumber: number }
    | { kind: 'fiscal_cancel'; docId: string; saleNumber: number }
  >(null);
  const [permModalError, setPermModalError] = useState<string | null>(null);

  /* --- queries --- */

  const permissionsQ = useQuery({
    queryKey: ['users', 'me', 'permissions'],
    queryFn: () => api<UserPermissionsResponse>('/users/me/permissions'),
    staleTime: 30_000,
  });

  const managerBypass = isManager();
  const hasDiscountGrant = hasUserPermission(permissionsQ.data, 'SALE_DISCOUNT');
  const hasCancelGrant = hasUserPermission(permissionsQ.data, 'SALE_CANCEL');
  const hasFiscalCancelGrant = hasUserPermission(permissionsQ.data, 'FISCAL_DOC_CANCEL');
  /** Gerente não pede senha; caixa pode tentar (senha da permissão ou do gerente). */
  const canApplyDiscount = managerBypass || true;
  const canCancelSale = managerBypass || true;
  const canCancelFiscalDoc = managerBypass || true;
  const discountNeedsPassword = !managerBypass;
  const authPasswordHint = (hasGrant: boolean) =>
    hasGrant
      ? 'Informe a senha de autorização cadastrada para esta permissão.'
      : 'Informe a senha do gerente para autorizar esta operação.';

  function applyDiscount(value: number) {
    const v = Math.max(0, value);
    setDiscount(v);
  }

  function applySurcharge(value: number) {
    if (serviceTabRef.current) return; // taxas da comanda vêm da empresa
    setSurcharge(Math.max(0, value));
  }

  async function requestFinalizeSale() {
    if (cashSessionFromPreviousDay(session.openedAt)) {
      setToast({ kind: 'err', text: STALE_CASH_SALE_BLOCK_MESSAGE });
      setPaymentMenuOpen(false);
      return;
    }
    const creditPays = payments.filter((p) => isCustomerCreditKind(p.method));
    if (creditPays.length) {
      if (!customer?.id) {
        setToast({
          kind: 'err',
          text: 'Informe o cliente para finalizar com crediário ou requisição.',
        });
        openCustomerDialog({ requiresIdentity: true });
        return;
      }
      let cust = customer;
      try {
        const summary = await fetchCustomerCreditSummary(cust.id);
        cust = mergeCreditIntoCustomer(cust, summary);
        setCustomer(cust);
      } catch (e) {
        setToast({
          kind: 'err',
          text: e instanceof Error ? e.message : 'Não foi possível consultar o limite do cliente.',
        });
        return;
      }
      const byKind = new Map<string, number>();
      for (const p of creditPays) {
        byKind.set(p.method, Math.round(((byKind.get(p.method) ?? 0) + p.amount) * 100) / 100);
      }
      for (const [method, amount] of byKind) {
        if (method === 'REQUISITION') continue;
        const available =
          method === 'REQUISITION'
            ? Number(cust.requisitionAvailable ?? NaN)
            : Number(cust.creditAvailable ?? NaN);
        const limit =
          method === 'REQUISITION'
            ? Number(cust.requisitionLimit ?? 0)
            : Number(cust.creditLimit ?? 0);
        if (!Number.isFinite(available)) {
          setToast({
            kind: 'err',
            text: 'Não foi possível validar o saldo do cliente. Tente selecionar o cliente novamente (F4).',
          });
          return;
        }
        if (amount > available + 0.005) {
          const label = method === 'REQUISITION' ? 'requisição' : 'crédito';
          setToast({
            kind: 'err',
            text:
              `Limite de ${label} insuficiente. Limite: ${formatBRL(limit)}; ` +
              `disponível: ${formatBRL(available)}; valor: ${formatBRL(amount)}.`,
          });
          return;
        }
      }
    }

    if (!customer?.id && consumerCpf.replace(/\D/g, '')) {
      const cpf = validateCpf(consumerCpf);
      if (!cpf.ok) {
        setToast({ kind: 'err', text: cpf.reason });
        return;
      }
    }

    const hasItemDiscount = lines.some((l) => l.discount > 0.005);
    if ((discount > 0 || hasItemDiscount) && discountNeedsPassword) {
      setPermModalError(null);
      setPermModal({ kind: 'discount_finish' });
      return;
    }
    createSale.mutate(undefined);
  }

  /* --- queries (continuação) --- */

  const companyQ = useQuery({
    queryKey: ['company'],
    queryFn: () =>
      api<
        RestaurantFeesCompany & {
          saleReceiptAutoPrint?: boolean;
          saleReceiptPrinterHint?: string | null;
          pdvDocumentMode?: 'NON_FISCAL_RECEIPT' | 'ELECTRONIC_FISCAL_PLANNED';
          scaleMode?: ScaleMode;
          scaleAutoConfirmMs?: number;
          barcodeWeightPattern?: string | null;
          restaurantModuleEnabled?: boolean;
          serviceOrderModuleEnabled?: boolean;
          cashExpenseInPresentedTotal?: boolean;
          pdvDraftsEnabled?: boolean;
        }
      >('/company'),
    staleTime: 60_000,
  });

  const pdvDraftsEnabled = Boolean(companyQ.data?.pdvDraftsEnabled);

  const pdvDraftsQ = useQuery({
    queryKey: ['pdv-drafts'],
    queryFn: () => api<PdvDraftRow[]>('/pdv/drafts'),
    enabled: pdvDraftsEnabled,
    staleTime: 20_000,
  });

  const savePdvDraftMut = useMutation({
    mutationFn: (payload: Record<string, unknown>) =>
      api<PdvDraftRow>('/pdv/drafts', { method: 'POST', json: payload }),
    onSuccess: (row) => {
      setActivePdvDraftId(row.id);
      void qc.invalidateQueries({ queryKey: ['pdv-drafts'] });
    },
  });

  const cancelPdvDraftMut = useMutation({
    mutationFn: (id: string) => api(`/pdv/drafts/${id}/cancel`, { method: 'POST' }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['pdv-drafts'] });
    },
  });

  const saveDraftNoteMut = useMutation({
    mutationFn: (input: { id: string; notes: string }) =>
      api<PdvDraftRow>(`/pdv/drafts/${input.id}/notes`, {
        method: 'POST',
        json: { notes: input.notes.trim() || null },
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['pdv-drafts'] });
    },
    onError: (e) => {
      setToast({
        kind: 'err',
        text: e instanceof Error ? e.message : 'Não foi possível salvar a observação.',
      });
    },
  });

  const restaurantPdv =
    Boolean(companyQ.data?.restaurantModuleEnabled) || hasRestaurantPlan();

  const serviceOrderPdv =
    hasServiceOrderModule() && companyQ.data?.serviceOrderModuleEnabled === true;

  const scaleMode = (companyQ.data?.scaleMode ?? 'MANUAL') as ScaleMode;
  const scale = usePosScale({
    mode: scaleMode === 'BARCODE_LABEL' ? 'MANUAL' : scaleMode,
    autoConfirmMs: companyQ.data?.scaleAutoConfirmMs ?? 700,
    enabled: true,
  });

  const sales = useQuery({
    queryKey: ['sales'],
    queryFn: () => api<SaleSummary[]>('/sales'),
  });

  const salesTodayQ = useQuery({
    queryKey: ['sales', 'today'],
    queryFn: () => {
      const now = new Date();
      const from = startOfLocalDay(now).toISOString();
      const to = endOfLocalDay(now).toISOString();
      return api<SaleSummary[]>(`/sales?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
    },
    refetchInterval: 60_000,
  });

  const customerSearchQ = useQuery({
    queryKey: ['customers', 'search', customerSearch],
    queryFn: () =>
      api<CustomerSearchRow[]>(
        `/customers/search?q=${encodeURIComponent(customerSearch.trim())}`,
      ),
    enabled: customerOpen && customerSearch.trim().length >= 1,
    staleTime: 0,
  });

  const search = useQuery({
    queryKey: ['products', 'search', scannerValue],
    queryFn: () => api<ProductSearchRow[]>(`/products/search?q=${encodeURIComponent(scannerValue.trim())}`),
    enabled: suggestOpen && scannerValue.trim().length >= 1,
    staleTime: productSearchStaleMs,
  });

  /**
   * Recarrega o saldo de cada item do carrinho direto da API (sem cache).
   * Necessário após inventário/entrada — o `stockTotal` gravado na linha
   * ficava congelado e o PDV continuava avisando "sem estoque".
   */
  const refreshCartStock = useCallback(async () => {
    const snapshot = linesRef.current;
    if (!snapshot.length || serviceTabRef.current) return;
    const unique = [...new Map(snapshot.map((l) => [l.variantId, l])).values()];
    const updates = await Promise.all(
      unique.map(async (l) => {
        const q = (l.barcode || l.sku || l.productName).trim();
        if (!q) return null;
        try {
          const matches = await api<ProductSearchRow[]>(
            `/products/search?q=${encodeURIComponent(q)}`,
          );
          const hit =
            matches.find((m) => m.variantId === l.variantId) ??
            matches.find(
              (m) =>
                (l.barcode && m.barcode === l.barcode) ||
                (l.sku && m.sku === l.sku),
            );
          if (!hit) return null;
          return {
            variantId: l.variantId,
            stockTotal: parseDecimal(hit.stockTotal),
            minStock: parseDecimal(hit.minStock),
          };
        } catch {
          return null;
        }
      }),
    );
    const byId = new Map(
      updates.filter(Boolean).map((u) => [u!.variantId, u!] as const),
    );
    if (!byId.size) return;
    setLines((prev) =>
      prev.map((l) => {
        const u = byId.get(l.variantId);
        return u ? { ...l, stockTotal: u.stockTotal, minStock: u.minStock } : l;
      }),
    );
  }, []);

  const openPaymentMenu = useCallback(async () => {
    if (linesRef.current.length === 0) return;
    if (cashSessionFromPreviousDay(session.openedAt)) {
      setToast({ kind: 'err', text: STALE_CASH_SALE_BLOCK_MESSAGE });
      return;
    }
    await refreshCartStock();
    setPayments([]);
    setPendingCreditPayment(null);
    if (customerRef.current?.id) {
      try {
        const summary = await fetchCustomerCreditSummary(customerRef.current.id);
        setCustomer((prev) => {
          if (prev && prev.id === customerRef.current?.id) {
            return mergeCreditIntoCustomer(prev, summary);
          }
          return prev;
        });
      } catch {
        /* segue com saldo em cache; validação na finalização reconsulta */
      }
    }
    setPaymentMenuOpen(true);
  }, [refreshCartStock, session.openedAt]);

  /**
   * Detalhe da sessão (incluindo o `summary.byMethod` com o esperado para o
   * fechamento). Carregado sob demanda: só fetcha quando o modal de fechar
   * caixa abre, evitando trabalho desnecessário.
   */
  const closeDetailQ = useQuery({
    queryKey: ['cash', 'sessions', session.id, 'detail'],
    queryFn: () =>
      api<{
        summary: {
          byMethod: Record<string, number>;
          totalCompleted: number;
          totalReceivedAtSale?: number;
          totalDeferredSales?: number;
          movementBreakdown?: CashMovementBreakdown;
        };
      }>(`/cash/sessions/${session.id}`),
    enabled: closeOpen,
  });

  /* --- foco automático no scanner --- */

  useEffect(() => {
    scannerRef.current?.focus();
  }, []);

  useEffect(() => {
    if (toast) {
      const t = setTimeout(() => setToast(null), toast.kind === 'err' ? 6000 : 2400);
      return () => clearTimeout(t);
    }
  }, [toast]);

  useEffect(() => {
    function onPrintFailed(ev: Event) {
      const detail = (ev as CustomEvent<{ error?: string }>).detail;
      const msg = detail?.error?.trim() || 'Falha ao enviar cupom à impressora.';
      setToast({ kind: 'err', text: msg });
    }
    window.addEventListener('gv-print-failed', onPrintFailed);
    return () => window.removeEventListener('gv-print-failed', onPrintFailed);
  }, []);

  /* --- carregar comanda do salão (?comanda=id ou sessionStorage) --- */
  type ServiceTabPayload = {
    id: string;
    number: number;
    status: string;
    guestCount?: number;
    fulfillment?: 'SALON' | 'DELIVERY' | 'PICKUP' | string;
    deliveryFeeAmount?: string | number;
    customer?: { id: string; name: string } | null;
    table: { code: string; label: string | null; area: { name: string } } | null;
    station?: { code: string; label: string | null } | null;
    items: Array<{
      status: string;
      quantity: string | number;
      unitPrice: string | number;
      discount?: string | number;
      variant: {
        id: string;
        sku: string;
        barcode: string | null;
        product: { name: string; taxUnit: string | null };
      };
    }>;
  };

  function applyServiceTabToCart(tab: ServiceTabPayload) {
    const tabName = formatServiceTabLabel(tab);
    if (tab.status !== 'OPEN') {
      setToast({ kind: 'err', text: `Comanda ${tabName} não está aberta.` });
      return false;
    }
    const active = tab.items.filter((i) => i.status !== 'CANCELLED');
    if (!active.length) {
      setToast({ kind: 'err', text: `Comanda ${tabName} sem itens.` });
      return false;
    }

    const byVariant = new Map<string, CartLine>();
    for (const it of active) {
      const taxUnit = normalizeTaxUnit(it.variant.product.taxUnit);
      const qty = roundCartQty(Number(it.quantity), taxUnit);
      const unitPrice = Number(it.unitPrice);
      const lineDiscount = Math.max(0, Number(it.discount ?? 0));
      const prev = byVariant.get(it.variant.id);
      if (prev) {
        prev.quantity = roundCartQty(prev.quantity + qty, taxUnit);
        prev.discount = Math.max(0, prev.discount + lineDiscount);
      } else {
        byVariant.set(it.variant.id, {
          variantId: it.variant.id,
          productName: it.variant.product.name,
          sku: it.variant.sku,
          barcode: it.variant.barcode,
          unitPrice,
          quantity: qty,
          discount: lineDiscount,
          stockTotal: 0,
          minStock: 0,
          taxUnit,
          fromComanda: true,
        });
      }
    }

    setLines([...byVariant.values()]);
    setQtyDraft({});
    setDiscount(0);
    setPayments([]);
    setTabCandidates([]);
    if (tab.customer) {
      setCustomer({ id: tab.customer.id, name: tab.customer.name });
    } else {
      setCustomer(null);
    }
    const deliveryChannel = isDeliveryChannel(tab.fulfillment);
    const tableLabel = tab.table
      ? `${tab.table.area.name} / ${tab.table.label || tab.table.code}`
      : deliveryChannel
        ? tab.fulfillment === 'PICKUP'
          ? 'retirada'
          : 'delivery'
        : 'sem mesa';
    const guests = Math.max(1, Math.floor(Number(tab.guestCount ?? 1)) || 1);
    const deliveryFee = deliveryChannel ? Math.max(0, Number(tab.deliveryFeeAmount ?? 0)) : 0;
    setServiceTab({
      id: tab.id,
      number: tab.number,
      displayName: tabName,
      label: tableLabel,
      guestCount: guests,
      fulfillment: tab.fulfillment,
      deliveryFeeAmount: deliveryFee,
    });
    const itemsSub = [...byVariant.values()].reduce(
      (s, l) => s + l.unitPrice * l.quantity - l.discount,
      0,
    );
    if (deliveryChannel) {
      setSurcharge(deliveryFee);
    } else {
      const fees = calcRestaurantFees(companyQ.data, itemsSub, guests);
      setSurcharge(fees.feesTotal);
    }
    serviceTabLoadedRef.current = tab.id;
    try {
      sessionStorage.setItem(GV_PDV_COMANDA_KEY, tab.id);
    } catch {
      /* ignore */
    }
    setPaymentMenuOpen(false);
    setToast({
      kind: 'ok',
      text: `Comanda ${tabName} carregada (${tableLabel}). Confira os itens e use F2 para pagar.`,
    });
    return true;
  }

  async function loadServiceTabById(tabId: string) {
    const tab = await api<ServiceTabPayload>(
      `/restaurant/tabs/${encodeURIComponent(tabId)}`,
    );
    applyServiceTabToCart(tab);
  }

  async function lookupServiceTab(raw: string) {
    const q = raw.trim();
    if (!q) return;
    setTabLookupBusy(true);
    setTabCandidates([]);
    try {
      const res = await api<{
        match: string;
        tab: ServiceTabPayload | null;
        candidates: Array<{
          id: string;
          number: number;
          tableLabel: string;
          itemCount: number;
          total: number;
        }>;
      }>(`/restaurant/tabs/lookup?q=${encodeURIComponent(q)}`);
      if (res.tab) {
        applyServiceTabToCart(res.tab);
        setTabLookup('');
        return;
      }
      if (res.candidates?.length) {
        setTabCandidates(res.candidates);
        setToast({
          kind: 'ok',
          text: `Mesa com ${res.candidates.length} comandas abertas — escolha uma.`,
        });
        return;
      }
      setToast({ kind: 'err', text: `Nenhuma comanda encontrada para "${q}".` });
    } catch (e) {
      setToast({
        kind: 'err',
        text: e instanceof Error ? e.message : 'Falha ao buscar comanda',
      });
    } finally {
      setTabLookupBusy(false);
    }
  }

  useEffect(() => {
    let tabId = searchParams.get('comanda')?.trim() || '';
    if (!tabId) {
      try {
        tabId = sessionStorage.getItem(GV_PDV_COMANDA_KEY)?.trim() || '';
      } catch {
        tabId = '';
      }
    }
    if (!tabId) return;
    if (serviceTabLoadedRef.current === tabId) return;

    let cancelled = false;
    (async () => {
      try {
        await loadServiceTabById(tabId);
      } catch (e) {
        if (!cancelled) {
          serviceTabLoadedRef.current = null;
          try {
            sessionStorage.removeItem(GV_PDV_COMANDA_KEY);
          } catch {
            /* ignore */
          }
          setToast({
            kind: 'err',
            text: e instanceof Error ? e.message : 'Falha ao carregar comanda',
          });
        }
      }
    })();

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  /* --- totais derivados --- */

  const subtotal = useMemo(
    () => lines.reduce((s, l) => s + l.unitPrice * l.quantity - (l.discount || 0), 0),
    [lines],
  );
  const restaurantFees = useMemo(() => {
    if (!serviceTab) return null;
    if (isDeliveryChannel(serviceTab.fulfillment)) return null;
    return calcRestaurantFees(companyQ.data, subtotal, serviceTab.guestCount);
  }, [serviceTab, companyQ.data, subtotal]);

  // Comanda: surcharge = taxas (serviço+couvert+garçom); delivery: taxa de entrega; PDV balcão: F9 livre.
  useEffect(() => {
    if (!serviceTab) return;
    if (isDeliveryChannel(serviceTab.fulfillment)) {
      setSurcharge(Number(serviceTab.deliveryFeeAmount ?? 0));
      return;
    }
    if (!restaurantFees) return;
    setSurcharge(restaurantFees.feesTotal);
  }, [serviceTab, restaurantFees]);

  const paymentFormsQ = useQuery({
    queryKey: ['payment-forms', 'active'],
    queryFn: () => api<PaymentForm[]>('/payment-forms?active=1'),
    staleTime: 60_000,
  });
  const paymentFormById = useMemo(() => {
    const m = new Map<string, PaymentForm>();
    for (const f of paymentFormsQ.data ?? []) m.set(f.id, f);
    return m;
  }, [paymentFormsQ.data]);

  /** Taxa de cartão repassada (sobre o valor da mercadoria já lançado em pagamentos CARD). */
  const cardFeeSurcharge = useMemo(() => {
    let sum = 0;
    for (const p of payments) {
      if (p.method !== 'CARD' || !p.paymentFormId) continue;
      const form = paymentFormById.get(p.paymentFormId);
      if (!form?.passAdminFeeToCustomer) continue;
      sum += calcAdminFee(p.amount, form.adminFeePercent, form.adminFeeFixed);
    }
    return Math.round(sum * 100) / 100;
  }, [payments, paymentFormById]);

  const merchandiseTotal = Math.max(0, subtotal - discount + surcharge);
  const total = merchandiseTotal + cardFeeSurcharge;
  const paidSum = useMemo(() => payments.reduce((s, p) => s + p.amount, 0), [payments]);
  /** Restante da mercadoria (pagamentos ainda não incluem o repasse de taxa). */
  const remaining = Math.max(0, merchandiseTotal - paidSum);
  const change = Math.max(0, paidSum - merchandiseTotal);
  const canFinish = lines.length > 0 && merchandiseTotal > 0 && paidSum + 0.02 >= merchandiseTotal;

  const receiptAutoSummary = useMemo(() => {
    const m = getPosAutoPrintMode();
    const c = companyQ.data?.saleReceiptAutoPrint ?? false;
    if (m === 'on') return 'Cupom: auto (esta máquina)';
    if (m === 'off') return 'Cupom: manual (esta máquina)';
    return c ? 'Cupom: auto (empresa)' : 'Cupom: manual (empresa)';
  }, [companyQ.data?.saleReceiptAutoPrint]);

  /* --- mutações --- */

  const createSale = useMutation({
    mutationFn: async (permissionPassword?: string) => {
      if (cashSessionFromPreviousDay(session.openedAt)) {
        throw new Error(STALE_CASH_SALE_BLOCK_MESSAGE);
      }
      const draftId = activePdvDraftId;
      if (draftId) {
        await api(`/pdv/drafts/${draftId}/cancel`, { method: 'POST' });
        setActivePdvDraftId(null);
        void qc.invalidateQueries({ queryKey: ['pdv-drafts'] });
      }
      return api<{ id: string; number: number }>('/sales', {
        method: 'POST',
        json: {
          customerId: customer?.id ?? null,
          consumerDocument: customer?.id ? undefined : consumerCpf.replace(/\D/g, '') || undefined,
          discount,
          surcharge,
          serviceFeeAmount: restaurantFees?.serviceFee ?? 0,
          couvertAmount: restaurantFees?.couvert ?? 0,
          waiterTipAmount: restaurantFees?.waiterTip ?? 0,
          guestCount: serviceTabRef.current?.guestCount,
          permissionPassword: permissionPassword || undefined,
          cashSessionId: session.id,
          sellerUserId: sellerUserId || undefined,
          terminalId: pdvTerminalId,
          source: serviceTabRef.current
            ? isDeliveryChannel(serviceTabRef.current.fulfillment)
              ? 'DELIVERY'
              : 'RESTAURANT'
            : serviceOrderRef.current
              ? 'SERVICE_ORDER'
              : undefined,
          deductStock: manufacturingDepositRef.current
            ? false
            : serviceTabRef.current
              ? isDeliveryChannel(serviceTabRef.current.fulfillment)
                ? (companyQ.data as { deliveryStockMode?: string } | undefined)?.deliveryStockMode ===
                  'SALE_ONLY'
                : false
              : undefined,
          externalRef: manufacturingDepositRef.current
            ? `MFG:${manufacturingDepositRef.current.number}`
            : serviceTabRef.current
              ? `tab:${serviceTabRef.current.number}`
              : serviceOrderRef.current
                ? `OS:${serviceOrderRef.current.number}`
                : undefined,
          notes: manufacturingDepositRef.current
            ? `Sinal projeto fabricação #${manufacturingDepositRef.current.number}`
            : serviceTabRef.current
              ? `Comanda ${serviceTabRef.current.displayName}`
              : serviceOrderRef.current
                ? `OS #${serviceOrderRef.current.number}`
                : undefined,
          receiptNote:
            companyQ.data?.pdvDocumentMode === 'ELECTRONIC_FISCAL_PLANNED'
              ? null
              : receiptNote.trim() || null,
          items: lines.map((l) => ({
            variantId: l.variantId,
            quantity: l.quantity,
            unitPrice: l.unitPrice,
            discount: l.discount > 0 ? l.discount : 0,
          })),
          payments: payments.map((p) => ({
            method: p.method,
            amount: p.amount,
            installments:
              p.method === 'CREDIT'
                ? 1
                : p.method === 'REQUISITION' || p.method === 'CARD'
                  ? p.installments
                  : 1,
            paymentFormId: p.paymentFormId ?? null,
            paymentIntentId: p.paymentIntentId ?? null,
            authCode: p.authCode ?? null,
          })),
        },
      });
    },
    onSuccess: async (sale) => {
      sessionStorage.removeItem(GV_POS_CHECKOUT_FAILURE_KEY);
      setPermModal(null);
      setPermModalError(null);
      const tabClosing = serviceTabRef.current;
      const osClosing = serviceOrderRef.current;
      if (tabClosing) {
        try {
          await api(`/restaurant/tabs/${encodeURIComponent(tabClosing.id)}/close`, {
            method: 'POST',
            json: { saleId: sale.id },
          });
          void qc.invalidateQueries({ queryKey: ['restaurant'] });
          try {
            sessionStorage.removeItem(GV_PDV_COMANDA_KEY);
          } catch {
            /* ignore */
          }
        } catch (e) {
          setToast({
            kind: 'err',
            text:
              `Venda #${sale.number} ok, mas a comanda ${tabClosing.displayName} não fechou: ` +
              (e instanceof Error ? e.message : 'erro'),
          });
        }
      }
      if (osClosing) {
        try {
          await api(`/service-orders/${encodeURIComponent(osClosing.id)}/link-sale`, {
            method: 'POST',
            json: { saleId: sale.id },
          });
          void qc.invalidateQueries({ queryKey: ['service-orders'] });
        } catch (e) {
          setToast({
            kind: 'err',
            text:
              `Venda #${sale.number} ok, mas a OS #${osClosing.number} não foi vinculada: ` +
              (e instanceof Error ? e.message : 'erro'),
          });
        }
      }
      let mfgProjectId = '';
      try {
        mfgProjectId = sessionStorage.getItem(GV_MFG_DEPOSIT_PROJECT_KEY)?.trim() ?? '';
      } catch {
        /* ignore */
      }
      if (mfgProjectId) {
        try {
          await api(`/manufacturing/projects/${encodeURIComponent(mfgProjectId)}/link-deposit`, {
            method: 'POST',
            json: { saleId: sale.id },
          });
          void qc.invalidateQueries({ queryKey: ['manufacturing'] });
          try {
            sessionStorage.removeItem(GV_MFG_DEPOSIT_PROJECT_KEY);
          } catch {
            /* ignore */
          }
          setToast({
            kind: 'ok',
            text: `Venda #${sale.number} vinculada como sinal do projeto de fabricação.`,
          });
        } catch (e) {
          try {
            sessionStorage.removeItem(GV_MFG_DEPOSIT_PROJECT_KEY);
          } catch {
            /* ignore */
          }
          setToast({
            kind: 'err',
            text:
              `Venda #${sale.number} concluída. Vincule o sinal em Fábrica (ID da venda: ${sale.id}): ` +
              (e instanceof Error ? e.message : 'erro'),
          });
        }
      }
      qc.invalidateQueries({ queryKey: ['cash', 'pdv-readiness'] });
      qc.invalidateQueries({ queryKey: ['sales'] });
      qc.invalidateQueries({ queryKey: ['dashboard'] });
      qc.invalidateQueries({ queryKey: ['reports', 'sales-summary'] });
      qc.invalidateQueries({ queryKey: ['card-transactions'] });
      const concluded = total;
      resetSale();
      setPaymentMenuOpen(false);
      const auto = effectiveAutoPrintAfterSale(companyQ.data?.saleReceiptAutoPrint ?? false);
      if (auto) {
        queueSaleReceiptAutoPrint(sale.id);
        setReceiptPrompt(null);
      } else {
        setReceiptPrompt({ id: sale.id, number: sale.number });
      }
      if (!mfgProjectId) {
        setToast({
          kind: 'ok',
          text: tabClosing
            ? `Venda #${sale.number} · comanda ${tabClosing.displayName} fechada ${formatBRL(concluded)}`
            : `Venda #${sale.number} concluída ${formatBRL(concluded)}`,
        });
      }
      scannerRef.current?.focus();
    },
    onError: (e: Error) => {
      try {
        sessionStorage.setItem(GV_POS_CHECKOUT_FAILURE_KEY, JSON.stringify({ message: e.message, at: new Date().toISOString() }));
      } catch {
        /* ignore */
      }
      qc.invalidateQueries({ queryKey: ['cash', 'pdv-readiness'] });
      void qc.invalidateQueries({ queryKey: ['products', 'search'] });
      void refreshCartStock();
      setToast({ kind: 'err', text: e.message });
    },
  });

  const cancelSale = useMutation({
    mutationFn: ({ id, permissionPassword }: { id: string; permissionPassword: string }) =>
      api(`/sales/${id}/cancel`, {
        method: 'POST',
        json: { permissionPassword },
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['sales'] });
      qc.invalidateQueries({ queryKey: ['reports', 'sales-summary'] });
      qc.invalidateQueries({ queryKey: ['cash'] });
      setPermModal(null);
      setPermModalError(null);
      setToast({ kind: 'ok', text: 'Venda cancelada. Estoque estornado.' });
    },
    onError: (e: Error) => {
      setPermModalError(e.message);
      setToast({ kind: 'err', text: e.message });
    },
  });

  const cancelFiscalDocMut = useMutation({
    mutationFn: ({ docId, permissionPassword }: { docId: string; permissionPassword: string }) =>
      api(`/fiscal/documents/${encodeURIComponent(docId)}/cancel`, {
        method: 'POST',
        json: {
          permissionPassword,
          xJust: 'Cancelamento solicitado pelo emitente no GestorVend.',
        },
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['sales'] });
      qc.invalidateQueries({ queryKey: ['sales', 'today'] });
      qc.invalidateQueries({ queryKey: ['fiscal', 'documents'] });
      setPermModal(null);
      setPermModalError(null);
      setToast({ kind: 'ok', text: 'Documento fiscal cancelado.' });
    },
    onError: (e: Error) => {
      setPermModalError(e.message);
      setToast({ kind: 'err', text: e.message });
    },
  });

  const removeSaleLineMut = useMutation({
    mutationFn: ({ saleId, itemId }: { saleId: string; itemId: string }) =>
      api(`/sales/${saleId}/items/${encodeURIComponent(itemId)}/remove`, {
        method: 'POST',
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['sales'] });
      qc.invalidateQueries({ queryKey: ['sales', 'today'] });
      qc.invalidateQueries({ queryKey: ['reports', 'sales-summary'] });
      qc.invalidateQueries({ queryKey: ['cash'] });
      setSaleLineRemoveDraft(null);
      setToast({ kind: 'ok', text: 'Item removido da venda. Totais e pagamentos foram recalculados.' });
    },
    onError: (e: Error) => setToast({ kind: 'err', text: e.message }),
  });

  /** Libera PDV/caixa quando a pendência foi tratada externamente (gerente/admin). */
  const clearFiscalIntegrationMut = useMutation({
    mutationFn: (saleId: string) =>
      api(`/sales/${encodeURIComponent(saleId)}/fiscal-integration/clear`, { method: 'POST' }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['sales'] });
      qc.invalidateQueries({ queryKey: ['sales', 'today'] });
      qc.invalidateQueries({ queryKey: ['cash', 'pdv-readiness'] });
      setToast({ kind: 'ok', text: 'Pendência fiscal da venda limpa — PDV pode seguir quando as regras do caixa permitirem.' });
    },
    onError: (e: Error) => setToast({ kind: 'err', text: e.message }),
  });

  const queueFiscalDocumentMut = useMutation({
    mutationFn: ({ saleId, kind }: { saleId: string; kind: 'NFC_E' | 'NF_E' }) =>
      api('/fiscal/documents/queue', { method: 'POST', json: { saleId, kind } }),
    onSuccess: (_data, vars) => {
      qc.invalidateQueries({ queryKey: ['sales'] });
      qc.invalidateQueries({ queryKey: ['sales', 'today'] });
      qc.invalidateQueries({ queryKey: ['fiscal', 'documents'] });
      setToast({
        kind: 'ok',
        text: `${vars.kind === 'NF_E' ? 'NF-e' : 'NFC-e'} enfileirada (worker processa em até ~1 min).`,
      });
    },
    onError: (e: Error) => setToast({ kind: 'err', text: e.message }),
  });

  const electronicFiscalPlanned =
    companyQ.data?.pdvDocumentMode === 'ELECTRONIC_FISCAL_PLANNED';

  const includeExpenseInPresentedTotal = Boolean(companyQ.data?.cashExpenseInPresentedTotal);
  const closeReconTotalLabels = reconciliationTotalLabel(includeExpenseInPresentedTotal);

  // Soma de todos os valores contados por método -> total declarado.
  const closingTotal = useMemo(
    () =>
      sumDeclaredForClosingBalance(closingByMethod, {
        includeExpenseInPresentedTotal,
      }),
    [closingByMethod, includeExpenseInPresentedTotal],
  );

  const closeReconSummary = useMemo(() => {
    if (!closeDetailQ.data?.summary.byMethod) return null;
    const openingNum = parseDecimal(session.openingBalance);
    return computeClosingReconTotals(
      closeDetailQ.data.summary.byMethod,
      closingByMethod,
      openingNum,
      { includeExpenseInPresentedTotal },
    );
  }, [
    closeDetailQ.data?.summary.byMethod,
    closingByMethod,
    session.openingBalance,
    includeExpenseInPresentedTotal,
  ]);

  const closeCash = useMutation({
    mutationFn: () => {
      // Mantém o JSON enviado limpo: ignora chaves com valor zero/vazio para
      // não poluir a auditoria com entradas sem significado.
      const payload: Record<string, number> = {};
      for (const [k, v] of Object.entries(closingByMethod)) {
        const num = parseDecimal(v);
        if (num > 0) payload[k] = num;
      }
      return api('/cash/close', {
        method: 'POST',
        json: {
          closingBalance: closingTotal,
          closingByMethod: payload,
          closingNotes: closingNotes.trim() || null,
          sessionId: session.id,
        },
      });
    },
    onSuccess: (closed) => {
      setCloseOpen(false);
      setCloseErr(null);
      onCashClosed();
      setToast({ kind: 'ok', text: 'Caixa fechado com sucesso.' });
      const closedId =
        closed && typeof closed === 'object' && 'id' in closed
          ? String((closed as { id?: string }).id ?? session.id)
          : session.id;
      queueCashCloseAutoPrint(closedId);
    },
    onError: (e: Error) => setCloseErr(e.message),
  });

  /* --- ações do carrinho --- */

  const addLineFromProduct = useCallback((p: ProductSearchRow, qtyOverride?: number) => {
    const promo = p.promoPrice ? parseDecimal(p.promoPrice) : 0;
    const retail = parseDecimal(p.retailPrice);
    const unitPrice = promo > 0 && promo < retail ? promo : retail;
    const taxUnit = normalizeTaxUnit(p.taxUnit);
    const fractional = isFractionalTaxUnit(taxUnit);
    const initialQty =
      qtyOverride != null && qtyOverride > 0
        ? roundCartQty(qtyOverride, taxUnit)
        : fractional
          ? 1
          : 1;

    setLines((prev) => {
      const idx = prev.findIndex((l) => l.variantId === p.variantId);
      if (idx >= 0) {
        if (fractional) {
          if (qtyOverride != null && qtyOverride > 0) {
            return prev.map((l, i) =>
              i === idx ? { ...l, quantity: roundCartQty(qtyOverride, l.taxUnit) } : l,
            );
          }
          // Metro, peso ou volume: não soma +1 — o operador informa a quantidade.
          return prev;
        }
        const step = qtyStepForUnit(prev[idx]!.taxUnit);
        return prev.map((l, i) =>
          i === idx
            ? { ...l, quantity: roundCartQty(l.quantity + step, l.taxUnit) }
            : l,
        );
      }
      return [
        ...prev,
        {
          variantId: p.variantId,
          productName: p.productName,
          sku: p.sku,
          barcode: p.barcode,
          unitPrice,
          quantity: initialQty,
          discount: 0,
          stockTotal: parseDecimal(p.stockTotal),
          minStock: parseDecimal(p.minStock),
          taxUnit,
          isService: Boolean(p.isService) || normalizeTaxUnit(taxUnit) === 'SERV',
        },
      ];
    });
    setScannerValue('');
    setSuggestOpen(false);
    setSuggestIdx(0);
    if (fractional && (qtyOverride == null || qtyOverride <= 0)) {
      setFocusQtyVariantId(p.variantId);
      setToast({
        kind: 'ok',
        text: `Informe o peso/quantidade em ${qtyUnitLabel(taxUnit)}`,
      });
    }
  }, []);

  useEffect(() => {
    if (!focusQtyVariantId) return;
    const el = qtyInputRefs.current[focusQtyVariantId];
    if (el) {
      el.focus();
      el.select();
    }
    setFocusQtyVariantId(null);
  }, [focusQtyVariantId, lines]);

  function updateLineQty(variantId: string, qty: number) {
    const line = lines.find((l) => l.variantId === variantId);
    const rounded = roundCartQty(qty, line?.taxUnit);
    if (rounded <= 0) {
      setLines((prev) => prev.filter((l) => l.variantId !== variantId));
      setQtyDraft((d) => {
        const next = { ...d };
        delete next[variantId];
        return next;
      });
      return;
    }
    setLines((prev) =>
      prev.map((l) =>
        l.variantId === variantId ? { ...l, quantity: roundCartQty(qty, l.taxUnit) } : l,
      ),
    );
    setQtyDraft((d) => {
      if (d[variantId] === undefined) return d;
      const next = { ...d };
      delete next[variantId];
      return next;
    });
  }

  function commitQtyDraft(variantId: string) {
    const raw = qtyDraft[variantId];
    if (raw === undefined) return;
    const n = parseDecimal(raw);
    updateLineQty(variantId, n);
  }

  function removeLine(variantId: string) {
    setLines((prev) => prev.filter((l) => l.variantId !== variantId));
    setQtyDraft((d) => {
      const next = { ...d };
      delete next[variantId];
      return next;
    });
  }

  function buildPdvDraftPayload() {
    return {
      reservationId: activePdvDraftId,
      customerId: customer?.id ?? null,
      pdvTerminalId: pdvTerminalId ?? null,
      pdvSellerUserId: sellerUserId || null,
      discount,
      surcharge,
      notes: electronicFiscalPlanned ? null : receiptNote,
      items: lines.map((l) => ({
        variantId: l.variantId,
        quantity: l.quantity,
        unitPrice: l.unitPrice,
        discount: l.discount,
        skipStock: Boolean(l.fromComanda || l.mfgDeposit || l.isService),
      })),
    };
  }

  function rememberDraftReservation(draft: PdvDraftRow | null) {
    const map: Record<string, number> = {};
    if (draft) {
      for (const it of draft.items) {
        if (it.variant?.product?.isService) continue;
        const q = Number(it.quantity);
        if (!(q > 0)) continue;
        map[it.variantId] = (map[it.variantId] ?? 0) + q;
      }
    }
    draftReservedRef.current = map;
    setDraftReservedByVariant(map);
  }

  function saveDraftNote(draft: PdvDraftRow, text: string) {
    const next = text.trim().slice(0, 500);
    if (next === draftNoteSavedRef.current) return;
    const previous = draftNoteSavedRef.current;
    draftNoteSavedRef.current = next;
    saveDraftNoteMut.mutate(
      { id: draft.id, notes: next },
      {
        onSuccess: (row) => {
          const saved = (row.notes ?? '').trim();
          if (draftNoteSavedRef.current === next) draftNoteSavedRef.current = saved;
          if (activePdvDraftId === draft.id) setReceiptNote(row.notes ?? '');
        },
        onError: () => {
          if (draftNoteSavedRef.current === next) draftNoteSavedRef.current = previous;
        },
      },
    );
  }

  function openDraftNote(draft: PdvDraftRow) {
    if (draftNoteId && draftNoteId !== draft.id) {
      const prev = (pdvDraftsQ.data ?? []).find((row) => row.id === draftNoteId);
      if (prev) saveDraftNote(prev, draftNoteText);
    }
    if (draftNoteId === draft.id) {
      saveDraftNote(draft, draftNoteText);
      setDraftNoteId(null);
      return;
    }
    const saved = (draft.notes ?? '').trim();
    draftNoteSavedRef.current = saved;
    setDraftNoteText(draft.notes ?? '');
    setDraftNoteId(draft.id);
  }

  function closeDraftsModal() {
    if (draftNoteId) {
      const current = (pdvDraftsQ.data ?? []).find((row) => row.id === draftNoteId);
      if (current) saveDraftNote(current, draftNoteText);
    }
    setDraftNoteId(null);
    setDraftsOpen(false);
  }

  function applyPdvDraft(draft: PdvDraftRow) {
    setActivePdvDraftId(draft.id);
    rememberDraftReservation(draft);
    setDiscount(Number(draft.discount) || 0);
    setSurcharge(Number(draft.pdvSurcharge ?? 0) || 0);
    setReceiptNote(draft.notes ?? '');
    setCustomer(
      draft.customer?.id
        ? {
            id: draft.customer.id,
            name: draft.customer.name,
          }
        : null,
    );
    if (draft.pdvSellerUserId) setSellerUserId(draft.pdvSellerUserId);
    const nextLines = draft.items.map((it) => ({
      variantId: it.variantId,
      productName: it.variant?.product?.name ?? 'Produto',
      sku: it.variant?.sku ?? '',
      barcode: it.variant?.barcode ?? null,
      unitPrice: Number(it.unitPrice),
      quantity: Number(it.quantity),
      discount: Number(it.discount) || 0,
      stockTotal: 0,
      minStock: 0,
      taxUnit: it.variant?.product?.taxUnit ?? it.variant?.taxUnit ?? 'UN',
      isService: it.variant?.product?.isService,
    }));
    linesRef.current = nextLines;
    setLines(nextLines);
    setPayments([]);
    setDraftsOpen(false);
    void refreshCartStock();
  }

  async function savePdvDraftAndLeave() {
    try {
      await savePdvDraftMut.mutateAsync(buildPdvDraftPayload());
      setActivePdvDraftId(null);
      resetSale();
      setExitDraftOpen(false);
      onExit();
    } catch (e) {
      setToast({
        kind: 'err',
        text: e instanceof Error ? e.message : 'Não foi possível salvar o rascunho.',
      });
    }
  }

  function resetSale(releaseDraft = false) {
    if (releaseDraft && activePdvDraftId) {
      const id = activePdvDraftId;
      setActivePdvDraftId(null);
      void cancelPdvDraftMut.mutate(id);
    }
    draftReservedRef.current = {};
    setDraftReservedByVariant({});
    setLines([]);
    setQtyDraft({});
    setDiscount(0);
    setSurcharge(0);
    setReceiptNote('');
    setCustomer(null);
    setConsumerCpf('');
    setPayments([]);
    setScannerValue('');
    setSuggestOpen(false);
    setServiceTab(null);
    setServiceOrder(null);
    setManufacturingDeposit(null);
    setOsLookup('');
    setTabCandidates([]);
    setTabLookup('');
    serviceTabLoadedRef.current = null;
    try {
      sessionStorage.removeItem(GV_PDV_COMANDA_KEY);
      sessionStorage.removeItem(GV_MFG_DEPOSIT_PROJECT_KEY);
    } catch {
      /* ignore */
    }
    if (searchParams.get('comanda')) {
      const next = new URLSearchParams(searchParams);
      next.delete('comanda');
      setSearchParams(next, { replace: true });
    }
    if (searchParams.get('os')) {
      const next = new URLSearchParams(searchParams);
      next.delete('os');
      setSearchParams(next, { replace: true });
    }
  }

  async function loadManufacturingDepositProject(projectId: string) {
    type MfgPdvProject = {
      id: string;
      number: number;
      depositAmount: string;
      finishedVariant: {
        id: string;
        sku: string;
        product: { name: string };
      };
    };
    try {
      const project = await api<MfgPdvProject>(`/manufacturing/projects/${projectId}`);
      const amount = parseDecimal(project.depositAmount);
      if (amount <= 0) {
        setToast({
          kind: 'err',
          text: 'Informe o sinal previsto (R$) no projeto em Fábrica e abra o PDV de novo.',
        });
        return;
      }
      setManufacturingDeposit({ id: project.id, number: project.number, amount });
      try {
        sessionStorage.setItem(GV_MFG_DEPOSIT_PROJECT_KEY, project.id);
      } catch {
        /* ignore */
      }
      setLines([
        {
          variantId: project.finishedVariant.id,
          productName: `Sinal — Projeto #${project.number} · ${project.finishedVariant.product.name}`,
          sku: project.finishedVariant.sku,
          barcode: null,
          unitPrice: amount,
          quantity: 1,
          discount: 0,
          stockTotal: 0,
          minStock: 0,
          taxUnit: 'UN',
          isService: true,
          mfgDeposit: true,
        },
      ]);
      setQtyDraft({});
      setDiscount(0);
      setSurcharge(0);
      setPayments([]);
      setToast({
        kind: 'ok',
        text: `Sinal ${formatBRL(amount)} no carrinho (sem baixa de estoque). Finalize com F2.`,
      });
    } catch (e) {
      setToast({
        kind: 'err',
        text: e instanceof Error ? e.message : 'Falha ao carregar sinal do projeto',
      });
    }
  }

  async function loadServiceOrderByNumber(num: string) {
    const q = String(num ?? '').trim();
    if (!q) return;
    try {
      const rows = await api<
        Array<{
          id: string;
          number: number;
          status: string;
          balanceDue: number;
          customer: { id: string; name: string };
          items: Array<{
            variantId: string | null;
            quantity: string;
            unitPrice: string;
            discount: string;
            variant?: {
              id: string;
              sku: string;
              barcode: string | null;
              product: { name: string; isService?: boolean };
            } | null;
          }>;
        }>
      >(`/service-orders/search?q=${encodeURIComponent(q)}`);
      const order = rows.find((r) => String(r.number) === q) ?? rows[0];
      if (!order) {
        setToast({ kind: 'err', text: `OS #${q} não encontrada.` });
        return;
      }
      if (order.status !== 'READY' && order.status !== 'DELIVERED') {
        setToast({ kind: 'err', text: `OS #${order.number} não está pronta para faturar.` });
        return;
      }
      const preview = await api<{
        canBill: boolean;
        balanceDue: number;
        order: typeof order;
      }>(`/service-orders/${order.id}/billing-preview`);
      if (!preview.canBill) {
        setToast({
          kind: 'err',
          text: 'OS com itens sem produto do catálogo — ajuste na tela de Ordens de Serviço.',
        });
        return;
      }
      const cart: typeof lines = [];
      for (const it of order.items) {
        if (!it.variantId || !it.variant) continue;
        cart.push({
          variantId: it.variant.id,
          productName: it.variant.product.name,
          sku: it.variant.sku,
          barcode: it.variant.barcode,
          unitPrice: Number(it.unitPrice),
          quantity: Number(it.quantity),
          discount: Number(it.discount ?? 0),
          stockTotal: 0,
          minStock: 0,
          taxUnit: 'UN',
        });
      }
      if (!cart.length) {
        setToast({ kind: 'err', text: 'OS sem itens faturáveis.' });
        return;
      }
      setLines(cart);
      setQtyDraft({});
      setDiscount(0);
      setSurcharge(0);
      setPayments([]);
      setServiceTab(null);
      setCustomer({ id: order.customer.id, name: order.customer.name });
      setServiceOrder({
        id: order.id,
        number: order.number,
        balanceDue: preview.balanceDue,
      });
      setToast({
        kind: 'ok',
        text: `OS #${order.number} carregada — saldo ${formatBRL(preview.balanceDue)}. Use F2 para pagar.`,
      });
    } catch (e) {
      setToast({
        kind: 'err',
        text: e instanceof Error ? e.message : 'Falha ao carregar OS',
      });
    }
  }

  useEffect(() => {
    if (!serviceOrderPdv) return;
    const osNum = searchParams.get('os')?.trim();
    if (!osNum) return;
    void loadServiceOrderByNumber(osNum);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams, serviceOrderPdv]);

  useEffect(() => {
    if (serviceOrderPdv) return;
    setServiceOrder(null);
    setOsLookup('');
  }, [serviceOrderPdv]);

  useEffect(() => {
    const cid = searchParams.get('mfgCustomer')?.trim();
    const pid = searchParams.get('mfgProject')?.trim();
    if (pid) {
      try {
        sessionStorage.setItem(GV_MFG_DEPOSIT_PROJECT_KEY, pid);
      } catch {
        /* ignore */
      }
    }
    if (!cid && !pid) return;
    void (async () => {
      try {
        if (cid) {
          const row = await api<CustomerSearchRow>(`/customers/${cid}`);
          await selectCustomerFromSearch(row);
        }
        if (pid) {
          await loadManufacturingDepositProject(pid);
        } else if (cid) {
          setToast({
            kind: 'ok',
            text: 'Cliente do projeto de fabricação carregado no PDV.',
          });
        }
      } catch (e) {
        setToast({
          kind: 'err',
          text: e instanceof Error ? e.message : 'Falha ao carregar cliente do projeto',
        });
      } finally {
        const next = new URLSearchParams(searchParams);
        next.delete('mfgCustomer');
        next.delete('mfgProject');
        setSearchParams(next, { replace: true });
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  function closeCustomerDialog() {
    setCustomerOpen(false);
    setCustomerSearch('');
    setCustomerSearchIdx(0);
    setCustomerPickRequiresIdentity(false);
  }

  function openCustomerDialog(opts?: { requiresIdentity?: boolean }) {
    setCustomerSearch('');
    setCustomerSearchIdx(0);
    setCustomerPickRequiresIdentity(Boolean(opts?.requiresIdentity));
    setCustomerOpen(true);
  }

  function selectCustomer(c: Customer | null) {
    setCustomer(c);
    if (!c) setPendingCreditPayment(null);
    closeCustomerDialog();
  }

  async function selectCustomerFromSearch(c: CustomerSearchRow) {
    let merged: Customer = {
      id: c.id,
      name: c.name,
      document: c.document,
      creditLimit: c.creditLimit,
      requisitionLimit: c.requisitionLimit,
      creditAvailable: c.creditAvailable,
      requisitionAvailable: c.requisitionAvailable,
    };
    try {
      const summary = await fetchCustomerCreditSummary(c.id);
      merged = mergeCreditIntoCustomer(merged, summary);
    } catch {
      /* usa dados da busca se a consulta falhar */
    }
    selectCustomer(merged);
    if (pendingCreditPayment) {
      setPayments((prev) => [...prev, pendingCreditPayment]);
      setPendingCreditPayment(null);
      if (!paymentMenuOpen) setPaymentMenuOpen(true);
    }
  }

  function handleAddPayment(p: CartPayment) {
    if (isCustomerCreditKind(p.method)) {
      if (!customer?.id) {
        setPendingCreditPayment(p);
        openCustomerDialog({ requiresIdentity: true });
        setToast({
          kind: 'err',
          text: 'Selecione o cliente para usar crediário ou requisição.',
        });
        return;
      }
    }
    setPayments((prev) => [...prev, p]);
  }

  function handleCustomerSearchKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    const results = customerSearchQ.data ?? [];
    if (e.key === 'Enter') {
      e.preventDefault();
      const picked = results[customerSearchIdx];
      if (picked) void selectCustomerFromSearch(picked);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setCustomerSearchIdx((i) => Math.min(Math.max(results.length - 1, 0), i + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setCustomerSearchIdx((i) => Math.max(0, i - 1));
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeCustomerDialog();
    }
  }

  useEffect(() => {
    if (!customerOpen) return;
    const t = window.setTimeout(() => customerSearchRef.current?.focus(), 0);
    return () => window.clearTimeout(t);
  }, [customerOpen]);

  /* --- pagamento apenas na overlay F2 --- */

  /* --- scanner --- */

  function handleScannerKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter') {
      e.preventDefault();
      const val = scannerValue.trim();
      if (!val) return;
      if (suggestOpen && search.data && search.data.length > 0) {
        const item = search.data[suggestIdx] ?? search.data[0];
        if (item) addLineFromProduct(item);
        return;
      }
      void resolveByCode(val);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSuggestOpen(true);
      setSuggestIdx((i) => Math.min((search.data?.length ?? 1) - 1, i + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSuggestIdx((i) => Math.max(0, i - 1));
    } else if (e.key === 'Escape') {
      setSuggestOpen(false);
      setSuggestIdx(0);
    }
  }

  async function resolveByCode(code: string) {
    try {
      const weightParsed =
        scaleMode === 'BARCODE_LABEL' || code.startsWith('2')
          ? parseBarcodeWeight(code, companyQ.data?.barcodeWeightPattern ?? undefined)
          : null;
      const searchCode = weightParsed?.plu ?? code;
      const matches = await api<ProductSearchRow[]>(
        `/products/search?q=${encodeURIComponent(searchCode)}`,
      );
      const exact =
        matches.find(
          (m) =>
            m.barcode === code ||
            m.barcode === searchCode ||
            m.sku === searchCode ||
            (m.productControlNumber != null && String(m.productControlNumber) === searchCode),
        ) ?? matches[0];
      if (exact) {
        const qtyFromScale =
          weightParsed?.weightKg ??
          (isFractionalTaxUnit(exact.taxUnit) && scale.weightKg != null && scale.stable
            ? scale.weightKg
            : undefined);
        addLineFromProduct(exact, qtyFromScale);
      } else {
        setToast({ kind: 'err', text: `Nenhum produto para "${code}"` });
        setSuggestOpen(true);
      }
    } catch (e) {
      setToast({ kind: 'err', text: (e as Error).message });
    }
  }

  /* --- atalhos globais --- */

  useEffect(() => {
    function onKey(ev: globalThis.KeyboardEvent) {
      // Quando o submenu de pagamento estiver aberto, ele captura o teclado
      // sozinho — aqui apenas evitamos disparar outros atalhos.
      if (
        customerOpen ||
        historyOpen ||
        closeOpen ||
        paymentMenuOpen ||
        proceduresOpen ||
        itemDiscountDraft
      )
        return;
      if (ev.key === 'F2') {
        ev.preventDefault();
        if (lines.length > 0 && total > 0) {
          // F2 agora abre o submenu de pagamento (fluxo de caixa real:
          // 1º bipa produtos, 2º aperta F2, 3º escolhe forma de pagamento).
          void openPaymentMenu();
        }
      } else if (ev.key === 'F3') {
        if (!pdvCapabilities.canPdvProcedures) return;
        ev.preventDefault();
        setProceduresOpen(true);
      } else if (ev.key === 'F4') {
        if (serviceTab) return; // conferência: cliente só após ir ao pagamento
        ev.preventDefault();
        openCustomerDialog();
      } else if (ev.key === 'F8') {
        ev.preventDefault();
        const v = prompt('Desconto em R$ no total da venda', String(discount));
        if (v != null) applyDiscount(parseDecimal(v));
      } else if (ev.key === 'F9') {
        ev.preventDefault();
        if (serviceTab) return; // taxas da comanda não editáveis no PDV
        const v = prompt('Acréscimo em R$ no total da venda', String(surcharge));
        if (v != null) applySurcharge(parseDecimal(v));
      } else if (ev.key === 'Escape' && lines.length > 0) {
        if (serviceTab) return; // use "Cancelar cobrança" no aviso amarelo
        if (confirm('Cancelar venda atual e limpar carrinho?')) resetSale(Boolean(activePdvDraftId));
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [
    canFinish,
    createSale,
    customerOpen,
    discount,
    surcharge,
    historyOpen,
    closeOpen,
    lines.length,
    total,
    paymentMenuOpen,
    proceduresOpen,
    itemDiscountDraft,
    serviceTab,
    openPaymentMenu,
    pdvCapabilities.canPdvProcedures,
  ]);

  function pdvSpecialSaleContext() {
    return Boolean(serviceTab || serviceOrder || manufacturingDeposit);
  }

  function tryExit() {
    if (pdvDraftsEnabled && !pdvSpecialSaleContext() && lines.length > 0) {
      setExitDraftOpen(true);
      return;
    }
    if (lines.length > 0) {
      if (!confirm('Há uma venda em andamento. Sair mesmo assim? O carrinho será descartado.')) {
        return;
      }
    }
    onExit();
  }

  /* --- render --- */

  return (
    <div className="pos-fullscreen">
      <PosTopbar
        session={session}
        operator={operator}
        salesToday={salesTodayQ.data?.filter((s) => s.status === 'COMPLETED').length ?? 0}
        receiptAutoSummary={receiptAutoSummary}
        pdvTerminalNumber={pdvTerminalNumber}
        pdvTerminalName={pdvTerminalName}
        pdvCapabilities={pdvCapabilities}
        pdvDraftsEnabled={pdvDraftsEnabled}
        pdvDraftCount={pdvDraftsQ.data?.length ?? 0}
        onOpenDrafts={() => setDraftsOpen(true)}
        onOpenPrintPrefs={() => setPrintPrefsOpen(true)}
        onOpenHistory={() => setHistoryOpen(true)}
        onOpenProcedures={() => setProceduresOpen(true)}
        onExit={tryExit}
        onCloseCash={() => {
          if (!pdvCapabilities.canCloseCash) return;
          setCloseOpen(true);
          setClosingByMethod({
            CASH: '',
            CARD: '',
            PIX: '',
            CREDIT: '',
            REQUISITION: '',
            OTHER: '',
            EXPENSE: '',
          });
          setClosingNotes('');
          setCloseErr(null);
        }}
      />

      <DeliveryPendingBanner />
      {staleCashBlocksSales && (
        <div className="pos-stale-cash-banner pos-stale-cash-banner--block no-print" role="alert">
          <span>
            Este caixa foi aberto em <strong>{formatDate(session.openedAt)}</strong>, em outro dia.
            <strong> Vendas não são aceitas neste caixa.</strong> Feche o caixa em aberto e abra um
            novo para o dia de hoje
            {pdvCapabilities.canCloseCash
              ? ' — use Fechar caixa na barra acima e depois abra um caixa novo.'
              : ' — o fechamento é feito no PDV mestre.'}
          </span>
          {pdvCapabilities.canCloseCash ? (
            <button
              type="button"
              className="pos-btn pos-btn-ghost"
              onClick={() => {
                setCloseOpen(true);
                setClosingByMethod({
                  CASH: '',
                  CARD: '',
                  PIX: '',
                  CREDIT: '',
                  REQUISITION: '',
                  OTHER: '',
                  EXPENSE: '',
                });
                setClosingNotes('');
                setCloseErr(null);
              }}
            >
              Fechar caixa
            </button>
          ) : null}
        </div>
      )}

      {receiptPrompt && (
        <div className="pos-receipt-prompt no-print" role="status">
          <span>
            Venda <strong>#{receiptPrompt.number}</strong> — cupom
            {electronicFiscalPlanned ? ' / NFC-e' : ' não fiscal'} pronto para impressão.
          </span>
          <div className="pos-receipt-prompt-actions">
            <button
              type="button"
              className="pos-btn pos-btn-ghost"
              onClick={() => {
                navigate(`/vendas/impressao?id=${encodeURIComponent(receiptPrompt.id)}`);
              }}
            >
              Imprimir cupom
            </button>
            <button
              type="button"
              className="pos-btn pos-btn-ghost"
              title="Gera um arquivo PDF em A4. Não envia para a térmica."
              onClick={() => {
                queueSaleReceiptPdf(receiptPrompt.id, { number: receiptPrompt.number });
              }}
            >
              Salvar PDF
            </button>
            <button type="button" className="pos-btn pos-btn-ghost" onClick={() => setReceiptPrompt(null)}>
              Ocultar
            </button>
          </div>
        </div>
      )}

      {serviceTab && (
        <div className="pos-receipt-prompt no-print" role="status" style={{ background: '#fef3c7' }}>
          <span>
            Conferência da <strong>comanda {serviceTab.displayName}</strong>
            {serviceTab.label ? ` · ${serviceTab.label}` : ''} — revise os itens abaixo.
            Depois <strong>F2</strong> (ou o botão) para pagar; a mesa fecha ao concluir.
          </span>
          <div className="pos-receipt-prompt-actions">
            <button
              type="button"
              className="pos-btn pos-btn-finish"
              disabled={lines.length === 0 || staleCashBlocksSales}
              onClick={() => void openPaymentMenu()}
            >
              Ir para pagamento (F2)
            </button>
            <button
              type="button"
              className="pos-btn pos-btn-ghost"
              onClick={() => {
                if (confirm('Desistir desta comanda no PDV? Os itens da comanda no salão permanecem abertos.')) {
                  resetSale();
                }
              }}
            >
              Cancelar cobrança
            </button>
          </div>
        </div>
      )}

      <div className="pos-fullscreen-body">
        <div className="pos-shell">
          {/* ---------- COLUNA ESQUERDA ---------- */}
          <div className="pos-left">
            <div className="pos-scanner" onClick={() => scannerRef.current?.focus()}>
              <span className="pos-scanner-icon" aria-hidden>
                🔍
              </span>
              <input
                ref={scannerRef}
                className="pos-scanner-input"
                type="text"
                inputMode="search"
                autoComplete="off"
                spellCheck={false}
                autoFocus
                placeholder="Bipar código, EAN, SKU ou pesquisar por nome…"
                value={scannerValue}
                onChange={(e) => {
                  setScannerValue(e.target.value);
                  setSuggestOpen(e.target.value.trim().length >= 1);
                  setSuggestIdx(0);
                }}
                onKeyDown={handleScannerKeyDown}
                onFocus={() => {
                  if (scannerValue.trim().length >= 1) setSuggestOpen(true);
                }}
              />
              <span className="pos-scanner-hint">Enter = adicionar · ↓ = pesquisa</span>
              <span className="pos-scanner-hint" title={scale.lastError ?? scale.mode}>
                · Balança: {scaleMode === 'MANUAL' ? 'manual' : scale.status}
                {scale.weightKg != null ? ` ${scale.weightKg.toFixed(3)}kg` : ''}
              </span>
              {scaleMode === 'SERIAL_DIRECT' ? (
                <button
                  type="button"
                  className="pos-btn pos-btn-ghost"
                  onClick={(e) => {
                    e.stopPropagation();
                    void scale.connectSerial();
                  }}
                >
                  Conectar
                </button>
              ) : null}

              {suggestOpen && scannerValue.trim().length >= 1 && (
                <div className="pos-suggest" role="listbox">
                  {search.isLoading && <div className="pos-suggest-empty">Pesquisando…</div>}
                  {!search.isLoading && (!search.data || search.data.length === 0) && (
                    <div className="pos-suggest-empty">Nenhum produto para “{scannerValue}”.</div>
                  )}
                  {search.data?.slice(0, 30).map((p, i) => {
                    const isService =
                      Boolean(p.isService) || normalizeTaxUnit(p.taxUnit) === 'SERV';
                    const stock = parseDecimal(p.stockTotal);
                    const min = parseDecimal(p.minStock);
                    const pillClass = isService
                      ? 'ok'
                      : stock <= 0
                        ? 'out'
                        : stock < min
                          ? 'low'
                          : 'ok';
                    return (
                      <div
                        key={p.variantId}
                        role="option"
                        aria-selected={i === suggestIdx}
                        className="pos-suggest-item"
                        onMouseEnter={() => setSuggestIdx(i)}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          addLineFromProduct(p);
                        }}
                      >
                        <div>
                          <div className="pos-suggest-name">{p.productName}</div>
                          <div className="pos-suggest-meta">
                            Cód. {p.productControlNumber ?? '—'} · SKU {p.sku}
                            {p.barcode ? ` · EAN ${p.barcode}` : ''}
                            {isFractionalTaxUnit(p.taxUnit)
                              ? ` · ${qtyUnitLabel(p.taxUnit)}`
                              : ''}
                            {isService ? ' · Serviço' : ''}
                          </div>
                        </div>
                        <div>
                          <div className="pos-suggest-price">
                            {formatBRL(p.retailPrice)}
                            {isFractionalTaxUnit(p.taxUnit)
                              ? `/${qtyUnitLabel(p.taxUnit)}`
                              : ''}
                          </div>
                          <div className={`pos-suggest-stock pos-stock-pill ${pillClass}`}>
                            {isService
                              ? 'Serviço'
                              : stock <= 0
                                ? 'Sem estoque'
                                : `Em estoque: ${formatCartQty(stock, p.taxUnit)}`}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {serviceOrderPdv && serviceOrder && (
              <div className="pos-card" style={{ marginBottom: '0.65rem', borderColor: 'var(--color-primary)' }}>
                <div className="pos-card-body" style={{ padding: '0.55rem 0.75rem' }}>
                  <strong>OS #{serviceOrder.number}</strong>
                  <span className="muted"> · saldo {formatBRL(serviceOrder.balanceDue)}</span>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    style={{ marginLeft: '0.5rem' }}
                    onClick={() => {
                      setServiceOrder(null);
                      setLines([]);
                    }}
                  >
                    Limpar
                  </button>
                </div>
              </div>
            )}

            {manufacturingDeposit && (
              <div className="pos-card" style={{ marginBottom: '0.65rem', borderColor: 'var(--color-primary)' }}>
                <div className="pos-card-body" style={{ padding: '0.55rem 0.75rem' }}>
                  <strong>Projeto fabricação #{manufacturingDeposit.number}</strong>
                  <span className="muted"> · sinal {formatBRL(manufacturingDeposit.amount)}</span>
                  <span className="muted" style={{ display: 'block', fontSize: '0.85rem', marginTop: '0.2rem' }}>
                    Venda sem baixa de estoque do produto acabado. Ao concluir, vincula ao projeto.
                  </span>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    style={{ marginLeft: '0.5rem', marginTop: '0.35rem' }}
                    onClick={() => {
                      setManufacturingDeposit(null);
                      try {
                        sessionStorage.removeItem(GV_MFG_DEPOSIT_PROJECT_KEY);
                      } catch {
                        /* ignore */
                      }
                      setLines([]);
                    }}
                  >
                    Limpar
                  </button>
                </div>
              </div>
            )}

            {serviceOrderPdv && (
              <div className="pos-card" style={{ marginBottom: '0.65rem' }}>
                <div className="pos-card-header">
                  <h3 className="pos-card-title">Ordem de Serviço</h3>
                </div>
                <div className="pos-card-body" style={{ paddingTop: '0.55rem' }}>
                  <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                    <input
                      value={osLookup}
                      onChange={(e) => setOsLookup(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          void loadServiceOrderByNumber(osLookup);
                        }
                      }}
                      placeholder="Nº da OS"
                      style={{ width: '8rem' }}
                    />
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => void loadServiceOrderByNumber(osLookup)}
                    >
                      Carregar OS
                    </button>
                  </div>
                </div>
              </div>
            )}

            {restaurantPdv && (
              <div className="pos-card" style={{ marginBottom: '0.65rem' }}>
                <div className="pos-card-header">
                  <h3 className="pos-card-title">Comanda / mesa</h3>
                </div>
                <div className="pos-card-body" style={{ paddingTop: '0.55rem' }}>
                  <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                    <input
                      className="pos-scanner-input"
                      style={{ flex: '1 1 10rem', minWidth: 0 }}
                      value={tabLookup}
                      onChange={(e) => setTabLookup(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          void lookupServiceTab(tabLookup);
                        }
                      }}
                      placeholder="Nº da comanda ou código da mesa"
                      inputMode="numeric"
                      disabled={tabLookupBusy}
                    />
                    <button
                      type="button"
                      className="pos-btn pos-btn-finish"
                      style={{ minHeight: 44 }}
                      disabled={tabLookupBusy || !tabLookup.trim()}
                      onClick={() => void lookupServiceTab(tabLookup)}
                    >
                      {tabLookupBusy ? 'Buscando…' : 'Carregar'}
                    </button>
                  </div>
                  <p className="pos-scanner-hint" style={{ marginTop: '0.4rem' }}>
                    Ex.: comanda <strong>12</strong> ou mesa <strong>01</strong> — Enter carrega para F2.
                  </p>
                  {tabCandidates.length > 0 && (
                    <ul style={{ listStyle: 'none', margin: '0.5rem 0 0', padding: 0 }}>
                      {tabCandidates.map((c) => (
                        <li key={c.id} style={{ marginBottom: '0.35rem' }}>
                          <button
                            type="button"
                            className="pos-btn pos-btn-ghost"
                            style={{ width: '100%', justifyContent: 'space-between' }}
                            onClick={() => void loadServiceTabById(c.id)}
                          >
                            <span>
                              Comanda #{c.number} · {c.tableLabel} · {c.itemCount} itens
                            </span>
                            <strong>
                              {c.total.toLocaleString('pt-BR', {
                                style: 'currency',
                                currency: 'BRL',
                              })}
                            </strong>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            )}

            <div className="pos-card" style={{ flex: 1 }}>
              <div className="pos-card-header">
                <h3 className="pos-card-title">
                  Itens da venda{' '}
                  <span style={{ color: 'var(--pos-text-muted)' }}>({lines.length})</span>
                </h3>
                {lines.length > 0 && (
                  <button
                    type="button"
                    className="pos-btn pos-btn-ghost"
                    onClick={() => {
                      if (confirm('Limpar todos os itens?')) setLines([]);
                    }}
                    style={{ minHeight: 32, padding: '0.35rem 0.7rem', fontSize: '0.82rem' }}
                  >
                    Limpar
                  </button>
                )}
              </div>
              <div className="pos-card-body pos-cart-body-split" style={{ padding: 0 }}>
                <div className="pos-items-scroll-area">
                  <div className="pos-items">
                  {lines.length === 0 ? (
                    <div className="pos-items-empty">
                      <div className="pos-items-empty-icon" aria-hidden>
                        🛒
                      </div>
                      <strong style={{ color: 'var(--pos-text-sub)' }}>Carrinho vazio</strong>
                      <span>Bipe um produto ou pesquise para começar.</span>
                    </div>
                  ) : (
                    <table className="pos-items-table">
                      <thead>
                        <tr>
                          <th>Produto</th>
                          <th style={{ width: 140 }}>Quantidade</th>
                          <th style={{ width: 158 }}>Estoque</th>
                          <th style={{ width: 130, textAlign: 'right' }}>Total</th>
                          <th style={{ width: 40 }} />
                        </tr>
                      </thead>
                      <tbody>
                        {lines.map((l) => {
                          const reserved = draftReservedByVariant[l.variantId] ?? 0;
                          const stockShown = l.stockTotal + reserved;
                          const status =
                            l.fromComanda || l.isService || l.mfgDeposit
                              ? 'ok'
                              : classifyStock(stockShown, l.quantity, l.minStock);
                          const reservedCovers =
                            reserved > 0 && reserved + 1e-9 >= l.quantity && status !== 'out';
                          const rowClass = reservedCovers
                            ? ''
                            : status === 'out'
                              ? 'is-out'
                              : status === 'low'
                                ? 'is-low'
                                : '';
                          const step = qtyStepForUnit(l.taxUnit);
                          const unitLbl = qtyUnitLabel(l.taxUnit);
                          const fractional = isFractionalTaxUnit(l.taxUnit);
                          const qtyDisplay =
                            qtyDraft[l.variantId] !== undefined
                              ? qtyDraft[l.variantId]!
                              : formatCartQty(l.quantity, l.taxUnit);
                          return (
                            <tr key={l.variantId} className={rowClass}>
                              <td>
                                <div className="pos-item-name">{l.productName}</div>
                                <span className="pos-item-sku">
                                  SKU {l.sku}
                                  {l.barcode ? ` · EAN ${l.barcode}` : ''}
                                  {fractional ? ` · ${unitLbl}` : ''}
                                </span>
                              </td>
                              <td>
                                <div className="pos-qty-group">
                                  <button
                                    type="button"
                                    className="pos-qty-btn"
                                    onClick={() =>
                                      updateLineQty(
                                        l.variantId,
                                        roundCartQty(l.quantity - step, l.taxUnit),
                                      )
                                    }
                                    aria-label={`Diminuir quantidade (${unitLbl})`}
                                  >
                                    −
                                  </button>
                                  <input
                                    ref={(el) => {
                                      qtyInputRefs.current[l.variantId] = el;
                                    }}
                                    className={`pos-qty-input${fractional ? ' pos-qty-input--frac' : ''}`}
                                    inputMode="decimal"
                                    value={qtyDisplay}
                                    aria-label={`Quantidade em ${unitLbl}`}
                                    onChange={(e) => {
                                      const raw = e.target.value;
                                      // Permite digitação intermediária (vírgula/ponto)
                                      if (raw === '' || /^[\d.,]*$/.test(raw)) {
                                        setQtyDraft((d) => ({ ...d, [l.variantId]: raw }));
                                        const n = parseDecimal(raw);
                                        if (raw !== '' && raw !== ',' && raw !== '.' && n > 0) {
                                          setLines((prev) =>
                                            prev.map((row) =>
                                              row.variantId === l.variantId
                                                ? {
                                                    ...row,
                                                    quantity: roundCartQty(n, row.taxUnit),
                                                  }
                                                : row,
                                            ),
                                          );
                                        }
                                      }
                                    }}
                                    onBlur={() => commitQtyDraft(l.variantId)}
                                    onKeyDown={(e) => {
                                      if (e.key === 'Enter') {
                                        e.preventDefault();
                                        commitQtyDraft(l.variantId);
                                        scannerRef.current?.focus();
                                      }
                                    }}
                                  />
                                  <button
                                    type="button"
                                    className="pos-qty-btn"
                                    onClick={() =>
                                      updateLineQty(
                                        l.variantId,
                                        roundCartQty(l.quantity + step, l.taxUnit),
                                      )
                                    }
                                    aria-label={`Aumentar quantidade (${unitLbl})`}
                                  >
                                    +
                                  </button>
                                  {fractional && scale.weightKg != null ? (
                                    <button
                                      type="button"
                                      className="pos-qty-btn"
                                      title="Usar peso da balança"
                                      onClick={() => updateLineQty(l.variantId, scale.weightKg!)}
                                    >
                                      ⚖
                                    </button>
                                  ) : null}
                                </div>
                              </td>
                              <td>
                                <span className={`pos-stock-pill ${reservedCovers ? 'ok' : status}`}>
                                  {l.fromComanda
                                    ? 'Comanda'
                                    : l.isService
                                      ? 'Serviço'
                                      : reservedCovers
                                        ? `Reservado (${formatCartQty(l.quantity, l.taxUnit)} ${unitLbl})`
                                        : status === 'out'
                                          ? 'Sem estoque'
                                          : status === 'low'
                                            ? `Baixo (${formatCartQty(stockShown, l.taxUnit)} ${unitLbl})`
                                            : `OK (${formatCartQty(stockShown, l.taxUnit)} ${unitLbl})`}
                                </span>
                              </td>
                              <td>
                                <div className="pos-line-money">
                                  {l.discount > 0.005 ? (
                                    <>
                                      <span
                                        style={{
                                          textDecoration: 'line-through',
                                          opacity: 0.65,
                                          fontSize: '0.85em',
                                          display: 'block',
                                        }}
                                      >
                                        {formatBRL(l.unitPrice * l.quantity)}
                                      </span>
                                      {formatBRL(l.unitPrice * l.quantity - l.discount)}
                                    </>
                                  ) : (
                                    formatBRL(l.unitPrice * l.quantity)
                                  )}
                                </div>
                                <span className="pos-line-unit">
                                  {formatBRL(l.unitPrice)}/{unitLbl}
                                  {l.discount > 0.005
                                    ? ` · −${formatBRL(l.discount)}`
                                    : ''}
                                </span>
                                {canApplyDiscount ? (
                                  <button
                                    type="button"
                                    className="pos-btn pos-btn-ghost"
                                    style={{
                                      fontSize: '0.72rem',
                                      padding: '0.15rem 0.4rem',
                                      marginTop: 4,
                                    }}
                                    title="Desconto neste item (R$ ou %)"
                                    onClick={() =>
                                      setItemDiscountDraft({
                                        variantId: l.variantId,
                                        mode: 'BRL',
                                        value: l.discount > 0 ? String(l.discount) : '',
                                      })
                                    }
                                  >
                                    Desc. item
                                  </button>
                                ) : null}
                              </td>
                              <td>
                                <button
                                  type="button"
                                  className="pos-line-remove"
                                  onClick={() => removeLine(l.variantId)}
                                  aria-label="Remover item"
                                  title="Remover"
                                >
                                  ×
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  )}
                  </div>
                </div>
                <div className="pos-cart-footer">
                  <div className="pos-totals-row">
                    <span>Subtotal</span>
                    <strong>{formatBRL(subtotal)}</strong>
                  </div>
                  <div className="pos-totals-row">
                    <span>
                      Desconto <span className="pos-shortcut-key">F8</span>
                    </span>
                    <div className="pos-discount-row" style={{ width: 160 }}>
                      <NumericInput
                        min={0}
                        value={discount || ''}
                        placeholder="0,00"
                        onChange={(_raw, n) => applyDiscount(n ?? 0)}
                        disabled={!canApplyDiscount}
                        title={
                          canApplyDiscount
                            ? 'Desconto comercial no total (− vDesc)'
                            : 'Sem permissão para desconto — solicite ao administrador'
                        }
                      />
                    </div>
                  </div>
                  {serviceTab && restaurantFees ? (
                    <>
                      {restaurantFees.serviceFee > 0.005 ? (
                        <div className="pos-totals-row">
                          <span>Taxa de serviço</span>
                          <strong>{formatBRL(restaurantFees.serviceFee)}</strong>
                        </div>
                      ) : null}
                      {restaurantFees.couvert > 0.005 ? (
                        <div className="pos-totals-row">
                          <span>
                            Couvert
                            {serviceTab.guestCount > 1
                              ? ` (${serviceTab.guestCount} pessoas)`
                              : ''}
                          </span>
                          <strong>{formatBRL(restaurantFees.couvert)}</strong>
                        </div>
                      ) : null}
                      {restaurantFees.waiterTip > 0.005 ? (
                        <div className="pos-totals-row">
                          <span>Taxa do garçom</span>
                          <strong>{formatBRL(restaurantFees.waiterTip)}</strong>
                        </div>
                      ) : null}
                    </>
                  ) : serviceTab && isDeliveryChannel(serviceTab.fulfillment) ? (
                    surcharge > 0.005 ? (
                      <div className="pos-totals-row">
                        <span>Taxa de entrega</span>
                        <strong>{formatBRL(surcharge)}</strong>
                      </div>
                    ) : null
                  ) : (
                    <div className="pos-totals-row">
                      <span>
                        Acréscimo <span className="pos-shortcut-key">F9</span>
                      </span>
                      <div className="pos-discount-row" style={{ width: 160 }}>
                        <NumericInput
                          min={0}
                          value={surcharge || ''}
                          placeholder="0,00"
                          onChange={(_raw, n) => applySurcharge(n ?? 0)}
                          title="Outras despesas / acréscimo no total (+ vOutro)"
                        />
                      </div>
                    </div>
                  )}
                  {cardFeeSurcharge > 0.005 ? (
                    <div className="pos-totals-row">
                      <span>Taxa cartão (repasse)</span>
                      <strong>{formatBRL(cardFeeSurcharge)}</strong>
                    </div>
                  ) : null}
                  <div className="pos-totals-divider" />
                  <div className="pos-total-big">
                    <span className="pos-total-big-label">Total</span>
                    <span className="pos-total-big-value">{formatBRL(total)}</span>
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* ---------- COLUNA DIREITA ---------- */}
          <div
            className={
              serviceTab && !paymentMenuOpen
                ? 'pos-right pos-right--conference'
                : 'pos-right'
            }
          >
            {serviceTab && !paymentMenuOpen ? (
              <div className="pos-right-conference-veil" aria-live="polite">
                <p>
                  Conferência da comanda — revise os itens à esquerda.
                  <br />
                  Use <strong>Ir para pagamento</strong> no aviso amarelo ou{' '}
                  <span className="pos-shortcut-key">F2</span>.
                </p>
              </div>
            ) : null}
            <div
              className="pos-right-inner"
              aria-hidden={Boolean(serviceTab && !paymentMenuOpen)}
            >
              <button
                type="button"
                className="pos-customer-btn"
                onClick={() => openCustomerDialog()}
                title="Selecionar cliente (F4)"
                tabIndex={serviceTab && !paymentMenuOpen ? -1 : undefined}
              >
                <span className="pos-customer-avatar" aria-hidden>
                  {customer ? customer.name.slice(0, 1).toUpperCase() : '🧍'}
                </span>
                <span style={{ flex: 1 }}>
                  {customer ? customer.name : 'Balcão (sem cliente)'}
                  <span className="pos-customer-meta" style={{ display: 'block' }}>
                    {customer?.creditAvailable != null || customer?.requisitionAvailable != null ? (
                      <>
                        Crédito {formatBRL(customer?.creditAvailable ?? '0')} · Req.{' '}
                        {formatBRL(customer?.requisitionAvailable ?? '0')}
                        <br />
                      </>
                    ) : null}
                    Clique para alterar <span className="pos-shortcut-key">F4</span>
                  </span>
                </span>
              </button>

              <label className="pos-seller-field">
                <span className="pos-seller-label">Funcionário da venda</span>
                <select
                  className="pos-seller-select"
                  value={sellerUserId}
                  onChange={(e) => setSellerUserId(e.target.value)}
                  disabled={salesStaffQ.isLoading}
                  title="Nome que aparece na venda"
                >
                  {!sellerUserId ? <option value="">Selecione…</option> : null}
                  {(salesStaffQ.data ?? []).map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.name}
                      {u.profile === 'salesIdentity' ? ' (identificação)' : ''}
                    </option>
                  ))}
                </select>
              </label>

              {!electronicFiscalPlanned ? (
                <label className="pos-receipt-note">
                  <span>Observação do comprovante</span>
                  <textarea
                    value={receiptNote}
                    maxLength={500}
                    rows={2}
                    placeholder="Aparece no rodapé do comprovante"
                    onChange={(e) => setReceiptNote(e.target.value)}
                  />
                </label>
              ) : null}

              <p className="pos-pay-later-hint" role="note">
                As formas de pagamento aparecem após{' '}
                <span className="pos-shortcut-key">F2</span> Finalizar venda ou no botão abaixo.
              </p>

              <div className="pos-mobile-sheet-totals" aria-hidden="true">
                <div className="pos-totals-row">
                  <span>Subtotal</span>
                  <strong>{formatBRL(subtotal)}</strong>
                </div>
                {discount > 0.005 ? (
                  <div className="pos-totals-row">
                    <span>Desconto</span>
                    <strong>− {formatBRL(discount)}</strong>
                  </div>
                ) : null}
                <div className="pos-totals-row pos-mobile-sheet-total">
                  <span>Total</span>
                  <strong>{formatBRL(total)}</strong>
                </div>
              </div>

              <button
                type="button"
                className="pos-btn pos-btn-finish"
                onClick={() => {
                  if (lines.length === 0 || total <= 0) return;
                  void openPaymentMenu();
                }}
                disabled={
                  lines.length === 0 ||
                  total <= 0 ||
                  createSale.isPending ||
                  staleCashBlocksSales ||
                  Boolean(serviceTab && !paymentMenuOpen)
                }
                title={
                  staleCashBlocksSales
                    ? STALE_CASH_SALE_BLOCK_MESSAGE
                    : 'Finalizar venda (F2)'
                }
                tabIndex={serviceTab && !paymentMenuOpen ? -1 : undefined}
              >
                {createSale.isPending ? 'Salvando…' : 'Finalizar venda'}
                <span className="pos-shortcut-key">F2</span>
              </button>

              <button
                type="button"
                className="pos-btn pos-btn-danger"
                onClick={() => {
                  if (lines.length === 0) return;
                  if (confirm('Cancelar venda atual?')) resetSale();
                }}
                disabled={lines.length === 0 || Boolean(serviceTab && !paymentMenuOpen)}
                tabIndex={serviceTab && !paymentMenuOpen ? -1 : undefined}
              >
                Cancelar venda
                <span className="pos-shortcut-key">Esc</span>
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* ---------- DIALOG: cliente ---------- */}
      {customerOpen && (
        <FormModalBackdrop onClose={closeCustomerDialog}>
          <div
            className="modal pos-customer-modal"
            role="dialog"
            aria-label="Pesquisar cliente"
            onClick={(e) => e.stopPropagation()}
          >
            <h2>Cliente da venda</h2>
            <p className="pos-customer-modal-hint">
              Pesquise por nome, CPF/CNPJ ou telefone. Crediário e requisição exigem cliente
              identificado (F4 no início ou ao escolher a forma de pagamento). Saldos exibidos são
              consultados na hora.
            </p>

            {!customerPickRequiresIdentity ? (
              <button
                type="button"
                className="pos-customer-item pos-customer-item--balcao"
                onClick={() => selectCustomer(null)}
              >
                <strong>Balcão (sem cliente)</strong>
                <span className="pos-customer-item-meta">venda anônima</span>
              </button>
            ) : (
              <p className="pos-customer-modal-hint" style={{ marginBottom: '0.65rem' }}>
                Requisição e crediário exigem um cliente cadastrado — pesquise e selecione abaixo.
              </p>
            )}

            <div className="pos-customer-search-wrap">
              <span className="pos-customer-search-icon" aria-hidden>
                🔍
              </span>
              <input
                ref={customerSearchRef}
                type="text"
                inputMode="search"
                className="pos-customer-search-input"
                placeholder="Digite para pesquisar…"
                value={customerSearch}
                autoComplete="off"
                onChange={(e) => {
                  setCustomerSearch(e.target.value);
                  setCustomerSearchIdx(0);
                }}
                onKeyDown={handleCustomerSearchKeyDown}
              />
            </div>

            <div className="pos-customer-list" role="listbox">
              {customerSearch.trim().length < 1 ? (
                <div className="pos-items-empty">
                  Digite ao menos 1 caractere para buscar clientes.
                </div>
              ) : customerSearchQ.isLoading ? (
                <div className="pos-items-empty">Pesquisando…</div>
              ) : customerSearchQ.data && customerSearchQ.data.length > 0 ? (
                customerSearchQ.data.map((c, i) => (
                  <div
                    key={c.id}
                    role="option"
                    aria-selected={i === customerSearchIdx}
                    className={
                      'pos-customer-item' +
                      (i === customerSearchIdx ? ' is-active' : '') +
                      (customer?.id === c.id ? ' is-selected' : '')
                    }
                    onMouseEnter={() => setCustomerSearchIdx(i)}
                    onClick={() => selectCustomerFromSearch(c)}
                  >
                    <div>
                      <strong>{c.name}</strong>
                      {(c.document || c.phone) && (
                        <span className="pos-customer-item-meta">
                          {[c.document, c.phone].filter(Boolean).join(' · ')}
                        </span>
                      )}
                      {(c.creditAvailable != null || c.requisitionAvailable != null) && (
                        <span className="pos-customer-item-meta" style={{ display: 'block' }}>
                          Crédito {formatBRL(c.creditAvailable ?? '0')} · Req.{' '}
                          {formatBRL(c.requisitionAvailable ?? '0')}
                        </span>
                      )}
                    </div>
                    {customer?.id === c.id && (
                      <span className="pos-stock-pill ok">Atual</span>
                    )}
                  </div>
                ))
              ) : (
                <div className="pos-items-empty">
                  Nenhum cliente para “{customerSearch.trim()}”.
                </div>
              )}
            </div>

            <div className="modal-actions">
              <button
                type="button"
                className="pos-btn pos-btn-ghost"
                onClick={closeCustomerDialog}
              >
                Fechar
                <span className="pos-shortcut-key">Esc</span>
              </button>
            </div>
          </div>
        </FormModalBackdrop>
      )}

      {/* ---------- DIALOG: fechar caixa ---------- */}
      {closeOpen && (
        <FormModalBackdrop onClose={() => setCloseOpen(false)}>
          <div
            className="modal pos-close-modal"
            role="dialog"
            onClick={(e) => e.stopPropagation()}
          >
            <h2>Fechar caixa</h2>
            <div className="pos-close-modal-body">
              <p className="pos-close-modal-intro">
                Informe os valores apresentados pelo operador em cada forma de pagamento.
                Caixa aberto em <strong>{formatDate(session.openedAt)}</strong> com saldo
                inicial de <strong>{formatBRL(session.openingBalance)}</strong>.
              </p>
              {closeErr && <div className="alert alert-error">{closeErr}</div>}

              <div className="pos-close-grid">
                {CLOSE_ROWS.map((m) => {
                  const openingNum = parseDecimal(session.openingBalance);
                  const expectedBase = closeDetailQ.data?.summary.byMethod[m.key] ?? 0;
                  const breakdown = closeDetailQ.data?.summary.movementBreakdown;
                  const expectedDisplay =
                    m.key === 'CASH'
                      ? expectedFinalForReconKey(
                          'CASH',
                          closeDetailQ.data?.summary.byMethod ?? {},
                          openingNum,
                        )
                      : expectedBase;
                  const cashGuide =
                    m.key === 'CASH' && includeExpenseInPresentedTotal
                      ? buildCashClosingPresentGuide(expectedDisplay, openingNum, breakdown)
                      : null;
                  const counted = parseDecimal(closingByMethod[m.key]);
                  const diff = counted - expectedDisplay;
                  const inputId = `close-${m.key.toLowerCase()}`;
                  return (
                    <div key={m.key} className="pos-close-row">
                      <label htmlFor={inputId} className="pos-close-row-method">
                        <span className="pos-close-row-icon" aria-hidden>
                          {m.icon}
                        </span>
                        <span>
                          <strong>{m.label}</strong>
                          <em className="pos-close-row-hint">
                            {m.key === 'CASH' && cashGuide ? (
                              <>
                                <span className="pos-close-hint-line">
                                  Vendas em dinheiro:{' '}
                                  {closeDetailQ.isLoading ? '…' : formatBRL(cashGuide.grossCashSales)}
                                </span>
                                <span className="pos-close-hint-line">
                                  Fundo {formatBRL(cashGuide.opening)}
                                  {cashGuide.expenses > 0
                                    ? ` · Despesa ${formatBRL(cashGuide.expenses)}`
                                    : ''}
                                  {cashGuide.suprimentos > 0
                                    ? ` · Supr. ${formatBRL(cashGuide.suprimentos)}`
                                    : ''}
                                  {cashGuide.sangrias > 0
                                    ? ` · Sangria ${formatBRL(cashGuide.sangrias)}`
                                    : ''}
                                </span>
                                <span className="pos-close-hint-line pos-close-hint-emphasis">
                                  Apresentar em dinheiro:{' '}
                                  {closeDetailQ.isLoading ? '…' : formatBRL(cashGuide.cashToPresent)}
                                </span>
                              </>
                            ) : (
                              <>
                                Esperado
                                {m.key === 'CASH' ? (
                                  <> ({formatCashExpectedHint(openingNum, breakdown)})</>
                                ) : m.key === 'EXPENSE' ? (
                                  includeExpenseInPresentedTotal
                                    ? ' (valor retirado do caixa)'
                                    : ` (despesas · ${expensePresentedTotalHint(includeExpenseInPresentedTotal)})`
                                ) : m.key === 'CREDIT' || m.key === 'REQUISITION' ? (
                                  ' (a prazo · conferência · recebimento no financeiro)'
                                ) : (
                                  ''
                                )}
                                :{' '}
                                {closeDetailQ.isLoading ? '…' : formatBRL(expectedDisplay)}
                              </>
                            )}
                          </em>
                        </span>
                      </label>
                      <input
                        id={inputId}
                        inputMode="decimal"
                        placeholder="0,00"
                        value={closingByMethod[m.key]}
                        onChange={(e) =>
                          setClosingByMethod((prev) => ({ ...prev, [m.key]: e.target.value }))
                        }
                        onFocus={(e) => e.currentTarget.select()}
                      />
                      <div
                        className={
                          'pos-close-row-diff ' +
                          (counted === 0
                            ? 'is-neutral'
                            : Math.abs(diff) < 0.005
                              ? 'is-ok'
                              : diff > 0
                                ? 'is-over'
                                : 'is-short')
                        }
                      >
                        {counted === 0 ? (
                          <span>—</span>
                        ) : Math.abs(diff) < 0.005 ? (
                          <span>OK</span>
                        ) : (
                          <span>
                            {diff > 0 ? '+' : ''}
                            {formatBRL(diff)}
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="pos-close-totals">
                <span>{closeReconTotalLabels.title}</span>
                <strong>{formatBRL(closingTotal)}</strong>
              </div>
              <p className="pos-close-total-sub">{closeReconTotalLabels.subtitle}</p>

              {closeReconSummary && !closeDetailQ.isLoading ? (
                <div className="pos-close-recon-summary" aria-live="polite">
                  <div className="pos-close-recon-summary__row">
                    <span>Total faturado</span>
                    <strong>{formatBRL(closeDetailQ.data?.summary.totalCompleted ?? 0)}</strong>
                  </div>
                  {(closeDetailQ.data?.summary.totalDeferredSales ?? 0) > 0 ? (
                    <div className="pos-close-recon-summary__row pos-close-recon-summary__row--info">
                      <span>A prazo (crediário/requisição)</span>
                      <strong>{formatBRL(closeDetailQ.data?.summary.totalDeferredSales ?? 0)}</strong>
                    </div>
                  ) : null}
                  <div className="pos-close-recon-summary__row">
                    <span>Recebido no caixa (esperado)</span>
                    <strong>
                      {formatBRL(
                        closeDetailQ.data?.summary.totalReceivedAtSale ??
                          closeReconSummary.totalExpected,
                      )}
                    </strong>
                  </div>
                  <div className="pos-close-recon-summary__row">
                    <span>Apresentado (caixa)</span>
                    <strong>{formatBRL(closeReconSummary.totalPresented)}</strong>
                  </div>
                  <div
                    className={
                      'pos-close-recon-summary__row pos-close-recon-summary__row--diff ' +
                      (Math.abs(closeReconSummary.diff) < 0.005
                        ? 'is-ok'
                        : closeReconSummary.diff > 0
                          ? 'is-over'
                          : 'is-short')
                    }
                  >
                    <span>Diferença caixa</span>
                    <strong>
                      {Math.abs(closeReconSummary.diff) < 0.005
                        ? 'Conferido'
                        : (closeReconSummary.diff > 0 ? '+' : '') +
                          formatBRL(closeReconSummary.diff)}
                    </strong>
                  </div>
                </div>
              ) : null}

              <p className="pos-close-modal-footnote">
                {includeExpenseInPresentedTotal
                  ? 'Dinheiro apresentado + despesas devem bater com vendas em dinheiro. Crediário e requisição não entram no total do caixa — o recebimento ocorre na baixa do contas a receber.'
                  : 'Despesas analíticas não entram no total apresentado. Crediário e requisição são informativos; o dinheiro entra na baixa do financeiro.'}
              </p>

              <div className="field pos-close-notes">
                <label htmlFor="closing-notes">Observações (opcional)</label>
                <textarea
                  id="closing-notes"
                  value={closingNotes}
                  onChange={(e) => setClosingNotes(e.target.value)}
                  rows={2}
                  placeholder="Ex.: faltou troco às 15h, diferença de R$ 5 em cartão por estorno…"
                />
              </div>
            </div>

            <div className="modal-actions pos-close-modal-actions">
              <button
                type="button"
                className="pos-btn pos-btn-ghost"
                onClick={() => setCloseOpen(false)}
              >
                Cancelar
              </button>
              <button
                type="button"
                className="pos-btn pos-btn-finish"
                style={{ minHeight: 44, padding: '0.7rem 1.2rem' }}
                disabled={closeCash.isPending}
                onClick={() => closeCash.mutate()}
              >
                {closeCash.isPending ? 'Fechando…' : 'Confirmar fechamento'}
              </button>
            </div>
          </div>
        </FormModalBackdrop>
      )}

      {/* ---------- DRAWER: histórico ---------- */}
      {historyOpen && (
        <div
          className="pos-history-drawer"
          role="presentation"
          onClick={() => {
            setHistoryOpen(false);
            setSaleLineRemoveDraft(null);
          }}
        >
          <div
            className="pos-history-panel"
            role="dialog"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="pos-history-header">
              <h2 style={{ margin: 0, fontSize: '1.05rem' }}>Vendas recentes</h2>
              <button
                type="button"
                className="pos-btn pos-btn-ghost"
                onClick={() => {
                  setHistoryOpen(false);
                  setSaleLineRemoveDraft(null);
                }}
              >
                Fechar
              </button>
            </div>
            <div className="pos-history-list">
              {sales.isLoading && <div className="pos-items-empty">Carregando…</div>}
              {!sales.isLoading && !sales.data?.length && (
                <div className="pos-items-empty">Nenhuma venda ainda.</div>
              )}
              {sales.data?.map((s) => {
                const rows = s.items ?? [];
                return (
                  <div key={s.id} className="pos-history-stack">
                    <div className="pos-history-row">
                      <span className="pos-history-num">#{s.number}</span>
                      <div>
                        <div style={{ fontWeight: 600 }}>{s.customer?.name ?? 'Balcão'}</div>
                        <div className="pos-history-meta">{formatDate(s.createdAt)}</div>
                      </div>
                      <span
                        className={
                          'pos-stock-pill ' +
                          (s.status === 'COMPLETED'
                            ? 'ok'
                            : s.status === 'CANCELLED'
                              ? 'out'
                              : 'low')
                        }
                      >
                        {s.status === 'COMPLETED'
                          ? 'OK'
                          : s.status === 'CANCELLED'
                            ? 'Cancelada'
                            : 'Rascunho'}
                      </span>
                      <span className="pos-history-total">{formatBRL(s.total)}</span>
                      {rows.length > 0 && (
                        <ul className="pos-history-items-preview">
                          {rows.map((it) => (
                            <li key={it.id}>
                              <span>
                                {it.variant.product.name} · SKU {it.variant.sku}
                              </span>
                              <span>
                                qty {parseDecimal(it.quantity).toLocaleString('pt-BR')} ·{' '}
                                {formatBRL(it.totalLine)}
                              </span>
                            </li>
                          ))}
                        </ul>
                      )}
                      {Boolean(s.fiscalIntegrationError?.trim()) && (
                        <div className="pos-fiscal-banner pos-fiscal-banner--error" role="alert">
                          <strong>Integração fiscal:</strong>{' '}
                          <span className="pos-fiscal-banner-msg">{s.fiscalIntegrationError!.trim()}</span>
                          {canManagePastSales && (
                            <button
                              type="button"
                              className="pos-btn pos-btn-ghost pos-fiscal-banner-action"
                              disabled={clearFiscalIntegrationMut.isPending}
                              title="Use após corrigir a NF ou registrar a tratativa conforme política da loja."
                              onClick={() => {
                                if (
                                  confirm(
                                    `Limpar o erro fiscal da venda #${s.number}?\n\n` +
                                      `Só faça isso depois de resolver a pendência na SEFAZ ou por processo manual acordado. ` +
                                      `O operador poderá voltar a abrir caixa / PDV.`,
                                  )
                                ) {
                                  clearFiscalIntegrationMut.mutate(s.id);
                                }
                              }}
                            >
                              {clearFiscalIntegrationMut.isPending ? 'Liberando…' : 'Liberar PDV'}
                            </button>
                          )}
                        </div>
                      )}
                      {s.status === 'COMPLETED' && s.fiscalDocument && (
                        <div className="pos-fiscal-doc-line">
                          <span className="pos-fiscal-doc-label">DFe</span>{' '}
                          {s.fiscalDocument.accessKey
                            ? fiscalNoteNumberLabel(
                                s.fiscalDocument.kind,
                                s.fiscalDocument.accessKey,
                              )
                            : s.fiscalDocument.kind === 'NF_E'
                              ? 'NF-e'
                              : 'NFC-e'}{' '}
                          · controle {s.number} ·{' '}
                          <strong>{fiscalDocumentStatusPt(s.fiscalDocument.status)}</strong>
                          {s.fiscalDocument.accessKey?.trim() ? (
                            <span className="pos-fiscal-doc-key">
                              {' '}
                              · chave {s.fiscalDocument.accessKey.trim().slice(0, 12)}…
                            </span>
                          ) : null}
                          {s.fiscalDocument.lastError?.trim() ? (
                            <span className="pos-fiscal-doc-err">
                              {' '}
                              ({s.fiscalDocument.lastError.trim()})
                            </span>
                          ) : null}
                        </div>
                      )}
                      {s.status === 'COMPLETED' && electronicFiscalPlanned && !s.fiscalDocument && (
                        <p className="pos-fiscal-hint-muted">
                          Modo fiscal planejado: ainda não há registro na fila de emissão para esta venda.
                        </p>
                      )}
                      {(s.status === 'COMPLETED' || s.status === 'CANCELLED') && (
                        <div className="pos-history-actions">
                          <button
                            type="button"
                            className="pos-btn pos-btn-ghost pos-history-action-print"
                            onClick={() => {
                              queueSaleReceiptAutoPrint(s.id, { copy: true });
                              setHistoryOpen(false);
                              setSaleLineRemoveDraft(null);
                              window.setTimeout(() => scannerRef.current?.focus(), 0);
                            }}
                          >
                            {s.fiscalDocument?.kind === 'NFC_E' &&
                            s.fiscalDocument.status === 'AUTHORIZED'
                              ? 'Reimprimir NFC-e'
                              : 'Cupom (não fiscal)'}
                          </button>
                          <button
                            type="button"
                            className="pos-btn pos-btn-ghost pos-history-action-print"
                            title="Gera um arquivo PDF em A4. Não envia para a térmica."
                            onClick={() => {
                              queueSaleReceiptPdf(s.id, { copy: true, number: s.number });
                            }}
                          >
                            Salvar PDF
                          </button>
                          {s.status === 'COMPLETED' &&
                            electronicFiscalPlanned &&
                            canManagePastSales && (
                              <>
                                <button
                                  type="button"
                                  className="pos-btn pos-btn-ghost pos-history-action-warn"
                                  disabled={queueFiscalDocumentMut.isPending}
                                  title="Enfileira NFC-e (modelo 65) para transmissão à SEFAZ."
                                  onClick={() =>
                                    queueFiscalDocumentMut.mutate({ saleId: s.id, kind: 'NFC_E' })
                                  }
                                >
                                  {queueFiscalDocumentMut.isPending
                                    ? 'Enfileirando…'
                                    : s.fiscalDocument?.kind === 'NFC_E'
                                      ? 'Reenfileirar NFC-e'
                                      : 'Enfileirar NFC-e'}
                                </button>
                                <button
                                  type="button"
                                  className="pos-btn pos-btn-ghost pos-history-action-warn"
                                  disabled={queueFiscalDocumentMut.isPending}
                                  title="Enfileira NF-e (modelo 55). Exige cliente com CPF/CNPJ."
                                  onClick={() =>
                                    queueFiscalDocumentMut.mutate({ saleId: s.id, kind: 'NF_E' })
                                  }
                                >
                                  {queueFiscalDocumentMut.isPending
                                    ? 'Enfileirando…'
                                    : s.fiscalDocument?.kind === 'NF_E'
                                      ? 'Reenfileirar NF-e'
                                      : 'Enfileirar NF-e'}
                                </button>
                              </>
                            )}
                          {s.status === 'COMPLETED' && canCancelSale && (
                            <>
                              {rows.length >= 2 && canManagePastSales && (
                                <button
                                  type="button"
                                  className="pos-btn pos-btn-ghost pos-history-action-warn"
                                  disabled={removeSaleLineMut.isPending}
                                  title="Escolha qual linha sairá do cupom; totais serão recalculados."
                                  onClick={() => {
                                    setSaleLineRemoveDraft({
                                      sale: s,
                                      selectedItemId: rows[0]!.id,
                                    });
                                  }}
                                >
                                  Remover um item…
                                </button>
                              )}
                              <button
                                type="button"
                                className="pos-btn pos-btn-ghost"
                                onClick={() => setReturnSale({ id: s.id, number: s.number })}
                              >
                                Devolver / trocar
                              </button>
                              <button
                                type="button"
                                className="pos-btn pos-btn-ghost pos-history-action-danger"
                                disabled={cancelSale.isPending}
                                onClick={() => {
                                  if (
                                    confirm(
                                      `Cancelar integralmente a venda #${s.number}?\n\n` +
                                        `Todo o pedido será anulado, todo o estoque desta venda volta ao inventário ` +
                                        `e eventuais títulos de crediário vinculados a este cupom serão removidos.`,
                                    )
                                  ) {
                                    if (managerBypass) {
                                      cancelSale.mutate({ id: s.id, permissionPassword: '' });
                                    } else {
                                      setPermModalError(null);
                                      setPermModal({
                                        kind: 'cancel_sale',
                                        saleId: s.id,
                                        saleNumber: s.number,
                                      });
                                    }
                                  }
                                }}
                              >
                                Cancelar venda inteira
                              </button>
                              {s.fiscalDocument &&
                                s.fiscalDocument.status !== 'CANCELLED' &&
                                canCancelFiscalDoc && (
                                  <button
                                    type="button"
                                    className="pos-btn pos-btn-ghost pos-history-action-danger"
                                    disabled={cancelFiscalDocMut.isPending}
                                    onClick={() => {
                                      if (
                                        confirm(
                                          `Cancelar o documento fiscal da venda #${s.number}?\n\n` +
                                            `O registro local será marcado como cancelado.`,
                                        )
                                      ) {
                                        if (managerBypass) {
                                          cancelFiscalDocMut.mutate({
                                            docId: s.fiscalDocument!.id,
                                            permissionPassword: '',
                                          });
                                        } else {
                                          setPermModalError(null);
                                          setPermModal({
                                            kind: 'fiscal_cancel',
                                            docId: s.fiscalDocument!.id,
                                            saleNumber: s.number,
                                          });
                                        }
                                      }
                                    }}
                                  >
                                    Cancelar nota fiscal
                                  </button>
                                )}
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {saleLineRemoveDraft && (
        <FormModalBackdrop
          onClose={() => setSaleLineRemoveDraft(null)}
          style={{ zIndex: 70 }}
        >
          <div
            className="modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="pos-rem-line-title"
            onClick={(e) => e.stopPropagation()}
            style={{ width: 'min(480px, 94vw)' }}
          >
            <h2 id="pos-rem-line-title" style={{ marginTop: 0, fontSize: '1.05rem' }}>
              Remover item da venda #{saleLineRemoveDraft.sale.number}
            </h2>
            <p style={{ fontSize: '0.86rem', color: 'var(--color-text-muted, #64748b)' }}>
              Escolha a linha a retirar do cupom. O subtotal e o total são recalculados e os valores
              de pagamento podem ser ajustados automaticamente quando houver parte em{' '}
              <strong>dinheiro</strong>.
            </p>
            <p style={{ fontSize: '0.8rem', color: 'var(--pos-danger)', marginTop: 0 }}>
              Não disponível para vendas com <strong>crediário</strong> — cancele a venda inteira ou
              ajuste no financeiro.
            </p>
            <div className="field">
              <label htmlFor="pos-rem-line-select">Linha na venda</label>
              <select
                id="pos-rem-line-select"
                value={saleLineRemoveDraft.selectedItemId}
                onChange={(e) =>
                  setSaleLineRemoveDraft((prev) =>
                    prev ? { ...prev, selectedItemId: e.target.value } : prev,
                  )
                }
              >
                {(saleLineRemoveDraft.sale.items ?? []).map((it) => (
                  <option key={it.id} value={it.id}>
                    {it.variant.product.name} · SKU {it.variant.sku} · qty{' '}
                    {parseDecimal(it.quantity)} · {formatBRL(it.totalLine)}
                  </option>
                ))}
              </select>
            </div>
            <div className="modal-actions">
              <button
                type="button"
                className="pos-btn pos-btn-ghost"
                disabled={removeSaleLineMut.isPending}
                onClick={() => setSaleLineRemoveDraft(null)}
              >
                Voltar
              </button>
              <button
                type="button"
                className="pos-btn pos-btn-finish"
                disabled={removeSaleLineMut.isPending}
                onClick={() => {
                  if (
                    !confirm(
                      'Confirmar remoção deste item?\nSerá aplicado novo total e nova divisão das formas de pagamento.',
                    )
                  )
                    return;
                  removeSaleLineMut.mutate({
                    saleId: saleLineRemoveDraft.sale.id,
                    itemId: saleLineRemoveDraft.selectedItemId,
                  });
                }}
              >
                {removeSaleLineMut.isPending ? 'Aplicando…' : 'Confirmar remoção'}
              </button>
            </div>
          </div>
        </FormModalBackdrop>
      )}

      {paymentMenuOpen && (
        <PaymentOverlay
          total={total}
          merchandiseTotal={merchandiseTotal}
          cardFeeSurcharge={cardFeeSurcharge}
          subtotal={subtotal}
          discount={discount}
          surcharge={surcharge}
          feeBreakdown={restaurantFees}
          guestCount={serviceTab?.guestCount}
          itemsCount={lines.length}
          customerId={customer?.id ?? null}
          customerName={customer?.name ?? null}
          customerDocument={customer?.document ?? null}
          consumerCpf={consumerCpf}
          onConsumerCpfChange={setConsumerCpf}
          customerEmail={null}
          creditAvailable={customer?.creditAvailable ?? null}
          requisitionAvailable={customer?.requisitionAvailable ?? null}
          payments={payments}
          remaining={remaining}
          change={change}
          isFinishing={createSale.isPending}
          onAddPayment={handleAddPayment}
          onRemovePayment={(id) => setPayments((prev) => prev.filter((x) => x.id !== id))}
          onRequireCustomer={() => {
            openCustomerDialog({ requiresIdentity: true });
            setToast({
              kind: 'err',
              text: 'Selecione o cliente para crediário ou requisição.',
            });
          }}
          onCancel={() => setPaymentMenuOpen(false)}
          onConfirm={() => requestFinalizeSale()}
        />
      )}

      <PdvProceduresOverlay
        open={proceduresOpen}
        sessionId={session.id}
        sessionLabel={
          session.user?.name
            ? `${session.controlNumber ? `#${session.controlNumber} · ` : ''}${session.user.name}`
            : null
        }
        onClose={() => setProceduresOpen(false)}
        onSuccess={(msg) => setToast({ kind: 'ok', text: msg })}
      />

      {itemDiscountDraft &&
        (() => {
          const line = lines.find((l) => l.variantId === itemDiscountDraft.variantId);
          if (!line) return null;
          const gross = Math.round(line.unitPrice * line.quantity * 100) / 100;
          return (
            <FormModalBackdrop onClose={() => setItemDiscountDraft(null)}>
              <div
                className="modal"
                role="dialog"
                onClick={(e) => e.stopPropagation()}
                style={{ maxWidth: 400 }}
              >
                <h2 style={{ marginTop: 0, fontSize: '1.1rem' }}>Desconto no item</h2>
                <p style={{ marginTop: 0, color: 'var(--color-text-muted)', fontSize: '0.88rem' }}>
                  <strong>{line.productName}</strong>
                  <br />
                  Valor bruto da linha: {formatBRL(gross)}
                </p>
                <div className="form-row">
                  <div className="field" style={{ flex: '0 0 110px' }}>
                    <label>Tipo</label>
                    <select
                      value={itemDiscountDraft.mode}
                      onChange={(e) =>
                        setItemDiscountDraft((d) =>
                          d ? { ...d, mode: e.target.value as 'BRL' | 'PCT' } : d,
                        )
                      }
                    >
                      <option value="BRL">R$</option>
                      <option value="PCT">%</option>
                    </select>
                  </div>
                  <div className="field" style={{ flex: 1 }}>
                    <label>Valor</label>
                    <NumericInput
                      min={0}
                      autoFocus
                      value={itemDiscountDraft.value}
                      onChange={(raw) =>
                        setItemDiscountDraft((d) => (d ? { ...d, value: raw } : d))
                      }
                      onKeyDown={(e) => {
                        if (e.key !== 'Enter') return;
                        e.preventDefault();
                        const raw = parseDecimal(itemDiscountDraft.value);
                        let disc =
                          itemDiscountDraft.mode === 'PCT'
                            ? Math.round(((gross * raw) / 100) * 100) / 100
                            : raw;
                        disc = Math.max(0, Math.min(gross, disc));
                        setLines((prev) =>
                          prev.map((l) =>
                            l.variantId === line.variantId ? { ...l, discount: disc } : l,
                          ),
                        );
                        setItemDiscountDraft(null);
                      }}
                    />
                  </div>
                </div>
                <div className="modal-actions">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => {
                      setLines((prev) =>
                        prev.map((l) =>
                          l.variantId === line.variantId ? { ...l, discount: 0 } : l,
                        ),
                      );
                      setItemDiscountDraft(null);
                    }}
                  >
                    Zerar
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => setItemDiscountDraft(null)}
                  >
                    Cancelar
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => {
                      const raw = parseDecimal(itemDiscountDraft.value);
                      let disc =
                        itemDiscountDraft.mode === 'PCT'
                          ? Math.round(((gross * raw) / 100) * 100) / 100
                          : raw;
                      disc = Math.max(0, Math.min(gross, disc));
                      setLines((prev) =>
                        prev.map((l) =>
                          l.variantId === line.variantId ? { ...l, discount: disc } : l,
                        ),
                      );
                      setItemDiscountDraft(null);
                    }}
                  >
                    Aplicar
                  </button>
                </div>
              </div>
            </FormModalBackdrop>
          );
        })()}

      {returnSale && (
        <SaleReturnModal
          saleId={returnSale.id}
          saleNumber={returnSale.number}
          onClose={() => setReturnSale(null)}
        />
      )}

      <PermissionPasswordModal
        open={permModal != null}
        title={
          permModal?.kind === 'discount_finish'
            ? 'Autorizar desconto'
            : permModal?.kind === 'cancel_sale'
              ? 'Autorizar cancelamento de venda'
              : 'Autorizar cancelamento fiscal'
        }
        description={
          permModal?.kind === 'discount_finish'
            ? `${authPasswordHint(hasDiscountGrant)} Concluir venda com desconto${
                discount > 0 ? ` de ${formatBRL(discount)} no total` : ''
              }${
                lines.some((l) => l.discount > 0.005) ? ' (inclui desconto em item)' : ''
              }.`
            : permModal?.kind === 'cancel_sale'
              ? `${authPasswordHint(hasCancelGrant)} Cancelar a venda #${permModal.saleNumber}.`
              : permModal?.kind === 'fiscal_cancel'
                ? `${authPasswordHint(hasFiscalCancelGrant)} Cancelar a nota fiscal da venda #${permModal.saleNumber}.`
                : ''
        }
        busy={createSale.isPending || cancelSale.isPending || cancelFiscalDocMut.isPending}
        error={permModalError}
        onClose={() => {
          setPermModal(null);
          setPermModalError(null);
        }}
        onConfirm={(password) => {
          if (!permModal) return;
          if (permModal.kind === 'discount_finish') {
            createSale.mutate(password, {
              onError: (e: Error) => setPermModalError(e.message),
            });
            return;
          }
          if (permModal.kind === 'cancel_sale') {
            cancelSale.mutate({ id: permModal.saleId, permissionPassword: password });
            return;
          }
          cancelFiscalDocMut.mutate({ docId: permModal.docId, permissionPassword: password });
        }}
      />

      {exitDraftOpen ? (
        <FormModalBackdrop onClose={() => setExitDraftOpen(false)}>
          <div className="modal" role="dialog" aria-labelledby="pos-exit-draft-title">
            <h2 id="pos-exit-draft-title">Salvar venda em rascunho?</h2>
            <p style={{ margin: '0.5rem 0 1rem', lineHeight: 1.45 }}>
              Você tem itens no carrinho. Ao sair do PDV, esta venda ficará em{' '}
              <strong>Rascunhos</strong> por <strong>24 horas</strong>, com o estoque reservado. Depois desse
              prazo, os produtos voltam automaticamente ao estoque disponível.
            </p>
            <div className="modal-actions">
              <button
                type="button"
                className="pos-btn pos-btn-ghost"
                onClick={() => setExitDraftOpen(false)}
              >
                Continuar no PDV
              </button>
              <button
                type="button"
                className="pos-btn pos-btn-finish"
                disabled={savePdvDraftMut.isPending}
                onClick={() => void savePdvDraftAndLeave()}
              >
                {savePdvDraftMut.isPending ? 'Salvando…' : 'Salvar rascunho e sair'}
              </button>
            </div>
          </div>
        </FormModalBackdrop>
      ) : null}

      {draftsOpen && pdvDraftsEnabled ? (
        <FormModalBackdrop onClose={closeDraftsModal}>
          <div className="modal pos-drafts-modal" role="dialog" aria-labelledby="pos-drafts-title">
            <h2 id="pos-drafts-title">Rascunhos de venda</h2>
            <p style={{ margin: '0.35rem 0 0.75rem', lineHeight: 1.45 }}>
              Vendas não finalizadas (válidas por 24h). O estoque permanece reservado até expirar ou você
              concluir a venda.
            </p>
            {pdvDraftsQ.isLoading ? (
              <p>Carregando…</p>
            ) : (pdvDraftsQ.data?.length ?? 0) === 0 ? (
              <p>Nenhum rascunho em aberto.</p>
            ) : (
              <ul className="pos-drafts-list">
                {(pdvDraftsQ.data ?? []).map((d) => (
                  <li key={d.id} className="pos-drafts-item">
                    <div className="pos-drafts-item-main">
                      <strong>#{d.number}</strong>
                      <span>{formatBRL(Number(d.total))}</span>
                      <span className="pos-drafts-item-meta">
                        {d.customer?.name ?? 'Balcão'} · expira {formatDate(d.expiresAt)}
                      </span>
                    </div>
                    <div className="pos-drafts-item-actions">
                      <button
                        type="button"
                        className="pos-btn pos-btn-finish"
                        onClick={() => {
                          if (lines.length > 0 && !window.confirm('Substituir o carrinho atual por este rascunho?')) {
                            return;
                          }
                          applyPdvDraft(d);
                        }}
                      >
                        Retomar
                      </button>
                      <button
                        type="button"
                        className="pos-btn pos-btn-ghost"
                        onClick={() => openPdvDraftMirror(d.id)}
                      >
                        Espelho
                      </button>
                      {!electronicFiscalPlanned ? (
                        <button
                          type="button"
                          className={
                            'pos-btn pos-btn-ghost' + (draftNoteId === d.id ? ' is-active' : '')
                          }
                          onClick={() => openDraftNote(d)}
                        >
                          Observação
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="pos-btn pos-btn-ghost"
                        title="Gera um arquivo PDF em A4. Não envia para a térmica."
                        onClick={() => openPdvDraftPdf(d.id, d.number)}
                      >
                        Salvar PDF
                      </button>
                      <button
                        type="button"
                        className="pos-btn pos-btn-ghost"
                        disabled={cancelPdvDraftMut.isPending}
                        onClick={() => {
                          if (!window.confirm(`Excluir rascunho #${d.number} e devolver estoque?`)) return;
                          if (activePdvDraftId === d.id) setActivePdvDraftId(null);
                          const clearingActive = activePdvDraftId === d.id;
                          cancelPdvDraftMut.mutate(d.id, {
                            onSuccess: () => {
                              if (clearingActive) resetSale();
                            },
                          });
                        }}
                      >
                        Excluir
                      </button>
                    </div>
                    {!electronicFiscalPlanned && draftNoteId === d.id ? (
                      <textarea
                        className="pos-drafts-note"
                        rows={2}
                        maxLength={500}
                        value={draftNoteText}
                        placeholder="Aparece no rodapé do comprovante"
                        aria-label={`Observação do rascunho ${d.number}`}
                        autoFocus
                        onChange={(e) => setDraftNoteText(e.target.value)}
                        onBlur={() => saveDraftNote(d, draftNoteText)}
                      />
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
            <div className="modal-actions">
              <button type="button" className="pos-btn pos-btn-ghost" onClick={closeDraftsModal}>
                Fechar
              </button>
            </div>
          </div>
        </FormModalBackdrop>
      ) : null}

      <PosPrintPrefsModal
        open={printPrefsOpen}
        onClose={() => setPrintPrefsOpen(false)}
        companyAutoPrint={companyQ.data?.saleReceiptAutoPrint ?? false}
      />

      {toast && (
        <div className={`pos-toast ${toast.kind === 'err' ? 'is-error' : ''}`}>
          {toast.text}
        </div>
      )}
    </div>
  );
}

/* ----------------------------------------------------------------------------
 * Preferências de impressão do cupom na estação (localStorage)
 * ------------------------------------------------------------------------- */

function PosPrintPrefsModal({
  open,
  onClose,
  companyAutoPrint,
}: {
  open: boolean;
  onClose: () => void;
  companyAutoPrint: boolean;
}) {
  const [mode, setMode] = useState<PosAutoPrintMode>('inherit');
  const desktop = isGestorVendDesktop();
  useEffect(() => {
    if (open) setMode(getPosAutoPrintMode());
  }, [open]);

  if (!open) return null;

  return (
    <FormModalBackdrop onClose={onClose}>
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        onClick={(e) => e.stopPropagation()}
        style={{ maxWidth: 480 }}
      >
        <h2 style={{ marginTop: 0 }}>Impressão do cupom nesta máquina</h2>
        <p style={{ margin: '0 0 0.75rem', fontSize: '0.86rem', color: 'var(--pos-text-sub)' }}>
          {desktop ? (
            <>
              No <strong>GestorVend Desktop</strong>, configure a impressora térmica 80 mm em{' '}
              <strong>Configurações → Impressão</strong> (painel azul). Cupons e NFC-e saem em
              silêncio nessa impressora.
            </>
          ) : (
            <>
              Com o sistema na nuvem no navegador, o cupom sai pelo diálogo Imprimir deste
              computador. Para escolher a impressora sem diálogo, use o app Desktop.
            </>
          )}
        </p>
        <p style={{ margin: '0 0 0.9rem', fontSize: '0.8rem', color: 'var(--pos-text-muted)' }}>
          Padrão definido em <strong>Empresa</strong>:{' '}
          {companyAutoPrint
            ? 'impressão automática após cada venda.'
            : 'só imprimir quando o operador pedir.'}
        </p>
        <fieldset
          style={{
            border: '1px solid var(--pos-border)',
            borderRadius: 8,
            padding: '0.65rem 0.85rem',
            margin: 0,
          }}
        >
          <legend style={{ fontSize: '0.78rem', fontWeight: 700, padding: '0 0.25rem' }}>
            Neste caixa (permanece neste navegador)
          </legend>
          {(['inherit', 'on', 'off'] as const).map((m) => (
            <label
              key={m}
              style={{
                display: 'flex',
                gap: '0.45rem',
                alignItems: 'flex-start',
                margin: '0.4rem 0',
                fontSize: '0.88rem',
                cursor: 'pointer',
              }}
            >
              <input
                type="radio"
                name="gv-pos-autoprint"
                checked={mode === m}
                onChange={() => setMode(m)}
                style={{ marginTop: '0.12rem' }}
              />
              <span>{posAutoPrintModeLabel(m)}</span>
            </label>
          ))}
        </fieldset>
        <div className="modal-actions" style={{ marginTop: '1rem' }}>
          <button type="button" className="pos-btn pos-btn-ghost" onClick={() => onClose()}>
            Cancelar
          </button>
          <button
            type="button"
            className="pos-btn pos-btn-finish"
            style={{ minHeight: 44 }}
            onClick={() => {
              setPosAutoPrintMode(mode);
              onClose();
            }}
          >
            Salvar
          </button>
        </div>
      </div>
    </FormModalBackdrop>
  );
}

/* ----------------------------------------------------------------------------
 * Topbar do PDV (versão full-screen) — info de caixa, atalhos, ações
 * ------------------------------------------------------------------------- */

function PosTopbar({
  session,
  operator,
  salesToday,
  receiptAutoSummary,
  pdvTerminalNumber,
  pdvTerminalName,
  pdvCapabilities,
  pdvDraftsEnabled,
  pdvDraftCount,
  onOpenDrafts,
  onOpenPrintPrefs,
  onOpenHistory,
  onOpenProcedures,
  onExit,
  onCloseCash,
}: {
  session: CashSession;
  operator: Operator | null;
  salesToday: number;
  receiptAutoSummary: string;
  pdvTerminalNumber: number | null;
  pdvTerminalName: string | null;
  pdvCapabilities: PdvTerminalCapabilities;
  pdvDraftsEnabled?: boolean;
  pdvDraftCount?: number;
  onOpenDrafts?: () => void;
  onOpenPrintPrefs: () => void;
  onOpenHistory: () => void;
  onOpenProcedures: () => void;
  onExit: () => void;
  onCloseCash: () => void;
}) {
  const company = useCompanyBranding();
  const storeName = companyDisplayName(company.data);
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(t);
  }, []);
  return (
    <div className="pos-topbar">
      <div className="pos-topbar-brand">
        <CompanyLogo
          className="pos-topbar-brand-mark"
          company={company.data ?? null}
          alt={storeName}
        />
        <span className="pos-topbar-brand-name" title={storeName}>
          {storeName}
        </span>
      </div>
      <div className="pos-topbar-info">
        <span>
          <strong>PDV</strong>
          {pdvTerminalNumber != null ? ` ${pdvTerminalNumber}` : ''}
          {pdvCapabilities.isSatellite ? ' · secundário' : pdvTerminalNumber != null ? ' · mestre' : ''}
          {pdvTerminalName ? ` (${pdvTerminalName})` : ''}
        </span>
        {operator && (
          <span className="pos-topbar-operator" title={operator.email}>
            <span className="pos-topbar-operator-avatar" aria-hidden>
              {operator.name.trim().slice(0, 1).toUpperCase()}
            </span>
            <span className="pos-topbar-operator-text">
              <strong>{operator.name}</strong>
              <em>{profileLabel(operator.profile)}</em>
            </span>
          </span>
        )}
        <span className="pos-topbar-cash">
          ● Caixa
          {session.controlNumber != null ? ` #${session.controlNumber}` : ''}
          {session.user?.name && operator && session.userId && session.userId !== operator.id
            ? ` de ${session.user.name}`
            : ''}
          {' '}
          aberto · fundo {formatBRL(session.openingBalance)}
          {session.user?.name && operator && session.userId && session.userId !== operator.id
            ? ' · gerente (opções liberadas)'
            : ''}
        </span>
        <span>
          {now.toLocaleDateString('pt-BR')}{' '}
          <strong>
            {now.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}
          </strong>
        </span>
        <span>
          Vendas hoje: <strong>{salesToday}</strong>
        </span>
        <span
          className="pos-topbar-print-hint"
          title="Clique em Impressão para mudar o comportamento neste computador"
        >
          {receiptAutoSummary}
        </span>
      </div>
      <div className="pos-topbar-shortcuts" title="Atalhos do teclado">
        <span>
          <span className="pos-shortcut-key">F2</span> finalizar
        </span>
        {pdvCapabilities.canPdvProcedures ? (
          <span>
            <span className="pos-shortcut-key">F3</span> procedimentos
          </span>
        ) : null}
        <span>
          <span className="pos-shortcut-key">F4</span> cliente
        </span>
        <span>
          <span className="pos-shortcut-key">F8</span> desconto
        </span>
        <span>
          <span className="pos-shortcut-key">F9</span> acréscimo
        </span>
        <span>
          <span className="pos-shortcut-key">Esc</span> cancelar
        </span>
      </div>
      <div className="pos-topbar-actions">
        {pdvDraftsEnabled && onOpenDrafts ? (
          <button
            type="button"
            className="pos-btn pos-btn-ghost"
            onClick={onOpenDrafts}
            title="Retomar vendas não finalizadas (24h, estoque reservado)"
          >
            Rascunhos{pdvDraftCount ? ` (${pdvDraftCount})` : ''}
          </button>
        ) : null}
        <button
          type="button"
          className="pos-btn pos-btn-ghost"
          onClick={onOpenPrintPrefs}
          title="Preferências de cupom nesta máquina"
        >
          Impressão
        </button>
        {pdvCapabilities.canPdvProcedures ? (
          <button
            type="button"
            className="pos-btn pos-btn-ghost"
            onClick={onOpenProcedures}
            title="Sangria, despesas e suprimentos (F3)"
          >
            Procedimentos
          </button>
        ) : null}
        {pdvCapabilities.canViewRecentSales ? (
          <button type="button" className="pos-btn pos-btn-ghost" onClick={onOpenHistory}>
            Vendas recentes
          </button>
        ) : null}
        {pdvCapabilities.canCloseCash ? (
          <button type="button" className="pos-btn pos-btn-ghost" onClick={onCloseCash}>
            Fechar caixa
          </button>
        ) : null}
        <button type="button" className="pos-topbar-exit" onClick={onExit}>
          ← Sair para o sistema
        </button>
      </div>
    </div>
  );
}

/* ----------------------------------------------------------------------------
 * PaymentOverlay — submenu de pagamento em tela cheia (acionado por F2)
 * ------------------------------------------------------------------------- */

function PaymentOverlay({
  total,
  merchandiseTotal,
  cardFeeSurcharge,
  subtotal,
  discount,
  surcharge,
  feeBreakdown,
  guestCount,
  itemsCount,
  customerId,
  customerName,
  customerDocument,
  consumerCpf,
  onConsumerCpfChange,
  customerEmail,
  creditAvailable,
  requisitionAvailable,
  payments,
  remaining,
  change,
  isFinishing,
  onAddPayment,
  onRemovePayment,
  onRequireCustomer,
  onCancel,
  onConfirm,
}: {
  total: number;
  merchandiseTotal: number;
  cardFeeSurcharge: number;
  subtotal: number;
  discount: number;
  surcharge: number;
  feeBreakdown?: { serviceFee: number; couvert: number; waiterTip: number; feesTotal: number } | null;
  guestCount?: number;
  itemsCount: number;
  customerId: string | null;
  customerName: string | null;
  customerDocument?: string | null;
  consumerCpf: string;
  onConsumerCpfChange: (value: string) => void;
  customerEmail?: string | null;
  creditAvailable: string | null;
  requisitionAvailable: string | null;
  payments: CartPayment[];
  remaining: number;
  change: number;
  isFinishing: boolean;
  onAddPayment: (p: CartPayment) => void;
  onRemovePayment: (id: string) => void;
  onRequireCustomer: () => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const formsQ = useQuery({
    queryKey: ['payment-forms', 'active'],
    queryFn: () => api<PaymentForm[]>('/payment-forms?active=1'),
  });
  const pdvPayQ = useQuery({
    queryKey: ['payments', 'settings', 'pdv'],
    queryFn: () =>
      api<{
        hasOnlinePix: boolean;
        hasOnlineCard: boolean;
        getnetEnabled: boolean;
        mercadoPagoEnabled: boolean;
        mercadoPagoPublicKey: string | null;
        activeProvider: string | null;
        visibleProviders: string[];
      }>('/payments/settings/pdv'),
  });

  const showGetnet = pdvPayQ.data?.visibleProviders?.includes('GETNET') ?? pdvPayQ.data?.getnetEnabled;
  const showMercadoPago =
    pdvPayQ.data?.visibleProviders?.includes('MERCADO_PAGO') ?? pdvPayQ.data?.mercadoPagoEnabled;

  const [pixModal, setPixModal] = useState<{ amount: number; provider?: PaymentPspProvider } | null>(
    null,
  );
  const [mpCardModal, setMpCardModal] = useState<{ amount: number } | null>(null);

  const tiles = useMemo(() => {
    const forms = formsQ.data ?? [];
    if (forms.length > 0) {
      return forms.map((f) => ({
        id: f.id,
        kind: f.kind as PaymentKind,
        label: f.name,
        icon: kindIcon(f.kind),
        form: f,
      }));
    }
    return PAY_METHODS.map((m) => ({
      id: m.key,
      kind: m.key,
      label: m.label,
      icon: m.icon,
      form: null as PaymentForm | null,
    }));
  }, [formsQ.data]);

  const tileShortcuts = useMemo(() => buildPaymentTileShortcuts(tiles), [tiles]);
  const shortcutByTileId = useMemo(() => {
    const m = new Map<string, string>();
    for (const s of tileShortcuts) m.set(s.id, s.key);
    return m;
  }, [tileShortcuts]);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = tiles.find((t) => t.id === (selectedId ?? tiles[0]?.id)) ?? tiles[0];
  const method = selected?.kind ?? 'CASH';
  const [amountStr, setAmountStr] = useState('');
  const [installments, setInstallments] = useState('1');
  const amountInputRef = useRef<HTMLInputElement>(null);
  const remainingRef = useRef(remaining);
  remainingRef.current = remaining;

  useEffect(() => {
    if (!selectedId && tiles[0]) setSelectedId(tiles[0].id);
  }, [tiles, selectedId]);

  function focusAmountField() {
    window.setTimeout(() => {
      amountInputRef.current?.focus();
      amountInputRef.current?.select();
    }, 0);
  }

  function pickPaymentTile(tile: (typeof tiles)[number]) {
    if (tile.kind === 'REQUISITION' && !customerId) {
      onRequireCustomer();
    }
    setSelectedId(tile.id);
    focusAmountField();
  }

  const paidSum = useMemo(
    () => payments.reduce((s, p) => s + p.amount, 0),
    [payments],
  );
  const fullyPaid = Math.abs(remaining) <= 0.005;
  const canFinish = total > 0 && fullyPaid;
  const summaryLabel = fullyPaid ? (change > 0 ? 'Troco' : 'Pago') : 'Faltam';
  const summaryAmount = fullyPaid ? (change > 0 ? change : paidSum) : remaining;

  useEffect(() => {
    amountInputRef.current?.focus();
    amountInputRef.current?.select();
  }, [selectedId]);

  const showInstallments =
    method === 'REQUISITION' ||
    (method === 'CARD' &&
      selected?.form?.cardOperation === 'CREDIT' &&
      (selected.form.maxInstallments ?? 1) > 1);

  function addPayment(opts?: { fullAmount?: boolean }) {
    if (isCustomerCreditKind(method) && !customerId) {
      onRequireCustomer();
      return;
    }
    const rem = remainingRef.current;
    if (rem <= 0.005) return;
    const parsed = parseDecimal(amountStr);
    if (!opts?.fullAmount && parsed <= 0) {
      setAmountStr(rem.toFixed(2).replace('.', ','));
      focusAmountField();
      return;
    }
    const value = Math.round((opts?.fullAmount ? rem : parsed) * 100) / 100;
    if (value <= 0.005 || !selected) return;
    const maxInst = selected.form?.maxInstallments ?? 48;
    onAddPayment({
      id: uid(),
      method,
      amount: value,
      installments: showInstallments
        ? Math.min(Math.max(1, parseInt(installments, 10) || 1), maxInst)
        : 1,
      paymentFormId: selected.form?.id ?? null,
      paymentFormName: selected.form?.name ?? selected.label,
    });
    remainingRef.current = Math.max(0, rem - value);
    setAmountStr('');
    setTimeout(() => amountInputRef.current?.focus(), 0);
  }

  useEffect(() => {
    function onKey(ev: globalThis.KeyboardEvent) {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        onCancel();
        return;
      }
      if (ev.key === 'F2') {
        ev.preventDefault();
        if (canFinish && !isFinishing) onConfirm();
        return;
      }
      const target = ev.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      const isAmountInput = target?.id === 'pay-overlay-amount';
      const isOtherInput =
        (tag === 'input' || tag === 'select' || tag === 'textarea') && !isAmountInput;
      if (isOtherInput) return;
      // No campo valor: dígitos e vírgula/ponto digitam o recebimento; só letras trocam a forma.
      if (isAmountInput) {
        const k = ev.key.length === 1 ? ev.key.toUpperCase() : '';
        if (!/[A-Z]/.test(k)) return;
      }

      const hit = findTileByShortcutKey(tileShortcuts, ev.key);
      if (hit) {
        const tile = tiles.find((t) => t.id === hit.id);
        if (tile) {
          ev.preventDefault();
          pickPaymentTile(tile);
        }
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [canFinish, isFinishing, onCancel, onConfirm, tileShortcuts, tiles]);

  const feePreview =
    selected?.form?.kind === 'CARD' && remaining > 0
      ? calcAdminFee(
          parseDecimal(amountStr) > 0 ? parseDecimal(amountStr) : remaining,
          selected.form.adminFeePercent,
          selected.form.adminFeeFixed,
        )
      : 0;

  function applyOnlinePayment(intent: PaymentIntent, payMethod: PaymentKind) {
    onAddPayment({
      id: uid(),
      method: payMethod,
      amount: Math.round(Number(intent.amount) * 100) / 100,
      installments: 1,
      paymentFormId: selected?.form?.id ?? null,
      paymentFormName: selected?.form?.name ?? selected?.label ?? payMethod,
      paymentIntentId: intent.id,
      authCode: intent.authCode ?? intent.externalId ?? null,
    });
    setPixModal(null);
    setMpCardModal(null);
  }

  return (
    <>
    <div className="pos-payment-overlay" role="dialog" aria-modal="true">
      <div className="pos-payment-shell">
        <div className="pos-payment-header">
          <div>
            <span className="pos-payment-eyebrow">Finalizar venda</span>
            <h2>
              {itemsCount} {itemsCount === 1 ? 'item' : 'itens'}
              {customerName ? ` · ${customerName}` : ''}
            </h2>
            {customerId && (creditAvailable != null || requisitionAvailable != null) ? (
              <p className="pos-payment-total-detail" style={{ margin: '0.25rem 0 0' }}>
                Saldo crédito {formatBRL(creditAvailable ?? '0')} · Requisição disponível{' '}
                {formatBRL(requisitionAvailable ?? '0')}
              </p>
            ) : null}
            {isCustomerCreditKind(method) && !customerId ? (
              <p className="pos-payment-total-detail" style={{ margin: '0.35rem 0 0', color: '#b45309' }}>
                Crediário e requisição exigem cliente — use F4 ou volte e selecione no topo.
              </p>
            ) : null}
            {!customerId ? (
              <div className="field" style={{ margin: '0.65rem 0 0', maxWidth: 280 }}>
                <label htmlFor="pay-overlay-consumer-cpf">CPF do consumidor</label>
                <input
                  id="pay-overlay-consumer-cpf"
                  inputMode="numeric"
                  autoComplete="off"
                  placeholder="Opcional"
                  value={consumerCpf}
                  onChange={(e) => onConsumerCpfChange(formatCpf(e.target.value))}
                />
                <p className="pos-payment-total-detail" style={{ margin: '0.25rem 0 0' }}>
                  Balcão (sem cliente). O CPF entra na NFC-e. Em branco, o consumidor não é identificado.
                </p>
              </div>
            ) : customerDocument?.replace(/\D/g, '') ? (
              <p className="pos-payment-total-detail" style={{ margin: '0.35rem 0 0' }}>
                NFC-e com o documento do cadastro: {formatCpfCnpj(customerDocument)}
              </p>
            ) : null}
          </div>
          <button type="button" className="pos-btn pos-btn-ghost" onClick={onCancel}>
            ✕ Voltar <span className="pos-shortcut-key">Esc</span>
          </button>
        </div>

        <div className="pos-payment-total">
          <span className="pos-payment-total-label">Total a pagar</span>
          <span className="pos-payment-total-value">{formatBRL(total)}</span>
          {feeBreakdown && feeBreakdown.feesTotal > 0.005 ? (
            <span className="pos-payment-total-detail">
              Subtotal {formatBRL(subtotal)}
              {discount > 0 ? ` · desconto ${formatBRL(discount)}` : ''}
              {feeBreakdown.serviceFee > 0.005
                ? ` · serviço ${formatBRL(feeBreakdown.serviceFee)}`
                : ''}
              {feeBreakdown.couvert > 0.005
                ? ` · couvert ${formatBRL(feeBreakdown.couvert)}${
                    guestCount && guestCount > 1 ? ` (${guestCount}p)` : ''
                  }`
                : ''}
              {feeBreakdown.waiterTip > 0.005
                ? ` · garçom ${formatBRL(feeBreakdown.waiterTip)}`
                : ''}
              {cardFeeSurcharge > 0.005
                ? ` · taxa cartão ${formatBRL(cardFeeSurcharge)}`
                : ''}
            </span>
          ) : discount > 0 || surcharge > 0 || cardFeeSurcharge > 0.005 ? (
            <span className="pos-payment-total-detail">
              Mercadoria {formatBRL(merchandiseTotal)}
              {discount > 0 ? ` · desconto ${formatBRL(discount)}` : ''}
              {surcharge > 0 ? ` · acréscimo ${formatBRL(surcharge)}` : ''}
              {cardFeeSurcharge > 0.005
                ? ` · taxa cartão (repasse) ${formatBRL(cardFeeSurcharge)}`
                : ''}
            </span>
          ) : null}
        </div>

        <p className="pos-payment-total-detail" style={{ margin: '0 0 0.65rem', padding: '0 0.25rem' }}>
          <span className="pos-shortcut-key">A–Z</span> forma · <span className="pos-shortcut-key">Enter</span>{' '}
          preenche / adiciona ·{' '}
          <span className="pos-shortcut-key">F2</span> confirma · <span className="pos-shortcut-key">Esc</span>{' '}
          volta
        </p>

        <div className="pos-payment-body">
          <div className="pos-payment-methods-grid">
            {tiles.map((m) => (
              <button
                key={m.id}
                type="button"
                className={`pos-payment-tile ${selected?.id === m.id ? 'is-active' : ''}`}
                onClick={() => pickPaymentTile(m)}
              >
                {shortcutByTileId.get(m.id) ? (
                  <span className="pos-payment-tile-shortcut">{shortcutByTileId.get(m.id)}</span>
                ) : null}
                <span className="pos-payment-tile-icon" aria-hidden>
                  {m.icon}
                </span>
                <span className="pos-payment-tile-label">{m.label}</span>
                {m.form?.kind === 'CARD' ? (
                  <span style={{ fontSize: '0.65rem', opacity: 0.85 }}>
                    {cardBrandLabel(m.form.cardBrand)} · {cardOperationLabel(m.form.cardOperation)}
                  </span>
                ) : null}
              </button>
            ))}
          </div>

          <div className="pos-payment-controls">
            <div className="pos-payment-field pos-payment-field--amount">
              <label htmlFor="pay-overlay-amount">
                Valor em {selected?.label ?? 'pagamento'}
              </label>
              <input
                ref={amountInputRef}
                id="pay-overlay-amount"
                inputMode="decimal"
                value={amountStr}
                placeholder={`${formatBRL(remaining)} (restante)`}
                onChange={(e) => setAmountStr(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addPayment();
                  }
                }}
              />
            </div>
            {showInstallments && (
              <div className="pos-payment-field pos-payment-field--inst">
                <label htmlFor="pay-overlay-inst">Parcelas</label>
                <NumericInput
                  id="pay-overlay-inst"
                  integer
                  min={1}
                  max={selected?.form?.maxInstallments ?? 48}
                  blurEmpty={1}
                  value={installments}
                  onChange={(raw) => setInstallments(raw)}
                />
              </div>
            )}
            <div className="pos-payment-control-actions">
              <button
                type="button"
                className="pos-btn pos-btn-ghost"
                onClick={() => addPayment()}
                disabled={remaining <= 0}
              >
                + Adicionar
              </button>
              <button
                type="button"
                className="pos-btn pos-btn-ghost"
                onClick={() => addPayment({ fullAmount: true })}
                disabled={remaining <= 0}
                title="Lançar o valor restante nesta forma"
              >
                Restante
              </button>
            </div>
            {feePreview > 0 ? (
              <p className="pos-payment-fee-hint">
                {selected?.form?.passAdminFeeToCustomer
                  ? `Repasse ao cliente: ${formatBRL(feePreview)} · no cartão ${(
                      (parseDecimal(amountStr) > 0 ? parseDecimal(amountStr) : remaining) +
                      feePreview
                    ).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}`
                  : `Taxa adm. estimada (custo loja): ${formatBRL(feePreview)}`}
              </p>
            ) : null}
          </div>

          {method === 'PIX' && pdvPayQ.data?.hasOnlinePix && remaining > 0 ? (
            <div className="pos-payment-online-actions" style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', marginBottom: '0.75rem' }}>
              {showGetnet ? (
                <button
                  type="button"
                  className="pos-btn pos-btn-primary"
                  onClick={() => setPixModal({ amount: remaining, provider: 'GETNET' })}
                >
                  QR PIX Getnet
                </button>
              ) : null}
              {showMercadoPago ? (
                <button
                  type="button"
                  className="pos-btn pos-btn-primary"
                  onClick={() => setPixModal({ amount: remaining, provider: 'MERCADO_PAGO' })}
                >
                  QR PIX Mercado Pago
                </button>
              ) : null}
              {!showGetnet && !showMercadoPago ? (
                <button
                  type="button"
                  className="pos-btn pos-btn-primary"
                  onClick={() => setPixModal({ amount: remaining })}
                >
                  Gerar QR PIX
                </button>
              ) : null}
            </div>
          ) : null}

          {method === 'CARD' &&
          pdvPayQ.data?.hasOnlineCard &&
          showMercadoPago &&
          pdvPayQ.data.mercadoPagoPublicKey &&
          remaining > 0 ? (
            <div style={{ marginBottom: '0.75rem' }}>
              <button
                type="button"
                className="pos-btn pos-btn-primary"
                onClick={() => setMpCardModal({ amount: remaining })}
              >
                Cartão online (Mercado Pago)
              </button>
            </div>
          ) : null}

          {payments.length > 0 && (
            <div className="pos-payment-list">
              {payments.map((p) => {
                const meta = PAY_METHODS.find((m) => m.key === p.method);
                return (
                  <div key={p.id} className="pos-payment-row">
                    <span aria-hidden>{meta?.icon ?? '💳'}</span>
                    <span style={{ flex: 1, fontWeight: 600 }}>
                      {p.paymentFormName ?? meta?.label ?? p.method}
                      {(p.method === 'REQUISITION' || p.method === 'CARD') &&
                        p.installments > 1 &&
                        ` · ${p.installments}×`}
                    </span>
                    <strong style={{ fontVariantNumeric: 'tabular-nums' }}>
                      {formatBRL(p.amount)}
                    </strong>
                    <button
                      type="button"
                      className="pos-pay-row-remove"
                      onClick={() => onRemovePayment(p.id)}
                      aria-label="Remover"
                    >
                      ×
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          <div className="pos-payment-summary">
            <div className={fullyPaid ? 'is-paid' : 'is-missing'}>
              <span>{summaryLabel}</span>
              <strong>{formatBRL(summaryAmount)}</strong>
            </div>
          </div>
        </div>

        <div className="pos-payment-footer">
          <span className="pos-payment-tip">
            Atalhos: letras <span className="pos-shortcut-key">A–Z</span> escolhem a forma ·{' '}
            <span className="pos-shortcut-key">Enter</span> preenche o valor, de novo adiciona ·{' '}
            <span className="pos-shortcut-key">F2</span> confirmar ·{' '}
            <span className="pos-shortcut-key">Esc</span> voltar
          </span>
          <button
            type="button"
            className="pos-btn pos-btn-finish"
            disabled={!canFinish || isFinishing}
            onClick={onConfirm}
          >
            {isFinishing ? 'Salvando…' : 'Confirmar venda'}
            <span className="pos-shortcut-key">F2</span>
          </button>
        </div>
      </div>
    </div>

    {pixModal ? (
      <PixQrPaymentModal
        open
        amount={pixModal.amount}
        provider={pixModal.provider}
        payerEmail={customerEmail ?? undefined}
        onClose={() => setPixModal(null)}
        onConfirmed={(intent) => applyOnlinePayment(intent, 'PIX')}
      />
    ) : null}

    {mpCardModal && pdvPayQ.data?.mercadoPagoPublicKey ? (
      <MercadoPagoCardModal
        open
        amount={mpCardModal.amount}
        publicKey={pdvPayQ.data.mercadoPagoPublicKey}
        payerEmail={customerEmail ?? undefined}
        onClose={() => setMpCardModal(null)}
        onConfirmed={(intent) => applyOnlinePayment(intent, 'CARD')}
      />
    ) : null}
    </>
  );
}
