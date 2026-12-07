import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { CrudToolbar } from '../components/CrudToolbar';
import { FormModalBackdrop } from '../components/FormModalBackdrop';
import { api } from '../lib/api';

type City = {
  id: string;
  name: string;
  uf: string;
  ibge: string;
};

export function CitiesPage() {
  const qc = useQueryClient();
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<City | null>(null);
  const [name, setName] = useState('');
  const [uf, setUf] = useState('AM');
  const [ibge, setIbge] = useState('');
  const [err, setErr] = useState<string | null>(null);

  const list = useQuery({
    queryKey: ['cities', q],
    queryFn: () => api<City[]>(`/cities${q.trim() ? `?q=${encodeURIComponent(q.trim())}` : ''}`),
  });

  function reset(city?: City | null) {
    setEditing(city ?? null);
    setName(city?.name ?? '');
    setUf(city?.uf ?? 'AM');
    setIbge(city?.ibge ?? '');
    setErr(null);
  }

  async function buscarIbge() {
    setErr(null);
    if (!name.trim() || uf.trim().length !== 2) {
      setErr('Informe o nome da cidade e a sigla da UF.');
      return;
    }
    try {
      const found = await api<City>(
        `/cities/ibge?name=${encodeURIComponent(name.trim())}&uf=${encodeURIComponent(uf.trim())}`,
      );
      setName(found.name);
      setUf(found.uf);
      setIbge(found.ibge);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Falha ao consultar o IBGE.');
    }
  }

  const save = useMutation({
    mutationFn: () =>
      editing
        ? api<City>(`/cities/${editing.id}`, { method: 'PATCH', json: { name, uf } })
        : api<City>('/cities', { method: 'POST', json: { name, uf } }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['cities'] });
      setOpen(false);
      reset(null);
    },
    onError: (e: Error) => setErr(e.message),
  });

  const remove = useMutation({
    mutationFn: (id: string) => api(`/cities/${id}`, { method: 'DELETE' }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['cities'] }),
    onError: (e: Error) => window.alert(e.message),
  });

  return (
    <div>
      <p className="page-desc">
        Municípios usados no cadastro de clientes e fornecedores. Manaus e Manacapuru já entram
        na lista. Ao atualizar o sistema, os cadastros com o mesmo nome e a mesma UF recebem o
        código IBGE daqui.
      </p>
      <CrudToolbar
        leadingPrimary={
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Pesquisar cidade, UF ou IBGE"
            aria-label="Pesquisar cidades"
          />
        }
        onInclude={() => {
          reset(null);
          setOpen(true);
        }}
        onPrint={() => window.print()}
        onReports={() => window.print()}
      />
      <div className="table-wrap">
      <table className="data-table">
        <thead>
          <tr>
            <th>Cidade</th>
            <th>UF</th>
            <th>IBGE</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {(list.data ?? []).map((city) => (
            <tr key={city.id}>
              <td>{city.name}</td>
              <td>{city.uf}</td>
              <td>{city.ibge}</td>
              <td>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => {
                    reset(city);
                    setOpen(true);
                  }}
                >
                  Alterar
                </button>{' '}
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => {
                    if (window.confirm(`Excluir ${city.name}?`)) remove.mutate(city.id);
                  }}
                >
                  Excluir
                </button>
              </td>
            </tr>
          ))}
          {list.data && list.data.length === 0 && (
            <tr>
              <td colSpan={4}>Nenhuma cidade encontrada.</td>
            </tr>
          )}
        </tbody>
      </table>
      </div>

      {open && (
        <FormModalBackdrop className="modal-backdrop--cadastro" onClose={() => setOpen(false)}>
          <div className="modal form-cadastro-modal form-cadastro-modal--md" role="dialog">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              save.mutate();
            }}
          >
            <h2>{editing ? 'Alterar cidade' : 'Nova cidade'}</h2>
            <div className="form-row">
              <div className="field">
                <label htmlFor="city-name">Nome</label>
                <input id="city-name" value={name} onChange={(e) => setName(e.target.value)} required />
              </div>
              <div className="field" style={{ flex: '0 0 5rem' }}>
                <label htmlFor="city-uf">UF</label>
                <input
                  id="city-uf"
                  value={uf}
                  maxLength={2}
                  onChange={(e) => setUf(e.target.value.toUpperCase().slice(0, 2))}
                  required
                />
              </div>
            </div>
            <div className="form-row" style={{ alignItems: 'flex-end' }}>
              <div className="field">
                <label htmlFor="city-ibge">Código IBGE</label>
                <input id="city-ibge" value={ibge} readOnly placeholder="Preenchido pela consulta" />
              </div>
              <button type="button" className="btn btn-secondary" onClick={() => void buscarIbge()}>
                Buscar código IBGE
              </button>
            </div>
            {err && <div className="alert alert-error">{err}</div>}
            <div className="form-row">
              <button type="submit" className="btn" disabled={save.isPending}>
                {save.isPending ? 'Salvando…' : 'Salvar'}
              </button>
              <button type="button" className="btn btn-secondary" onClick={() => setOpen(false)}>
                Cancelar
              </button>
            </div>
          </form>
          </div>
        </FormModalBackdrop>
      )}
    </div>
  );
}
