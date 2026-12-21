import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  FiscalDocumentKind,
  FiscalDocumentStatus,
  FiscalSefazEnvironment,
  Prisma,
  UserPermissionCode,
} from '../generated/tenant-client';
import { TenantPrismaService } from '../prisma/tenant-prisma.service';
import { UserPermissionsService } from '../users/user-permissions.service';
import { FiscalIssuerSettingsService } from './fiscal-issuer-settings.service';
import { resolveFiscalEmitTransport } from './fiscal-emit-transport';
import { upsertFiscalDocumentQueue } from './fiscal-document-queue.helper';
import { createMutualTlsAgentFromPfx, loadPfxMaterial } from './issuer/load-pfx';
import { extractCnpjFromPfx } from './issuer/cert-cnpj';
import { validateCnpj14, digitsCnpj } from '../common/cnpj.util';
import { ufToCodIbge } from './utils/uf-ibge';
import { resolveSefazWebservices } from './sefaz/sefaz-endpoints';
import { postCancelamentoNfe } from './sefaz/nfe-cancelamento.soap';
import {
  buildInutilizacaoXml,
  inutilizacaoEndpoint,
  parseInutilizacaoResponse,
  postInutilizacao,
} from './sefaz/nfe-inutilizacao.soap';
import { SalesService } from '../sales/sales.service';
import { postCceNfe } from './sefaz/nfe-cce.soap';
import type { FiscalNoteSaleContentInput, ManualNfeInput } from './manual-nfe.types';
import { parseQueryDate } from '../common/date-range.util';
import { calendarDayFromInstant } from '../common/iana-timezone.util';
import { getActiveTimezone } from '../common/tenant-timezone.context';
import { OutboundNfeStorage } from './issuer/outbound-nfe.storage';
import { FiscalEmissionProcessorService } from './fiscal-emission.processor';
import {
  parseNfceAccessKey,
  readNfceAuthorizedXml,
  resolveNfceCouponPrint,
} from './issuer/nfce-print-supl';
import { mapSalePaymentToNfcePag } from './issuer/nfce-payment';
import { parseNfeDanfeXml } from './issuer/nfe-danfe-xml.parser';

export type FiscalDocumentListQuery = {
  kind?: FiscalDocumentKind;
  dateFrom?: string | null;
  dateTo?: string | null;
  controlMin?: number | null;
  controlMax?: number | null;
  /** Número da NF-e/NFC-e (nNF da chave), não o controle da venda. */
  noteMin?: number | null;
  noteMax?: number | null;
  /** Controle, número da nota ou nome do cliente. */
  q?: string | null;
  customerId?: string | null;
  customerSegment?: string | null;
  /** Se true, restringe a AUTHORIZED (combinável com contingency via OR). */
  authorized?: boolean;
  /** Se true, restringe a CONTINGENCY. */
  contingency?: boolean;
  take?: number;
  skip?: number;
};

/**
 * Fila local de emissão por venda (próximo passo: worker com XML, certificado A1, SEFAZ).
 */
@Injectable()
export class FiscalDocumentsService {
  constructor(
    private readonly tenantPrisma: TenantPrismaService,
    private readonly userPermissions: UserPermissionsService,
    private readonly config: ConfigService,
    private readonly issuerSvc: FiscalIssuerSettingsService,
    private readonly sales: SalesService,
    private readonly outboundStorage: OutboundNfeStorage,
    private readonly emission: FiscalEmissionProcessorService,
  ) {}

  async queue(tenantSlug: string, saleId: string, kind: FiscalDocumentKind) {
    const db = await this.tenantPrisma.getClient(tenantSlug);
    const company = await db.company.findFirst({ orderBy: { createdAt: 'asc' } });
    if (!company) {
      throw new BadRequestException('Empresa não configurada');
    }
    const existing = await db.fiscalDocument.findUnique({ where: { saleId } });
    if (existing?.status === FiscalDocumentStatus.AUTHORIZED) {
      throw new BadRequestException('Esta venda já tem nota autorizada.');
    }
    if (existing?.status === FiscalDocumentStatus.CANCELLED) {
      throw new BadRequestException(
        'Esta venda já tem nota cancelada. Faça outra venda para emitir uma nova nota.',
      );
    }
    if (
      existing?.status === FiscalDocumentStatus.BUILDING_XML ||
      existing?.status === FiscalDocumentStatus.SENT
    ) {
      throw new BadRequestException('A emissão desta venda já está em andamento.');
    }
    return upsertFiscalDocumentQueue(db, saleId, kind);
  }

  /**
   * Marca documento como contingência (pendente de envio à SEFAZ).
   * Usado quando a emissão online falha ou o operador emite offline.
   */
  async markContingency(tenantSlug: string, documentId: string, tpEmis = 9) {
    const db = await this.tenantPrisma.getClient(tenantSlug);
    const doc = await db.fiscalDocument.findUnique({ where: { id: documentId } });
    if (!doc) throw new NotFoundException('Documento fiscal não encontrado.');
    if (doc.status === FiscalDocumentStatus.AUTHORIZED) {
      throw new BadRequestException('Documento já autorizado — não pode ir para contingência.');
    }
    if (doc.status === FiscalDocumentStatus.CANCELLED) {
      throw new BadRequestException('Documento cancelado.');
    }
    return db.fiscalDocument.update({
      where: { id: documentId },
      data: {
        status: FiscalDocumentStatus.CONTINGENCY,
        tpEmis: Math.max(2, Math.min(9, tpEmis | 0)) || 9,
        nextAttemptAt: new Date(),
        lastError: null,
      },
    });
  }

  /** Reenfileira contingência para tentativa de envio (mantém tpEmis/chave/XML). */
  async queueContingencySend(tenantSlug: string, documentId: string) {
    const db = await this.tenantPrisma.getClient(tenantSlug);
    const doc = await db.fiscalDocument.findUnique({ where: { id: documentId } });
    if (!doc) throw new NotFoundException('Documento fiscal não encontrado.');
    if (doc.status !== FiscalDocumentStatus.CONTINGENCY) {
      throw new BadRequestException('Somente documentos em contingência podem ser reenviados assim.');
    }
    return db.fiscalDocument.update({
      where: { id: documentId },
      data: {
        status: FiscalDocumentStatus.QUEUED,
        nextAttemptAt: new Date(),
        lastError: null,
        // Mantém tpEmis, accessKey e xmlPath para retransmitir a mesma nota.
      },
    });
  }

  async findBySaleId(tenantSlug: string, saleId: string) {
    const db = await this.tenantPrisma.getClient(tenantSlug);
    const sale = await db.sale.findUnique({ where: { id: saleId }, select: { id: true } });
    if (!sale) {
      throw new NotFoundException('Venda não encontrada');
    }
    return db.fiscalDocument.findUnique({ where: { saleId } });
  }

  async getById(tenantSlug: string, id: string) {
    const db = await this.tenantPrisma.getClient(tenantSlug);
    const doc = await db.fiscalDocument.findUnique({
      where: { id },
      include: {
        correctionLetters: { orderBy: { sequence: 'asc' } },
        sale: {
          include: {
            customer: { select: { id: true, name: true, document: true, segment: true } },
            items: {
              include: {
                variant: {
                  include: {
                    product: {
                      select: {
                        id: true,
                        name: true,
                        category: { select: { id: true, name: true } },
                        fiscalSituation: {
                          select: { cfopInternal: true, cfopInterstate: true, code: true },
                        },
                      },
                    },
                  },
                },
              },
            },
            payments: true,
          },
        },
      },
    });
    if (!doc) throw new NotFoundException('Documento fiscal não encontrado.');
    const mapped = this.mapListItem(doc);
    return {
      ...mapped,
      correctionLetters: doc.correctionLetters.map((c) => ({
        id: c.id,
        sequence: c.sequence,
        correctionText: c.correctionText,
        protocol: c.protocol,
        createdAt: c.createdAt.toISOString(),
      })),
    };
  }

  /** Atualiza destinatário (cliente) e itens da venda antes de reenviar à SEFAZ. */
  async updateSaleContent(
    tenantSlug: string,
    documentId: string,
    input: FiscalNoteSaleContentInput,
  ) {
    if (!input.items?.length) {
      throw new BadRequestException('Informe ao menos um item na nota.');
    }

    const db = await this.tenantPrisma.getClient(tenantSlug);
    const doc = await db.fiscalDocument.findUnique({
      where: { id: documentId },
      include: {
        sale: { include: { payments: true } },
      },
    });
    if (!doc) throw new NotFoundException('Documento fiscal não encontrado.');
    if (
      doc.status === FiscalDocumentStatus.AUTHORIZED ||
      doc.status === FiscalDocumentStatus.CANCELLED
    ) {
      throw new BadRequestException('Nota autorizada ou cancelada — não pode alterar itens.');
    }

    const customerId =
      input.customerId !== undefined ? input.customerId?.trim() || null : doc.sale.customerId;
    if (doc.kind === FiscalDocumentKind.NF_E && !customerId) {
      throw new BadRequestException('NF-e exige destinatário (cliente com CPF/CNPJ).');
    }

    let subtotal = 0;
    const lines: Array<{
      variantId: string;
      quantity: number;
      unitPrice: number;
      discount: number;
      totalLine: number;
    }> = [];
    for (const it of input.items) {
      const q = Number(it.quantity);
      const p = Number(it.unitPrice);
      const d = Number(it.discount ?? 0);
      if (!it.variantId?.trim()) {
        throw new BadRequestException('Item sem produto (variante).');
      }
      if (q <= 0) throw new BadRequestException('Quantidade inválida.');
      const gross = Math.round(q * p * 100) / 100;
      if (d > gross + 0.009) {
        throw new BadRequestException('Desconto de item não pode exceder o valor da linha.');
      }
      const totalLine = Math.round((gross - d) * 100) / 100;
      subtotal += totalLine;
      lines.push({
        variantId: it.variantId.trim(),
        quantity: q,
        unitPrice: p,
        discount: d,
        totalLine,
      });
    }
    subtotal = Math.round(subtotal * 100) / 100;
    const discount = Math.round(Number(doc.sale.discount ?? 0) * 100) / 100;
    const surcharge = Math.round(Number(doc.sale.surcharge ?? 0) * 100) / 100;
    const freightMod = Number(doc.sale.freightMod ?? 9);
    const freight =
      freightMod === 9 ? 0 : Math.round(Number(doc.sale.freightAmount ?? 0) * 100) / 100;
    const total = Math.round(Math.max(0, subtotal - discount + surcharge + freight) * 100) / 100;
    if (total <= 0) {
      throw new BadRequestException('Total da nota deve ser maior que zero.');
    }

    const payments = doc.sale.payments;
    const paySum = payments.reduce((s, p) => s + Number(p.amount), 0);
    if (payments.length > 1 && Math.abs(paySum - Number(doc.sale.total)) < 0.02) {
      if (Math.abs(paySum - total) > 0.02) {
        throw new BadRequestException(
          'Total alterado e a venda tem várias formas de pagamento. Use Editar NF-e (formulário completo) para ajustar pagamentos.',
        );
      }
    }

    const nextDocStatus =
      doc.status === FiscalDocumentStatus.CONTINGENCY
        ? FiscalDocumentStatus.CONTINGENCY
        : FiscalDocumentStatus.DRAFT;

    await db.$transaction(async (tx) => {
      await tx.saleItem.deleteMany({ where: { saleId: doc.saleId } });
      await tx.sale.update({
        where: { id: doc.saleId },
        data: {
          customerId,
          subtotal: String(subtotal),
          total: String(total),
          items: {
            create: lines.map((l) => ({
              variantId: l.variantId,
              quantity: String(l.quantity),
              unitPrice: String(l.unitPrice),
              discount: String(l.discount),
              totalLine: String(l.totalLine),
            })),
          },
        },
      });
      if (payments.length === 1) {
        await tx.salePayment.update({
          where: { id: payments[0]!.id },
          data: { amount: String(total) },
        });
      }
      await tx.fiscalDocument.update({
        where: { id: documentId },
        data: {
          status: nextDocStatus,
          lastError: null,
          accessKey: null,
          protocol: null,
          xmlPath: null,
          xmlSha256: null,
        },
      });
    });

    return this.getById(tenantSlug, documentId);
  }

  async list(tenantSlug: string, q: FiscalDocumentListQuery) {
    const db = await this.tenantPrisma.getClient(tenantSlug);
    const take = Math.min(500, Math.max(1, q.take ?? 30));
    const skip = Math.max(0, q.skip ?? 0);

    const saleWhere: Prisma.SaleWhereInput = {};
    if (q.dateFrom || q.dateTo) {
      saleWhere.createdAt = {};
      if (q.dateFrom?.trim()) saleWhere.createdAt.gte = parseQueryDate(q.dateFrom, 'start');
      if (q.dateTo?.trim()) saleWhere.createdAt.lte = parseQueryDate(q.dateTo, 'end');
    }
    if (q.controlMin != null || q.controlMax != null) {
      saleWhere.number = {};
      if (q.controlMin != null && Number.isFinite(q.controlMin)) {
        saleWhere.number.gte = Math.trunc(q.controlMin);
      }
      if (q.controlMax != null && Number.isFinite(q.controlMax)) {
        saleWhere.number.lte = Math.trunc(q.controlMax);
      }
    }
    if (q.customerId?.trim()) {
      saleWhere.customerId = q.customerId.trim();
    }
    if (q.customerSegment?.trim()) {
      saleWhere.customer = {
        segment: { equals: q.customerSegment.trim(), mode: 'insensitive' },
      };
    }

    const statusFilter = this.buildStatusFilter(q.authorized, q.contingency);
    const noteIds = await this.idsByNoteNumber(db, q.noteMin, q.noteMax);
    if (noteIds && noteIds.length === 0) {
      return { total: 0, take, skip, items: [] };
    }

    const searchOr = await this.searchOr(db, q.q);
    if (searchOr && searchOr.length === 0) {
      return { total: 0, take, skip, items: [] };
    }

    const where: Prisma.FiscalDocumentWhereInput = {
      ...(q.kind ? { kind: q.kind } : {}),
      ...(statusFilter ? { status: statusFilter } : {}),
      ...(noteIds ? { id: { in: noteIds } } : {}),
      ...(searchOr ? { OR: searchOr } : {}),
      sale: saleWhere,
    };

    const [total, rows] = await Promise.all([
      db.fiscalDocument.count({ where }),
      db.fiscalDocument.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }],
        take,
        skip,
        include: {
          sale: {
            include: {
              customer: { select: { id: true, name: true, document: true, segment: true } },
            },
          },
        },
      }),
    ]);

    return {
      total,
      take,
      skip,
      items: rows.map((r) => this.mapListItem(r)),
    };
  }

  /**
   * Exporta XML autorizado/contingência. Um arquivo solto ou ZIP (store) se houver mais de um.
   */
  async exportXml(
    tenantSlug: string,
    q: {
      kind?: FiscalDocumentKind;
      dateFrom?: string | null;
      dateTo?: string | null;
      controlMin?: number | null;
      controlMax?: number | null;
      accessKey?: string | null;
    },
  ): Promise<Array<{ name: string; xml: string }>> {
    const key = (q.accessKey ?? '').replace(/\D/g, '');
    const hasRange = q.controlMin != null || q.controlMax != null;
    const hasDate = Boolean(q.dateFrom?.trim() || q.dateTo?.trim());
    if (!hasRange && !hasDate && !key) {
      throw new BadRequestException('Informe faixa de numeração, período ou chave da nota.');
    }
    if (key && key.length !== 44) {
      throw new BadRequestException('Chave da nota deve ter 44 dígitos.');
    }

    const db = await this.tenantPrisma.getClient(tenantSlug);
    const saleWhere: Prisma.SaleWhereInput = {};
    if (q.dateFrom || q.dateTo) {
      saleWhere.createdAt = {};
      if (q.dateFrom?.trim()) saleWhere.createdAt.gte = parseQueryDate(q.dateFrom, 'start');
      if (q.dateTo?.trim()) saleWhere.createdAt.lte = parseQueryDate(q.dateTo, 'end');
    }
    if (q.controlMin != null || q.controlMax != null) {
      saleWhere.number = {};
      if (q.controlMin != null && Number.isFinite(q.controlMin)) {
        saleWhere.number.gte = Math.trunc(q.controlMin);
      }
      if (q.controlMax != null && Number.isFinite(q.controlMax)) {
        saleWhere.number.lte = Math.trunc(q.controlMax);
      }
    }

    const where: Prisma.FiscalDocumentWhereInput = {
      ...(q.kind ? { kind: q.kind } : {}),
      status: {
        in: [
          FiscalDocumentStatus.AUTHORIZED,
          FiscalDocumentStatus.CONTINGENCY,
          FiscalDocumentStatus.REJECTED,
          FiscalDocumentStatus.ERROR,
        ],
      },
      sale: saleWhere,
      ...(key ? { accessKey: key } : {}),
    };

    const rows = await db.fiscalDocument.findMany({
      where,
      take: 500,
      orderBy: [{ createdAt: 'desc' }],
      include: { sale: { select: { number: true } } },
    });

    const files: Array<{ name: string; xml: string }> = [];
    const seen = new Set<string>();
    const pushFile = (name: string, xml: string | null | undefined) => {
      const body = xml?.trim();
      if (!body || seen.has(name)) return;
      seen.add(name);
      files.push({ name, xml: body });
    };
    const wantedMod = q.kind === FiscalDocumentKind.NFC_E ? '65' : q.kind === FiscalDocumentKind.NF_E ? '55' : null;
    const matchesKind = (xml: string) => {
      if (!wantedMod) return true;
      return new RegExp(`<mod>${wantedMod}</mod>`).test(xml);
    };
    const failures: string[] = [];
    for (const row of rows) {
      let xml =
        (await readNfceAuthorizedXml(row.xmlPath)) ??
        (row.accessKey
          ? await this.outboundStorage.readXml(tenantSlug, row.accessKey.replace(/\D/g, ''))
          : null);
      let name: string | null = null;
      if (!xml?.trim()) {
        try {
          const built = await this.emission.materializeXml(tenantSlug, row.id);
          xml = built.xml;
          name = built.name;
        } catch (e) {
          failures.push((e as Error).message?.slice(0, 300) || 'Falha ao montar o XML.');
          continue;
        }
      }
      if (!xml?.trim() || !matchesKind(xml)) continue;
      const rawKey = (row.accessKey ?? '').replace(/\D/g, '');
      const fromPath = row.xmlPath?.split(/[\\/]/).pop();
      pushFile(
        name ||
          (fromPath && fromPath.endsWith('-rejeitado.xml')
            ? fromPath
            : `${rawKey || `venda-${row.sale.number}`}.xml`),
        xml,
      );
    }

    const tz = getActiveTimezone();
    const fromIso = q.dateFrom?.trim().slice(0, 10) ?? '';
    const toIso = q.dateTo?.trim().slice(0, 10) ?? '';
    const rejectedFiles = await this.outboundStorage.listRejectedXml(tenantSlug);
    for (const file of rejectedFiles) {
      if (key && !file.name.startsWith(key)) continue;
      const fileDay = calendarDayFromInstant(file.mtime, tz);
      if (fromIso && fileDay < fromIso) continue;
      if (toIso && fileDay > toIso) continue;
      if (!matchesKind(file.xml)) continue;
      pushFile(file.name, file.xml);
    }

    if (files.length === 0) {
      throw new NotFoundException(
        failures[0] ?? 'Nenhum XML encontrado para os filtros informados.',
      );
    }
    return files;
  }

  /** Relatório: itens de notas filtradas (produto / categoria / CFOP). */
  async reportLines(
    tenantSlug: string,
    q: FiscalDocumentListQuery & {
      productId?: string | null;
      categoryId?: string | null;
      cfop?: string | null;
    },
  ) {
    const list = await this.list(tenantSlug, { ...q, take: Math.min(500, q.take ?? 200), skip: 0 });
    const db = await this.tenantPrisma.getClient(tenantSlug);
    const ids = list.items.map((i) => i.id);
    if (!ids.length) return { total: 0, lines: [] as unknown[] };

    const docs = await db.fiscalDocument.findMany({
      where: { id: { in: ids } },
      include: {
        sale: {
          include: {
            customer: { select: { id: true, name: true } },
            items: {
              include: {
                variant: {
                  include: {
                    product: {
                      select: {
                        id: true,
                        name: true,
                        categoryId: true,
                        category: { select: { id: true, name: true } },
                        fiscalSituation: {
                          select: { cfopInternal: true, cfopInterstate: true },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });

    const lines: Array<Record<string, unknown>> = [];
    for (const doc of docs) {
      for (const it of doc.sale.items) {
        const product = it.variant.product;
        const cfop =
          product.fiscalSituation?.cfopInternal ??
          product.fiscalSituation?.cfopInterstate ??
          null;
        if (q.productId && product.id !== q.productId) continue;
        if (q.categoryId && product.categoryId !== q.categoryId) continue;
        if (q.cfop?.trim() && (cfop ?? '') !== q.cfop.trim()) continue;
        lines.push({
          documentId: doc.id,
          kind: doc.kind,
          status: doc.status,
          accessKey: doc.accessKey,
          nNF: parseNfceAccessKey(doc.accessKey).nNF,
          serie: parseNfceAccessKey(doc.accessKey).serie,
          saleId: doc.saleId,
          saleNumber: doc.sale.number,
          saleDate: doc.sale.createdAt.toISOString(),
          customerName: doc.sale.customer?.name ?? null,
          productId: product.id,
          productName: product.name,
          sku: it.variant.sku,
          categoryName: product.category?.name ?? null,
          cfop,
          quantity: it.quantity.toString(),
          unitPrice: it.unitPrice.toString(),
          totalLine: it.totalLine.toString(),
        });
      }
    }
    return { total: lines.length, lines };
  }

  /** Ids cuja chave traz o nNF no intervalo. null = filtro ausente. */
  private async idsByNoteNumber(
    db: Awaited<ReturnType<TenantPrismaService['getClient']>>,
    noteMin?: number | null,
    noteMax?: number | null,
  ): Promise<string[] | null> {
    const hasMin = noteMin != null && Number.isFinite(noteMin);
    const hasMax = noteMax != null && Number.isFinite(noteMax);
    if (!hasMin && !hasMax) return null;
    const min = hasMin ? Math.trunc(noteMin as number) : 0;
    const max = hasMax ? Math.trunc(noteMax as number) : 999_999_999;
    const rows = await db.$queryRaw<{ id: string }[]>`
      SELECT id FROM "FiscalDocument"
      WHERE "accessKey" ~ '^[0-9]{44}$'
        AND substring("accessKey" from 26 for 9)::int BETWEEN ${min} AND ${max}
    `;
    return rows.map((row) => row.id);
  }

  /** Controle da venda, número da nota ou nome do cliente. */
  private async searchOr(
    db: Awaited<ReturnType<TenantPrismaService['getClient']>>,
    q?: string | null,
  ): Promise<Prisma.FiscalDocumentWhereInput[] | null> {
    const term = q?.trim();
    if (!term) return null;
    if (/^\d+$/.test(term)) {
      const n = Number(term);
      const noteIds = await this.idsByNoteNumber(db, n, n);
      const or: Prisma.FiscalDocumentWhereInput[] = [{ sale: { number: n } }];
      if (noteIds?.length) or.push({ id: { in: noteIds } });
      return or;
    }
    return [
      {
        sale: { customer: { name: { contains: term, mode: 'insensitive' } } },
      },
    ];
  }

  private buildStatusFilter(
    authorized?: boolean,
    contingency?: boolean,
  ): Prisma.EnumFiscalDocumentStatusFilter | FiscalDocumentStatus | undefined {
    const wantAuth = Boolean(authorized);
    const wantCont = Boolean(contingency);
    if (wantAuth && wantCont) {
      return { in: [FiscalDocumentStatus.AUTHORIZED, FiscalDocumentStatus.CONTINGENCY] };
    }
    if (wantAuth) return FiscalDocumentStatus.AUTHORIZED;
    if (wantCont) return FiscalDocumentStatus.CONTINGENCY;
    return undefined;
  }

  private mapListItem(doc: {
    id: string;
    saleId: string;
    kind: FiscalDocumentKind;
    status: FiscalDocumentStatus;
    accessKey: string | null;
    protocol: string | null;
    sefazEnvironment: string | null;
    tpEmis: number;
    lastError: string | null;
    xmlPath?: string | null;
    createdAt: Date;
    updatedAt: Date;
    sale: {
      id: string;
      number: number;
      total: Prisma.Decimal | string;
      discount?: Prisma.Decimal | string;
      surcharge?: Prisma.Decimal | string;
      freightAmount?: Prisma.Decimal | string;
      freightMod?: number;
      operationNatureId?: string | null;
      deliveryVehiclePlate?: string | null;
      deliveryDriverName?: string | null;
      deductStock?: boolean;
      notes?: string | null;
      createdAt: Date;
      customerId: string | null;
      customer?: {
        id: string;
        name: string;
        document?: string | null;
        segment?: string | null;
      } | null;
      items?: unknown[];
      payments?: unknown[];
    };
  }) {
    return {
      id: doc.id,
      saleId: doc.saleId,
      kind: doc.kind,
      status: doc.status,
      accessKey: doc.accessKey,
      serie: parseNfceAccessKey(doc.accessKey).serie,
      nNF: parseNfceAccessKey(doc.accessKey).nNF,
      protocol: doc.protocol,
      sefazEnvironment: doc.sefazEnvironment,
      tpEmis: doc.tpEmis,
      lastError: doc.lastError,
      xmlPath: doc.xmlPath ?? null,
      createdAt: doc.createdAt.toISOString(),
      updatedAt: doc.updatedAt.toISOString(),
      sale: {
        id: doc.sale.id,
        number: doc.sale.number,
        total: doc.sale.total.toString(),
        discount: doc.sale.discount != null ? String(doc.sale.discount) : '0',
        surcharge: doc.sale.surcharge != null ? String(doc.sale.surcharge) : '0',
        freightAmount: doc.sale.freightAmount != null ? String(doc.sale.freightAmount) : '0',
        freightMod: doc.sale.freightMod ?? 9,
        operationNatureId: doc.sale.operationNatureId ?? null,
        deliveryVehiclePlate: doc.sale.deliveryVehiclePlate ?? null,
        deliveryDriverName: doc.sale.deliveryDriverName ?? null,
        deductStock: doc.sale.deductStock !== false,
        notes: doc.sale.notes ?? null,
        createdAt: doc.sale.createdAt.toISOString(),
        customerId: doc.sale.customerId,
        customer: doc.sale.customer
          ? {
              id: doc.sale.customer.id,
              name: doc.sale.customer.name,
              document: doc.sale.customer.document ?? null,
              segment: doc.sale.customer.segment ?? null,
            }
          : null,
        items: doc.sale.items,
        payments: doc.sale.payments,
      },
    };
  }

  /**
   * Cancela documento: se AUTHORIZED com protocolo real, envia evento 110111 à SEFAZ;
   * dry-run / sem protocolo → apenas marca CANCELLED localmente.
   */
  async cancelById(
    tenantSlug: string,
    documentId: string,
    userId: string,
    userRoles: string[],
    permissionPassword?: string,
    xJust?: string,
  ) {
    await this.userPermissions.assertPermission(
      tenantSlug,
      userId,
      userRoles,
      UserPermissionCode.FISCAL_DOC_CANCEL,
      permissionPassword,
    );

    const db = await this.tenantPrisma.getClient(tenantSlug);
    const doc = await db.fiscalDocument.findUnique({ where: { id: documentId } });
    if (!doc) throw new NotFoundException('Documento fiscal não encontrado.');
    if (doc.status === FiscalDocumentStatus.CANCELLED) {
      throw new BadRequestException('Documento fiscal já cancelado.');
    }

    const just =
      (xJust ?? '').trim() ||
      'Cancelamento solicitado pelo emitente no GestorVend.';

    const ensuredForCancel = await this.issuerSvc.ensureForTenant(tenantSlug);
    if (!ensuredForCancel) throw new BadRequestException('Emissor fiscal não configurado.');
    const soapLive = resolveFiscalEmitTransport({
      envTransport: this.config.get<string>('FISCAL_EMIT_TRANSPORT'),
      sefazEnvironment: ensuredForCancel.settings.sefazEnvironment,
    }) === 'soap';
    const canSefaz =
      doc.status === FiscalDocumentStatus.AUTHORIZED &&
      doc.accessKey &&
      doc.protocol &&
      doc.protocol !== 'DRY-RUN' &&
      soapLive;

    if (canSefaz) {
      const ensured = ensuredForCancel;
      const { company, settings } = ensured;
      const certPath =
        (settings.certificatePath?.trim() ||
          this.config.get<string>('FISCAL_ISSUER_CERT_PATH')?.trim()) ??
        '';
      const certPassword =
        settings.certificatePassword?.trim() ||
        this.config.get<string>('FISCAL_ISSUER_CERT_PASSWORD')?.trim() ||
        '';
      if (!certPath || !certPassword) {
        throw new BadRequestException('Certificado A1 necessário para cancelar na SEFAZ.');
      }
      const material = loadPfxMaterial(certPath, certPassword);
      const agent = createMutualTlsAgentFromPfx(certPath, certPassword);
      const certCnpj = extractCnpjFromPfx(certPath, certPassword);
      const cnpjOk = certCnpj
        ? validateCnpj14(certCnpj)
        : validateCnpj14(digitsCnpj(company.cnpj));
      if (!cnpjOk.ok) throw new BadRequestException('CNPJ inválido para cancelamento.');
      const tpAmb: 1 | 2 =
        settings.sefazEnvironment === FiscalSefazEnvironment.PRODUCAO ? 1 : 2;
      const model = doc.kind === FiscalDocumentKind.NF_E ? '55' : '65';
      const ws = resolveSefazWebservices({
        uf: settings.uf,
        production: tpAmb === 1,
        model,
        overrides: {
          recepcaoEvento:
            this.config.get<string>('FISCAL_SEFAZ_RECEPCAO_EVENTO_URL')?.trim() || undefined,
        },
      });
      const result = await postCancelamentoNfe({
        production: tpAmb === 1,
        tpAmb,
        cOrgao: ufToCodIbge(settings.uf),
        cnpj14: cnpjOk.cnpj,
        chNFe: doc.accessKey!,
        nProt: doc.protocol!,
        xJust: just,
        privateKeyPem: material.privateKeyPem,
        certificatePem: material.certificatePem,
        agent,
        recepcaoEventoUrl: ws.recepcaoEvento,
      });
      if (!result.ok && result.cStat !== '573' && result.cStat !== '596') {
        throw new BadRequestException(result.xMotivo || 'SEFAZ rejeitou o cancelamento.');
      }
    }

    return db.fiscalDocument.update({
      where: { id: documentId },
      data: {
        status: FiscalDocumentStatus.CANCELLED,
        lastError: null,
      },
    });
  }

  /** Inutiliza faixa de numeração NFC-e ou NF-e na SEFAZ. */
  async inutilizarNumeracao(
    tenantSlug: string,
    body: {
      kind: 'NFC_E' | 'NF_E';
      serie: number;
      nNFIni: number;
      nNFFin: number;
      xJust: string;
      ano?: number;
    },
  ) {
    const ensured = await this.issuerSvc.ensureForTenant(tenantSlug);
    if (!ensured) throw new BadRequestException('Emissor fiscal não configurado.');
    const { company, settings } = ensured;
    if (
      resolveFiscalEmitTransport({
        envTransport: this.config.get<string>('FISCAL_EMIT_TRANSPORT'),
        sefazEnvironment: settings.sefazEnvironment,
      }) !== 'soap'
    ) {
      throw new BadRequestException(
        'Inutilização exige ambiente Produção (ou FISCAL_EMIT_TRANSPORT=soap) e certificado A1.',
      );
    }
    const certPath =
      (settings.certificatePath?.trim() || this.config.get<string>('FISCAL_ISSUER_CERT_PATH')?.trim()) ??
      '';
    const certPassword =
      settings.certificatePassword?.trim() ||
      this.config.get<string>('FISCAL_ISSUER_CERT_PASSWORD')?.trim() ||
      '';
    if (!certPath || !certPassword) {
      throw new BadRequestException('Certificado A1 necessário.');
    }
    const material = loadPfxMaterial(certPath, certPassword);
    const agent = createMutualTlsAgentFromPfx(certPath, certPassword);
    const certCnpj = extractCnpjFromPfx(certPath, certPassword);
    const cnpjOk = certCnpj
      ? validateCnpj14(certCnpj)
      : validateCnpj14(digitsCnpj(company.cnpj));
    if (!cnpjOk.ok) throw new BadRequestException('CNPJ inválido.');
    const tpAmb: 1 | 2 =
      settings.sefazEnvironment === FiscalSefazEnvironment.PRODUCAO ? 1 : 2;
    const ano = String(body.ano ?? new Date().getFullYear()).slice(-2);
    const mod = body.kind === 'NF_E' ? '55' : '65';
    const inutXml = buildInutilizacaoXml({
      tpAmb,
      cUF: ufToCodIbge(settings.uf),
      ano2: ano,
      cnpj14: cnpjOk.cnpj,
      mod,
      serie: body.serie,
      nNFIni: body.nNFIni,
      nNFFin: body.nNFFin,
      xJust: body.xJust,
      privateKeyPem: material.privateKeyPem,
      certificatePem: material.certificatePem,
    });
    const endpoint = inutilizacaoEndpoint(tpAmb === 1);
    const soap = await postInutilizacao(endpoint, inutXml, agent);
    const parsed = parseInutilizacaoResponse(soap);
    if (!parsed.ok) {
      throw new BadRequestException(parsed.xMotivo);
    }
    return parsed;
  }

  /**
   * Exclui documento ainda não enviado/autorizado e estorna a venda vinculada.
   * Status permitidos: QUEUED, ERROR, REJECTED, BUILDING_XML.
   */
  async deleteUnsent(
    tenantSlug: string,
    documentId: string,
    userId: string,
    userRoles: string[],
    permissionPassword?: string,
  ) {
    const db = await this.tenantPrisma.getClient(tenantSlug);
    const doc = await db.fiscalDocument.findUnique({ where: { id: documentId } });
    if (!doc) throw new NotFoundException('Documento fiscal não encontrado.');

    const deletable: FiscalDocumentStatus[] = [
      FiscalDocumentStatus.DRAFT,
      FiscalDocumentStatus.QUEUED,
      FiscalDocumentStatus.ERROR,
      FiscalDocumentStatus.REJECTED,
      FiscalDocumentStatus.BUILDING_XML,
    ];
    if (!deletable.includes(doc.status)) {
      throw new BadRequestException(
        'Só é possível excluir notas ainda não enviadas/autorizadas. Use cancelamento SEFAZ se já autorizada.',
      );
    }

    await this.sales.cancel(tenantSlug, doc.saleId, userId, userRoles, permissionPassword);
    // Cancelamento da venda não remove o FiscalDocument — apaga explicitamente.
    try {
      await db.fiscalDocument.delete({ where: { id: documentId } });
    } catch {
      // Já ausente (corrida / limpeza prévia)
    }
    return { ok: true, saleId: doc.saleId };
  }

  /** Consulta status local (base) da nota — base para futura ConsSit SEFAZ. */
  async consultStatus(tenantSlug: string, documentId: string) {
    const doc = await this.getById(tenantSlug, documentId);
    let hint = 'Status conforme cadastro local.';
    switch (doc.status) {
      case FiscalDocumentStatus.DRAFT:
        hint = 'Rascunho — revise e use Enviar à SEFAZ quando estiver pronto.';
        break;
      case FiscalDocumentStatus.AUTHORIZED:
        hint = 'Nota autorizada. Use DANFE / 2ª via para impressão.';
        break;
      case FiscalDocumentStatus.QUEUED:
      case FiscalDocumentStatus.BUILDING_XML:
      case FiscalDocumentStatus.SENT:
        hint = 'Emissão em andamento na fila. Atualize em alguns segundos.';
        break;
      case FiscalDocumentStatus.CONTINGENCY:
        hint = 'Em contingência — reenvie à SEFAZ quando a conexão estiver ok.';
        break;
      case FiscalDocumentStatus.REJECTED:
      case FiscalDocumentStatus.ERROR:
        hint = doc.lastError
          ? `Falha: ${doc.lastError}`
          : 'Rejeitada/erro — corrija e reenfileire (Emitir).';
        break;
      case FiscalDocumentStatus.CANCELLED:
        hint = 'Nota cancelada.';
        break;
      default:
        break;
    }
    return {
      id: doc.id,
      kind: doc.kind,
      status: doc.status,
      accessKey: doc.accessKey,
      protocol: doc.protocol,
      lastError: doc.lastError,
      tpEmis: doc.tpEmis,
      saleId: doc.saleId,
      saleNumber: doc.sale.number,
      hint,
      consultedAt: new Date().toISOString(),
    };
  }

  /** Payload para DANFE (HTML/PDF via navegador). */
  async danfePayload(tenantSlug: string, documentId: string) {
    const db = await this.tenantPrisma.getClient(tenantSlug);
    const raw = await db.fiscalDocument.findUnique({
      where: { id: documentId },
      include: {
        sale: {
          include: {
            customer: {
              select: {
                id: true,
                name: true,
                document: true,
                ie: true,
                segment: true,
                street: true,
                number: true,
                complement: true,
                district: true,
                city: true,
                state: true,
                zip: true,
                phone: true,
                email: true,
              },
            },
            operationNature: true,
            items: {
              include: {
                variant: {
                  include: {
                    product: {
                      select: {
                        id: true,
                        name: true,
                        ncm: true,
                        taxUnit: true,
                        fiscalSituation: {
                          select: {
                            code: true,
                            name: true,
                            aliqIcms: true,
                            aliqIpi: true,
                            aliqPis: true,
                            aliqCofins: true,
                            cfopInternal: true,
                            cfopInterstate: true,
                            cstIcms: true,
                            csosn: true,
                            cstIbsCbs: true,
                            cClassTrib: true,
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
            payments: { include: { paymentForm: { select: { name: true } } } },
          },
        },
      },
    });
    if (!raw) throw new NotFoundException('Documento fiscal não encontrado.');
    const doc = this.mapListItem(raw);
    const company = await db.company.findFirst({ orderBy: { createdAt: 'asc' } });
    const issuer = await db.fiscalIssuerSettings.findFirst({
      select: {
        crt: true,
        uf: true,
        nfceCscId: true,
        nfceCsc: true,
        sefazEnvironment: true,
      },
    });

    const aliqMap = new Map<
      string,
      { code: string; name: string; aliqIcms: string; aliqIpi: string; aliqPis: string; aliqCofins: string }
    >();
    for (const it of raw.sale.items) {
      const fs = it.variant.product.fiscalSituation;
      if (!fs) continue;
      if (!aliqMap.has(fs.code)) {
        aliqMap.set(fs.code, {
          code: fs.code,
          name: fs.name,
          aliqIcms: String(fs.aliqIcms),
          aliqIpi: String(fs.aliqIpi),
          aliqPis: String(fs.aliqPis),
          aliqCofins: String(fs.aliqCofins),
        });
      }
    }

    const xml =
      (await readNfceAuthorizedXml(raw.xmlPath)) ??
      (raw.accessKey
        ? await this.outboundStorage.readXml(tenantSlug, raw.accessKey.replace(/\D/g, ''))
        : null);
    const nfce =
      raw.kind === FiscalDocumentKind.NFC_E
        ? resolveNfceCouponPrint({
            xml,
            accessKey: raw.accessKey,
            sefazEnvironment: raw.sefazEnvironment ?? issuer?.sefazEnvironment,
            uf: issuer?.uf ?? company?.state,
            cscId: issuer?.nfceCscId || this.config.get<string>('FISCAL_NFCE_CSC_ID'),
            csc: issuer?.nfceCsc || this.config.get<string>('FISCAL_NFCE_CSC'),
          })
        : null;
    const keyParts = parseNfceAccessKey(raw.accessKey);

    return {
      document: {
        ...doc,
        sale: {
          ...doc.sale,
          freightAmount: String(raw.sale.freightAmount ?? 0),
          freightMod: raw.sale.freightMod ?? 9,
          deliveryVehiclePlate: raw.sale.deliveryVehiclePlate,
          deliveryDriverName: raw.sale.deliveryDriverName,
          notes: raw.sale.notes,
          operationNature: raw.sale.operationNature
            ? {
                id: raw.sale.operationNature.id,
                code: raw.sale.operationNature.code,
                description: raw.sale.operationNature.description,
                cfop: raw.sale.operationNature.cfop,
              }
            : null,
          payments: (raw.sale.payments ?? []).map((p) => {
            const fiscal = mapSalePaymentToNfcePag({
              method: String(p.method),
              amount: p.amount,
              cardOperation: p.cardOperation,
              paymentFormName: p.paymentForm?.name ?? null,
            });
            return {
              method: p.method,
              amount: String(p.amount),
              installments: p.installments,
              cardOperation: p.cardOperation,
              tPag: fiscal.tPag,
              xPag: fiscal.xPag ?? null,
              fiscalLabel: fiscal.label,
            };
          }),
          customer: raw.sale.customer
            ? {
                name: raw.sale.customer.name,
                document: raw.sale.customer.document,
                ie: raw.sale.customer.ie,
                street: raw.sale.customer.street,
                number: raw.sale.customer.number,
                complement: raw.sale.customer.complement,
                district: raw.sale.customer.district,
                city: raw.sale.customer.city,
                state: raw.sale.customer.state,
                zip: raw.sale.customer.zip,
                phone: raw.sale.customer.phone,
                email: raw.sale.customer.email,
              }
            : null,
        },
      },
      nfe: {
        serie: keyParts.serie,
        nNF: keyParts.nNF,
      },
      xmlData: raw.kind === FiscalDocumentKind.NF_E ? parseNfeDanfeXml(xml) : null,
      aliquots: [...aliqMap.values()],
      rtc: rtcDanfeBlock(issuer?.crt ?? 1),
      nfce,
      company: company
        ? {
            legalName: company.legalName,
            tradeName: company.tradeName,
            cnpj: company.cnpj,
            ie: company.ie,
            im: company.im,
            address: company.address,
            addressNumber: company.addressNumber,
            district: company.district,
            city: company.city,
            state: company.state,
            zip: company.zip,
            phone: company.phone,
            email: company.email,
            logoUrl: company.logoUrl,
          }
        : null,
    };
  }

  /** CC-e (110110) para NF-e/NFC-e autorizada. */
  async correctionLetterById(tenantSlug: string, documentId: string, text: string) {
    const correction = text.trim();
    if (correction.length < 15) {
      throw new BadRequestException('Texto da carta de correção: mínimo 15 caracteres.');
    }
    const db = await this.tenantPrisma.getClient(tenantSlug);
    const doc = await db.fiscalDocument.findUnique({
      where: { id: documentId },
      include: { correctionLetters: true },
    });
    if (!doc) throw new NotFoundException('Documento fiscal não encontrado.');
    if (doc.status !== FiscalDocumentStatus.AUTHORIZED || !doc.accessKey?.trim()) {
      throw new BadRequestException('Somente nota autorizada pode receber CC-e.');
    }
    const seq = doc.correctionLetters.length + 1;
    if (seq > 20) throw new BadRequestException('Limite de 20 cartas de correção por NF-e.');

    const ensuredForCce = await this.issuerSvc.ensureForTenant(tenantSlug);
    if (!ensuredForCce) throw new BadRequestException('Emissor fiscal não configurado.');
    const canSefaz =
      doc.protocol &&
      doc.protocol !== 'DRY-RUN' &&
      resolveFiscalEmitTransport({
        envTransport: this.config.get<string>('FISCAL_EMIT_TRANSPORT'),
        sefazEnvironment: ensuredForCce.settings.sefazEnvironment,
      }) === 'soap';

    let protocol: string | null = null;
    if (canSefaz) {
      const ensured = ensuredForCce;
      const { company, settings } = ensured;
      const certPath =
        (settings.certificatePath?.trim() ||
          this.config.get<string>('FISCAL_ISSUER_CERT_PATH')?.trim()) ??
        '';
      const certPassword =
        settings.certificatePassword?.trim() ||
        this.config.get<string>('FISCAL_ISSUER_CERT_PASSWORD')?.trim() ||
        '';
      if (!certPath || !certPassword) {
        throw new BadRequestException('Certificado A1 necessário para CC-e na SEFAZ.');
      }
      const material = loadPfxMaterial(certPath, certPassword);
      const agent = createMutualTlsAgentFromPfx(certPath, certPassword);
      const certCnpj = extractCnpjFromPfx(certPath, certPassword);
      const cnpjOk = certCnpj
        ? validateCnpj14(certCnpj)
        : validateCnpj14(digitsCnpj(company.cnpj));
      if (!cnpjOk.ok) throw new BadRequestException('CNPJ inválido.');
      const tpAmb: 1 | 2 =
        settings.sefazEnvironment === FiscalSefazEnvironment.PRODUCAO ? 1 : 2;
      const model = doc.kind === FiscalDocumentKind.NF_E ? '55' : '65';
      const ws = resolveSefazWebservices({
        uf: settings.uf,
        production: tpAmb === 1,
        model,
        overrides: {
          recepcaoEvento:
            this.config.get<string>('FISCAL_SEFAZ_RECEPCAO_EVENTO_URL')?.trim() || undefined,
        },
      });
      const result = await postCceNfe({
        production: tpAmb === 1,
        tpAmb,
        cOrgao: ufToCodIbge(settings.uf),
        cnpj14: cnpjOk.cnpj,
        chNFe: doc.accessKey.replace(/\D/g, '').slice(0, 44),
        correction,
        nSeqEvento: seq,
        privateKeyPem: material.privateKeyPem,
        certificatePem: material.certificatePem,
        agent,
        recepcaoEventoUrl: ws.recepcaoEvento,
      });
      if (!result.ok && result.cStat !== '573' && result.cStat !== '596') {
        throw new BadRequestException(result.xMotivo || 'SEFAZ rejeitou a CC-e.');
      }
      if (result.ok) {
        protocol = result.nProt ?? null;
      }
    } else {
      protocol = 'LOCAL-PREVIEW';
    }

    return db.fiscalCorrectionLetter.create({
      data: {
        fiscalDocumentId: documentId,
        sequence: seq,
        correctionText: correction.slice(0, 1000),
        protocol,
      },
    });
  }

  /** Pré-visualização DANFE (sem gravar rascunho). */
  async buildManualNfePreviewPayload(
    tenantSlug: string,
    input: ManualNfeInput,
    total: number,
  ) {
    const db = await this.tenantPrisma.getClient(tenantSlug);
    const customer = await db.customer.findUnique({ where: { id: input.customerId } });
    if (!customer) throw new BadRequestException('Cliente não encontrado.');
    const nature = await db.operationNature.findUnique({
      where: { id: input.operationNatureId },
    });
    const variants = await db.productVariant.findMany({
      where: { id: { in: input.items.map((i) => i.variantId) } },
      include: {
        product: {
          include: {
            fiscalSituation: {
              select: {
                code: true,
                name: true,
                aliqIcms: true,
                aliqIpi: true,
                aliqPis: true,
                aliqCofins: true,
                cfopInternal: true,
                cstIbsCbs: true,
                cClassTrib: true,
              },
            },
          },
        },
      },
    });
    const byVariant = new Map(variants.map((v) => [v.id, v]));
    const company = await db.company.findFirst({ orderBy: { createdAt: 'asc' } });
    const issuer = await db.fiscalIssuerSettings.findFirst({ select: { crt: true } });
    const items = input.items.map((it, idx) => {
      const v = byVariant.get(it.variantId);
      const qty = Number(it.quantity);
      const unit = Number(it.unitPrice);
      const disc = Number(it.discount ?? 0);
      const totalLine = Math.max(0, qty * unit - disc);
      const fs = v?.product.fiscalSituation;
      return {
        quantity: String(qty),
        unitPrice: String(unit),
        totalLine: String(roundMoney2(totalLine)),
        variant: v
          ? {
              sku: v.sku,
              product: {
                name: v.product.name,
                ncm: v.product.ncm,
                taxUnit: v.product.taxUnit,
                fiscalSituation: fs
                  ? {
                      cstIbsCbs: fs.cstIbsCbs,
                      cClassTrib: fs.cClassTrib,
                      cfopInternal: fs.cfopInternal,
                    }
                  : null,
              },
            }
          : { sku: `ITEM-${idx + 1}`, product: { name: 'Produto', fiscalSituation: null } },
      };
    });

    const aliqMap = new Map<string, Record<string, string>>();
    for (const v of variants) {
      const fs = v.product.fiscalSituation;
      if (!fs || aliqMap.has(fs.code)) continue;
      aliqMap.set(fs.code, {
        code: fs.code,
        name: fs.name,
        aliqIcms: String(fs.aliqIcms),
        aliqIpi: String(fs.aliqIpi),
        aliqPis: String(fs.aliqPis),
        aliqCofins: String(fs.aliqCofins),
      });
    }

    return {
      preview: true,
      document: {
        id: 'preview',
        status: 'DRAFT',
        accessKey: null,
        protocol: null,
        kind: FiscalDocumentKind.NF_E,
        lastError: null,
        sale: {
          number: 0,
          total: String(total),
          discount: String(input.discount ?? 0),
          surcharge: String(input.surcharge ?? 0),
          freightAmount: String(input.freightAmount ?? 0),
          freightMod: input.freightMod ?? 9,
          deliveryVehiclePlate: input.deliveryVehiclePlate ?? null,
          deliveryDriverName: input.deliveryDriverName ?? null,
          notes: input.notes ?? null,
          createdAt: new Date().toISOString(),
          customer: {
            name: customer.name,
            document: customer.document,
            ie: customer.ie,
            street: customer.street,
            number: customer.number,
            complement: customer.complement,
            district: customer.district,
            city: customer.city,
            state: customer.state,
            zip: customer.zip,
            phone: customer.phone,
            email: customer.email,
          },
          operationNature: nature
            ? {
                id: nature.id,
                code: nature.code,
                description: nature.description,
                cfop: nature.cfop,
              }
            : null,
          items,
          payments: (input.payments ?? []).map((p) => {
            const fiscal = mapSalePaymentToNfcePag({
              method: String(p.method),
              amount: p.amount,
            });
            return {
              method: p.method,
              amount: String(p.amount),
              installments: 1,
              tPag: fiscal.tPag,
              xPag: fiscal.xPag ?? null,
              fiscalLabel: fiscal.label,
            };
          }),
        },
      },
      aliquots: [...aliqMap.values()],
      rtc: rtcDanfeBlock(issuer?.crt ?? 1),
      nfe: { serie: null, nNF: null },
      company: company
        ? {
            legalName: company.legalName,
            tradeName: company.tradeName,
            cnpj: company.cnpj,
            ie: company.ie,
            im: company.im,
            address: company.address,
            addressNumber: company.addressNumber,
            district: company.district,
            city: company.city,
            state: company.state,
            zip: company.zip,
            phone: company.phone,
            email: company.email,
            logoUrl: company.logoUrl,
          }
        : null,
    };
  }
}

function roundMoney2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** NT 2026.010 — totais do DANFE. No Simples/MEI em 2026 os valores ficam zerados. */
function rtcDanfeBlock(crt: number) {
  return {
    crt,
    totals: { cbs: '0.00', ibsUf: '0.00', ibsMun: '0.00', is: '0.00' },
  };
}
