/** Número da NF-e/NFC-e (nNF) gravado na chave de acesso, posições 26–34. */

export function fiscalNoteParts(accessKey: string | null | undefined): {
  serie: number | null;
  nNF: number | null;
} {
  const digits = String(accessKey ?? '').replace(/\D/g, '');
  if (digits.length !== 44) return { serie: null, nNF: null };
  const serie = Number(digits.slice(22, 25));
  const nNF = Number(digits.slice(25, 34));
  return {
    serie: Number.isFinite(serie) ? serie : null,
    nNF: Number.isFinite(nNF) ? nNF : null,
  };
}

export function fiscalNoteKindLabel(kind: string | null | undefined): string {
  return kind === 'NF_E' ? 'NF-e' : 'NFC-e';
}

/** Ex.: "NF-e 34". Sem chave, traço. */
export function fiscalNoteNumberLabel(
  kind: string | null | undefined,
  accessKey: string | null | undefined,
  nNF?: number | null,
): string {
  const number = nNF ?? fiscalNoteParts(accessKey).nNF;
  if (number == null) return '—';
  return `${fiscalNoteKindLabel(kind)} ${number}`;
}
