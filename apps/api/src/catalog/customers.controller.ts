import { BadRequestException, Body, Controller, Delete, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import { Roles } from '../auth/roles.decorator';
import { JwtPayload } from '../auth/strategies/jwt.strategy';
import { validateCpf11 } from '../common/cpf.util';
import { validateCnpj14 } from '../common/cnpj.util';
import { TenantPrismaService } from '../prisma/tenant-prisma.service';
import { MenuAccessService } from '../users/menu-access.service';
import { CitiesService } from './cities.service';
import { CustomerCreditService } from './customer-credit.service';

function normalizeDocument(raw: unknown): string | null {
  if (raw == null || raw === '') return null;
  const digits = String(raw).replace(/\D/g, '');
  if (!digits) return null;
  if (digits.length === 11) {
    const cpf = validateCpf11(digits);
    if (!cpf.ok) throw new BadRequestException(cpf.reason);
    return cpf.cpf;
  }
  if (digits.length === 14) {
    const cnpj = validateCnpj14(digits);
    if (!cnpj.ok) throw new BadRequestException(cnpj.reason);
    return cnpj.cnpj;
  }
  throw new BadRequestException('Documento deve ser CPF (11) ou CNPJ (14 dígitos).');
}

function parseBirthDate(raw: unknown): Date | null | undefined {
  if (raw === undefined) return undefined;
  if (raw == null || raw === '') return null;
  const s = String(raw).trim();
  // Aceita YYYY-MM-DD
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) throw new BadRequestException('Data de nascimento inválida (use AAAA-MM-DD).');
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (Number.isNaN(d.getTime())) throw new BadRequestException('Data de nascimento inválida.');
  return d;
}

function strOrNull(v: unknown): string | null {
  if (v == null || v === '') return null;
  return String(v).trim() || null;
}

/** IE: só dígitos (até 14) ou "ISENTO". */
function normalizeIe(raw: unknown): string | null {
  if (raw == null) return null;
  const s = String(raw).trim().toUpperCase();
  if (!s) return null;
  if (s === 'ISENTO' || s === 'ISENTA') return 'ISENTO';
  const digits = s.replace(/\D/g, '');
  if (!digits) throw new BadRequestException('Inscrição estadual inválida (use só números ou ISENTO).');
  if (digits.length > 14) throw new BadRequestException('Inscrição estadual deve ter no máximo 14 dígitos.');
  return digits;
}

@Controller('customers')
@UseGuards(JwtAuthGuard, RolesGuard)
export class CustomersController {
  constructor(
    private readonly tenantPrisma: TenantPrismaService,
    private readonly customerCredit: CustomerCreditService,
    private readonly menuAccess: MenuAccessService,
    private readonly cities: CitiesService,
  ) {}

  @Get()
  @Roles('admin', 'manager', 'seller', 'finance')
  async list(@CurrentUser() user: JwtPayload) {
    await this.menuAccess.assertMenuAction(
      user.tenantSlug,
      user.sub,
      user.roles,
      'clients',
      'view',
    );
    const db = await this.tenantPrisma.getClient(user.tenantSlug);
    const rows = await db.customer.findMany({ orderBy: { name: 'asc' } });
    const enriched = await this.customerCredit.enrichSearchRows(
      user.tenantSlug,
      rows.map((c) => ({
        id: c.id,
        name: c.name,
        document: c.document,
        phone: c.phone,
      })),
    );
    const byId = new Map(enriched.map((e) => [e.id, e]));
    return rows.map((c) => {
      const extra = byId.get(c.id);
      return {
        ...c,
        creditAvailable: extra?.creditAvailable,
        requisitionAvailable: extra?.requisitionAvailable,
      };
    });
  }

  /** Busca por nome, documento, telefone ou e-mail (PDV e cadastros). */
  @Get('search')
  @Roles('admin', 'manager', 'seller', 'finance', 'waiter', 'technician')
  async search(@CurrentUser() user: JwtPayload, @Query('q') q?: string) {
    const db = await this.tenantPrisma.getClient(user.tenantSlug);
    const term = (q ?? '').trim();
    if (term.length < 1) return [];

    const rows = await db.customer.findMany({
      where: {
        OR: [
          { name: { contains: term, mode: 'insensitive' } },
          { document: { contains: term, mode: 'insensitive' } },
          { phone: { contains: term, mode: 'insensitive' } },
          { email: { contains: term, mode: 'insensitive' } },
        ],
      },
      take: 30,
      orderBy: { name: 'asc' },
      select: { id: true, name: true, document: true, phone: true },
    });
    return this.customerCredit.enrichSearchRows(user.tenantSlug, rows);
  }

  @Get(':id/credit-summary')
  @Roles('admin', 'manager', 'seller', 'finance')
  creditSummary(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.customerCredit.getSummary(user.tenantSlug, id);
  }

  @Get(':id/credit-statement')
  @Roles('admin', 'manager', 'seller', 'finance')
  creditStatement(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Query('kind') kind?: string,
  ) {
    return this.customerCredit.getStatement(user.tenantSlug, id, kind ?? '');
  }

  @Get(':id/credit-adjustments')
  @Roles('admin', 'manager', 'seller', 'finance')
  creditAdjustments(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Query('kind') kind?: string,
  ) {
    return this.customerCredit.listAdjustments(user.tenantSlug, id, kind ?? '');
  }

  @Post(':id/credit-adjustments')
  @Roles('admin', 'manager', 'seller')
  applyCreditAdjustment(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body()
    body: {
      kind?: string;
      amount?: number | string;
      mode?: 'ADD' | 'SET';
    },
  ) {
    return this.customerCredit.applyAdjustment(user.tenantSlug, id, {
      kind: body.kind ?? '',
      amount: body.amount ?? 0,
      mode: body.mode === 'SET' ? 'SET' : 'ADD',
      userId: user.sub,
    });
  }

  @Get(':id')
  @Roles('admin', 'manager', 'seller', 'finance')
  async get(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    const db = await this.tenantPrisma.getClient(user.tenantSlug);
    return db.customer.findUniqueOrThrow({ where: { id } });
  }

  @Post()
  @Roles('admin', 'manager', 'seller')
  async create(@CurrentUser() user: JwtPayload, @Body() body: Record<string, unknown>) {
    await this.menuAccess.assertMenuAction(
      user.tenantSlug,
      user.sub,
      user.roles,
      'clients',
      'create',
      typeof body.managerPassword === 'string' ? body.managerPassword : undefined,
    );
    const db = await this.tenantPrisma.getClient(user.tenantSlug);
    const birthDate = parseBirthDate(body.birthDate);
    const place = await this.cities.canonicalize(db, {
      city: strOrNull(body.city),
      state: strOrNull(body.state),
      cityIbge: body.cityIbge == null || body.cityIbge === '' ? null : String(body.cityIbge),
    });
    return db.customer.create({
      data: {
        name: String(body.name ?? ''),
        document: normalizeDocument(body.document),
        ie: normalizeIe(body.ie),
        email: strOrNull(body.email),
        phone: strOrNull(body.phone),
        creditLimit: body.creditLimit != null ? String(body.creditLimit) : '0',
        requisitionLimit: body.requisitionLimit != null ? String(body.requisitionLimit) : '0',
        street: strOrNull(body.street),
        number: strOrNull(body.number),
        complement: strOrNull(body.complement),
        district: strOrNull(body.district),
        city: place.city,
        state: place.state,
        zip: body.zip ? String(body.zip).replace(/\D/g, '').slice(0, 8) || null : null,
        cityIbge: place.cityIbge,
        segment: strOrNull(body.segment),
        notes: strOrNull(body.notes),
        ...(birthDate !== undefined ? { birthDate } : {}),
      },
    });
  }

  @Patch(':id')
  @Roles('admin', 'manager', 'seller')
  async update(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() body: Record<string, unknown>,
  ) {
    await this.menuAccess.assertMenuAction(
      user.tenantSlug,
      user.sub,
      user.roles,
      'clients',
      'update',
      typeof body.managerPassword === 'string' ? body.managerPassword : undefined,
    );
    const db = await this.tenantPrisma.getClient(user.tenantSlug);
    const birthDate = parseBirthDate(body.birthDate);
    const current = await db.customer.findUnique({ where: { id } });
    const placeTouched =
      body.city !== undefined || body.state !== undefined || body.cityIbge !== undefined;
    const place = placeTouched
      ? await this.cities.canonicalize(db, {
          city: body.city !== undefined ? strOrNull(body.city) : current?.city ?? null,
          state: body.state !== undefined ? strOrNull(body.state) : current?.state ?? null,
          cityIbge:
            body.cityIbge !== undefined
              ? body.cityIbge == null || body.cityIbge === ''
                ? null
                : String(body.cityIbge)
              : current?.cityIbge ?? null,
        })
      : null;
    return db.customer.update({
      where: { id },
      data: {
        ...(body.name != null && { name: String(body.name) }),
        ...(body.document !== undefined && { document: normalizeDocument(body.document) }),
        ...(body.ie !== undefined && { ie: normalizeIe(body.ie) }),
        ...(body.email !== undefined && { email: strOrNull(body.email) }),
        ...(body.phone !== undefined && { phone: strOrNull(body.phone) }),
        ...(body.creditLimit != null && { creditLimit: String(body.creditLimit) }),
        ...(body.requisitionLimit != null && { requisitionLimit: String(body.requisitionLimit) }),
        ...(body.street !== undefined && { street: strOrNull(body.street) }),
        ...(body.number !== undefined && { number: strOrNull(body.number) }),
        ...(body.complement !== undefined && { complement: strOrNull(body.complement) }),
        ...(body.district !== undefined && { district: strOrNull(body.district) }),
        ...(place && { city: place.city, state: place.state, cityIbge: place.cityIbge }),
        ...(body.zip !== undefined && {
          zip: body.zip ? String(body.zip).replace(/\D/g, '').slice(0, 8) || null : null,
        }),
        ...(body.segment !== undefined && { segment: strOrNull(body.segment) }),
        ...(body.notes !== undefined && { notes: strOrNull(body.notes) }),
        ...(birthDate !== undefined && { birthDate }),
      },
    });
  }

  @Delete(':id')
  @Roles('admin', 'manager', 'seller')
  async remove(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() body?: { managerPassword?: string },
  ) {
    await this.menuAccess.assertMenuAction(
      user.tenantSlug,
      user.sub,
      user.roles,
      'clients',
      'delete',
      body?.managerPassword,
    );
    const db = await this.tenantPrisma.getClient(user.tenantSlug);
    const n = await db.sale.count({ where: { customerId: id } });
    if (n > 0) {
      throw new BadRequestException('Cliente possui vendas vinculadas');
    }
    const r = await db.accountReceivable.count({ where: { customerId: id } });
    if (r > 0) {
      throw new BadRequestException('Cliente possui títulos a receber');
    }
    await db.customer.delete({ where: { id } });
    return { ok: true };
  }
}
