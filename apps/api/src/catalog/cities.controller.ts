import { Body, Controller, Delete, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import { Roles } from '../auth/roles.decorator';
import { JwtPayload } from '../auth/strategies/jwt.strategy';
import { TenantPrismaService } from '../prisma/tenant-prisma.service';
import { CitiesService } from './cities.service';

@Controller('cities')
@UseGuards(JwtAuthGuard, RolesGuard)
export class CitiesController {
  constructor(
    private readonly tenantPrisma: TenantPrismaService,
    private readonly cities: CitiesService,
  ) {}

  @Get()
  @Roles('admin', 'manager', 'seller', 'finance')
  async list(@CurrentUser() user: JwtPayload, @Query('q') q?: string) {
    const db = await this.tenantPrisma.getClient(user.tenantSlug);
    return this.cities.list(db, q);
  }

  @Get('ibge')
  @Roles('admin', 'manager', 'seller', 'finance')
  lookup(@Query('name') name?: string, @Query('uf') uf?: string) {
    return this.cities.lookup(String(name ?? ''), String(uf ?? ''));
  }

  @Post()
  @Roles('admin', 'manager')
  async create(@CurrentUser() user: JwtPayload, @Body() body: { name?: string; uf?: string }) {
    const db = await this.tenantPrisma.getClient(user.tenantSlug);
    return this.cities.create(db, String(body.name ?? ''), String(body.uf ?? ''));
  }

  @Patch(':id')
  @Roles('admin', 'manager')
  async update(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() body: { name?: string; uf?: string },
  ) {
    const db = await this.tenantPrisma.getClient(user.tenantSlug);
    return this.cities.update(db, id, String(body.name ?? ''), String(body.uf ?? ''));
  }

  @Delete(':id')
  @Roles('admin', 'manager')
  async remove(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    const db = await this.tenantPrisma.getClient(user.tenantSlug);
    await this.cities.remove(db, id);
    return { ok: true };
  }
}
