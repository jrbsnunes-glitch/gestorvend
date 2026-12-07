import { BadRequestException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { TenantProvisioningStatus } from '../generated/central-client';
import type { City, PrismaClient } from '../generated/tenant-client';
import { CentralPrismaService } from '../prisma/central-prisma.service';
import { TenantPrismaService } from '../prisma/tenant-prisma.service';
import { cityNameKey, lookupMunicipioIbge, validCityIbge, type IbgeCity } from './city-name';

const SEED: IbgeCity[] = [
  { name: 'Manaus', uf: 'AM', ibge: '1302603' },
  { name: 'Manacapuru', uf: 'AM', ibge: '1302504' },
];

const BACKFILL_ID = 'backfill';

type PartyRow = { id: string; city: string | null; state: string | null; cityIbge: string | null };

@Injectable()
export class CitiesService implements OnModuleInit {
  private readonly log = new Logger(CitiesService.name);

  constructor(
    private readonly tenantPrisma: TenantPrismaService,
    private readonly central: CentralPrismaService,
  ) {}

  onModuleInit(): void {
    void this.backfillAllTenants();
  }

  async list(db: PrismaClient, q?: string) {
    await this.ensureSeed(db);
    const term = q?.trim();
    return db.city.findMany({
      where: term
        ? {
            OR: [
              { name: { contains: term, mode: 'insensitive' } },
              { uf: { contains: term, mode: 'insensitive' } },
              { ibge: { contains: term } },
            ],
          }
        : undefined,
      orderBy: [{ uf: 'asc' }, { name: 'asc' }],
    });
  }

  async lookup(name: string, uf: string): Promise<IbgeCity> {
    const found = await lookupMunicipioIbge(name, uf);
    if (!found) {
      throw new BadRequestException('Município não encontrado no IBGE para esse nome e UF.');
    }
    return found;
  }

  async create(db: PrismaClient, name: string, uf: string): Promise<City> {
    const found = await this.lookup(name, uf);
    const saved = await this.saveCity(db, found);
    await this.relinkFromCatalog(db);
    return saved;
  }

  async update(db: PrismaClient, id: string, name: string, uf: string): Promise<City> {
    const current = await db.city.findUnique({ where: { id } });
    if (!current) throw new BadRequestException('Cidade não encontrada.');
    const found = await this.lookup(name, uf);
    const clash = await db.city.findUnique({ where: { ibge: found.ibge } });
    if (clash && clash.id !== id) {
      throw new BadRequestException('Essa cidade já está no cadastro.');
    }
    const saved = await db.city.update({
      where: { id },
      data: { name: found.name, nameKey: cityNameKey(found.name), uf: found.uf, ibge: found.ibge },
    });
    await this.relinkParties(db, [current, saved]);
    return saved;
  }

  async remove(db: PrismaClient, id: string): Promise<void> {
    const city = await db.city.findUnique({ where: { id } });
    if (!city) return;
    const [customers, suppliers] = await Promise.all([
      db.customer.count({ where: { cityIbge: city.ibge } }),
      db.supplier.count({ where: { cityIbge: city.ibge } }),
    ]);
    if (customers + suppliers > 0) {
      throw new BadRequestException('Cidade usada em clientes ou fornecedores.');
    }
    await db.city.delete({ where: { id } });
  }

  async canonicalize(
    db: PrismaClient,
    input: { city: string | null; state: string | null; cityIbge: string | null },
  ): Promise<{ city: string | null; state: string | null; cityIbge: string | null }> {
    await this.ensureSeed(db);
    const cityRaw = input.city?.trim() || '';
    const ufRaw = (input.state ?? '').trim().toUpperCase().slice(0, 2);
    const ibge = validCityIbge(input.cityIbge);
    if (!cityRaw && !ibge) {
      return { city: null, state: ufRaw || null, cityIbge: null };
    }
    if (ibge) {
      const byCode = await db.city.findUnique({ where: { ibge } });
      if (byCode && (!cityRaw || cityNameKey(cityRaw) === byCode.nameKey)) {
        return { city: byCode.name, state: byCode.uf, cityIbge: byCode.ibge };
      }
    }
    if (cityRaw && ufRaw) {
      const key = cityNameKey(cityRaw);
      const byName = await db.city.findUnique({ where: { nameKey_uf: { nameKey: key, uf: ufRaw } } });
      if (byName) return { city: byName.name, state: byName.uf, cityIbge: byName.ibge };
      const found = await lookupMunicipioIbge(cityRaw, ufRaw);
      if (found) {
        const saved = await this.saveCity(db, found);
        return { city: saved.name, state: saved.uf, cityIbge: saved.ibge };
      }
    }
    if (cityRaw && !ufRaw) {
      const matches = await db.city.findMany({ where: { nameKey: cityNameKey(cityRaw) } });
      if (matches.length === 1) {
        return { city: matches[0].name, state: matches[0].uf, cityIbge: matches[0].ibge };
      }
    }
    return { city: cityRaw || null, state: ufRaw || null, cityIbge: ibge || null };
  }

  private async backfillAllTenants(): Promise<void> {
    try {
      const tenants = await this.central.tenant.findMany({
        where: { provisioningStatus: TenantProvisioningStatus.READY },
        select: { slug: true },
      });
      for (const tenant of tenants) {
        try {
          const db = await this.tenantPrisma.getClient(tenant.slug);
          await this.backfillTenant(db, tenant.slug);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          this.log.warn(`Cidades não sincronizadas em ${tenant.slug}: ${message}`);
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.log.warn(`Varredura de cidades não iniciou: ${message}`);
    }
  }

  private async backfillTenant(db: PrismaClient, slug: string): Promise<void> {
    await this.ensureSeed(db);
    await this.relinkFromCatalog(db);
    const done = await db.citySyncState.findUnique({ where: { id: BACKFILL_ID } });
    if (done) return;
    await this.discoverMissing(db);
    await this.relinkFromCatalog(db);
    await db.citySyncState.create({ data: { id: BACKFILL_ID } });
    this.log.log(`Cidades de clientes e fornecedores completadas em ${slug}.`);
  }

  private async ensureSeed(db: PrismaClient): Promise<void> {
    for (const city of SEED) {
      await db.city.upsert({
        where: { ibge: city.ibge },
        create: { name: city.name, nameKey: cityNameKey(city.name), uf: city.uf, ibge: city.ibge },
        update: { name: city.name, nameKey: cityNameKey(city.name), uf: city.uf },
      });
    }
  }

  private async saveCity(db: PrismaClient, city: IbgeCity): Promise<City> {
    const nameKey = cityNameKey(city.name);
    const byIbge = await db.city.findUnique({ where: { ibge: city.ibge } });
    if (byIbge) {
      return db.city.update({
        where: { id: byIbge.id },
        data: { name: city.name, nameKey, uf: city.uf, ibge: city.ibge },
      });
    }
    const byName = await db.city.findUnique({ where: { nameKey_uf: { nameKey, uf: city.uf } } });
    if (byName) {
      return db.city.update({
        where: { id: byName.id },
        data: { name: city.name, nameKey, uf: city.uf, ibge: city.ibge },
      });
    }
    return db.city.create({ data: { name: city.name, nameKey, uf: city.uf, ibge: city.ibge } });
  }

  private matchCity(cities: City[], city: string | null, state: string | null): City | undefined {
    const key = cityNameKey(city ?? '');
    if (!key) return undefined;
    const uf = (state ?? '').trim().toUpperCase();
    if (uf) return cities.find((item) => item.nameKey === key && item.uf === uf);
    const sameName = cities.filter((item) => item.nameKey === key);
    return sameName.length === 1 ? sameName[0] : undefined;
  }

  private async relinkFromCatalog(db: PrismaClient): Promise<void> {
    const cities = await db.city.findMany();
    await this.relinkParties(db, cities);
  }

  private async relinkParties(db: PrismaClient, cities: City[]): Promise<void> {
    if (!cities.length) return;
    const [customers, suppliers] = await Promise.all([
      db.customer.findMany({
        where: { city: { not: null } },
        select: { id: true, city: true, state: true, cityIbge: true },
      }),
      db.supplier.findMany({
        where: { city: { not: null } },
        select: { id: true, city: true, state: true, cityIbge: true },
      }),
    ]);
    await this.applyMatches(db, 'customer', customers, cities);
    await this.applyMatches(db, 'supplier', suppliers, cities);
  }

  private async applyMatches(
    db: PrismaClient,
    kind: 'customer' | 'supplier',
    rows: PartyRow[],
    cities: City[],
  ): Promise<void> {
    const groups = new Map<string, { city: City; ids: string[] }>();
    for (const row of rows) {
      const chosen = this.matchCity(cities, row.city, row.state);
      if (!chosen) continue;
      if (row.city === chosen.name && (row.state ?? '').toUpperCase() === chosen.uf && row.cityIbge === chosen.ibge) {
        continue;
      }
      const bucket = groups.get(chosen.id) ?? { city: chosen, ids: [] };
      bucket.ids.push(row.id);
      groups.set(chosen.id, bucket);
    }
    for (const group of groups.values()) {
      const data = { city: group.city.name, state: group.city.uf, cityIbge: group.city.ibge };
      if (kind === 'customer') {
        await db.customer.updateMany({ where: { id: { in: group.ids } }, data });
      } else {
        await db.supplier.updateMany({ where: { id: { in: group.ids } }, data });
      }
    }
  }

  private async discoverMissing(db: PrismaClient): Promise<void> {
    const cities = await db.city.findMany();
    const [customers, suppliers] = await Promise.all([
      db.customer.findMany({
        where: { city: { not: null } },
        select: { city: true, state: true },
      }),
      db.supplier.findMany({
        where: { city: { not: null } },
        select: { city: true, state: true },
      }),
    ]);
    const pending = new Map<string, { name: string; uf: string }>();
    for (const row of [...customers, ...suppliers]) {
      const name = row.city?.trim() || '';
      const uf = (row.state ?? '').trim().toUpperCase();
      if (!name || !/^[A-Z]{2}$/.test(uf)) continue;
      if (this.matchCity(cities, name, uf)) continue;
      pending.set(`${cityNameKey(name)}|${uf}`, { name, uf });
    }
    for (const item of pending.values()) {
      const found = await lookupMunicipioIbge(item.name, item.uf);
      if (!found) continue;
      const saved = await this.saveCity(db, found);
      cities.push(saved);
    }
  }
}
