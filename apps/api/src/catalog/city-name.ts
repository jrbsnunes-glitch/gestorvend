const LOOKUP_UA = 'GestorVend/1.0';

export type IbgeCity = { name: string; uf: string; ibge: string };

export function cityNameKey(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function validCityIbge(raw: string | null | undefined): string {
  const digits = String(raw ?? '').replace(/\D/g, '');
  if (digits.length !== 7 || digits === '0000000') return '';
  return digits;
}

/** Consulta o município na tabela do IBGE a partir do nome e da sigla da UF. */
export async function lookupMunicipioIbge(name: string, uf: string): Promise<IbgeCity | null> {
  const ufCode = uf.trim().toUpperCase();
  const key = cityNameKey(name);
  if (!key || !/^[A-Z]{2}$/.test(ufCode)) return null;
  let res: Response;
  try {
    res = await fetch(
      `https://servicodados.ibge.gov.br/api/v1/localidades/estados/${ufCode}/municipios`,
      { headers: { Accept: 'application/json', 'User-Agent': LOOKUP_UA } },
    );
  } catch {
    throw new Error('Não foi possível consultar o IBGE.');
  }
  if (!res.ok) throw new Error('Não foi possível consultar o IBGE.');
  const list = (await res.json()) as Array<{ id: number; nome: string }>;
  const exact = list.find((item) => cityNameKey(item.nome) === key);
  if (!exact) return null;
  return { name: exact.nome, uf: ufCode, ibge: String(exact.id).padStart(7, '0') };
}
