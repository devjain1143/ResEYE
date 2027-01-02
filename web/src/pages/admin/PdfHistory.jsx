import React, { useState, useEffect } from 'react';
import { api } from '../../api';

export default function PdfHistory() {
  const [data, setData] = useState({ results: [], total: 0, page: 1, totalPages: 1 });
  const [range, setRange] = useState('all');
  const [source, setSource] = useState('all');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const fetchHistory = async (p = 1, r = range, s = source, qStr = search) => {
    setLoading(true);
    setError('');
    try {
      const q = new URLSearchParams();
      q.set('page', p);
      q.set('range', r);
      q.set('source', s);
      if (qStr.trim()) q.set('search', qStr.trim());

      const res = await api(`/admin/pdf-history?${q.toString()}`);
      if (res.success && res.data) {
        setData(res.data);
        setPage(p);
      }
    } catch (err) {
      setError(err.message || 'FAILED TO RETRIEVE PDF DOWNLOAD LEDGER');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchHistory(1, range, source, search);
  }, [range, source]);

  const handleFilterSubmit = (e) => {
    e.preventDefault();
    fetchHistory(1, range, source, search);
  };

  return (
    <div className="space-y-6">
      <div className="border border-white/20 p-4 bg-black">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-white/10 pb-3 mb-4">
          <div>
            <h2 className="text-xl font-bold tracking-widest">[ PDF DOWNLOAD LEDGER ]</h2>
            <p className="text-xs text-white/50 tracking-wider">
              ALL RESULT PDF DOWNLOADS ACROSS WEBSITE &amp; TELEGRAM BOT
            </p>
          </div>
          <div className="text-xs text-white/60">
            TOTAL DOWNLOADS: <strong className="text-white">{data.total || 0}</strong>
          </div>
        </div>

        <form onSubmit={handleFilterSubmit} className="flex flex-wrap items-center gap-3 text-xs">
          <div className="flex items-center space-x-2">
            <span className="text-white/50">TIME:</span>
            {['today', 'week', 'month', 'all'].map((r) => (
              <button
                type="button"
                key={r}
                onClick={() => setRange(r)}
                className={`px-3 py-1 border uppercase transition-colors ${
                  range === r
                    ? 'bg-white text-black font-bold border-white'
                    : 'border-white/20 text-white/70 hover:border-white/50'
                }`}
              >
                [{r}]
              </button>
            ))}
          </div>

          <div className="flex items-center space-x-2">
            <span className="text-white/50">SOURCE:</span>
            {['all', 'WEB', 'BOT'].map((s) => (
              <button
                type="button"
                key={s}
                onClick={() => setSource(s)}
                className={`px-3 py-1 border uppercase transition-colors ${
                  source === s
                    ? 'bg-white text-black font-bold border-white'
                    : 'border-white/20 text-white/70 hover:border-white/50'
                }`}
              >
                [{s}]
              </button>
            ))}
          </div>

          <div className="flex items-center space-x-2 flex-1 min-w-[220px]">
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter by user, scholar no, or name..."
              className="flex-1 bg-black border border-white/30 px-3 py-1 text-white focus:outline-none focus:border-white font-mono text-xs"
            />
            <button type="submit" className="btn-secondary px-3 py-1 text-xs">
              APPLY
            </button>
          </div>
        </form>
      </div>

      {error && (
        <div className="border border-white bg-white text-black px-4 py-2 text-xs font-bold">
          FAULT: {error}
        </div>
      )}

      <div className="border border-white/20 bg-black overflow-x-auto">
        <table className="w-full text-left border-collapse font-mono text-xs">
          <thead>
            <tr className="border-b border-white/20 text-white/50">
              <th className="p-3">TIME</th>
              <th className="p-3">SOURCE</th>
              <th className="p-3">OPERATOR / USER ID</th>
              <th className="p-3">SCHOLAR / SUBJECT</th>
              <th className="p-3">SEMESTER</th>
              <th className="p-3">GENERATED FILE</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr>
                <td colSpan={6} className="p-6 text-center text-white/50 animate-pulse">
                  [ RETRIEVING PDF TELEMETRY... ]
                </td>
              </tr>
            ) : data.results.length === 0 ? (
              <tr>
                <td colSpan={6} className="p-6 text-center text-white/40">
                  NO PDF DOWNLOADS RECORDED.
                </td>
              </tr>
            ) : (
              data.results.map((row) => {
                const name = row.operator_name || (row.source === 'BOT' ? (row.tg_first_name || 'Bot User') : (row.web_username || 'ResEYE User'));
                const badge = row.source === 'BOT'
                  ? (row.operator_identifier || (row.tg_username ? `@${row.tg_username}` : row.tg_user_id))
                  : (row.operator_scholar_no || row.operator_identifier || row.web_user_id);

                return (
                  <tr key={row.id} className="border-b border-white/10 hover:bg-white/5">
                    <td className="p-3 text-white/70 whitespace-nowrap">
                      {row.downloaded_at ? new Date(row.downloaded_at).toLocaleString() : '-'}
                    </td>
                    <td className="p-3">
                      <span className="px-1.5 py-0.5 border border-white/30 text-[10px]">
                        {row.source || 'WEB'}
                      </span>
                    </td>
                    <td className="p-3 text-white">
                      <span className="font-bold">{name}</span>
                      {badge && <span className="text-white/50 ml-1.5">({badge})</span>}
                    </td>
                    <td className="p-3">
                      <div className="text-white font-bold">{row.scholar_no}</div>
                      {row.student_name && (
                        <div className="text-white/50 text-[11px]">{row.student_name}</div>
                      )}
                    </td>
                    <td className="p-3 text-white/80">
                      Sem {row.semester} {row.status || ''}
                    </td>
                    <td className="p-3 text-white/60">{row.random_name}.pdf</td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      <div className="flex items-center justify-between text-xs font-mono">
        <button
          disabled={page <= 1 || loading}
          onClick={() => fetchHistory(page - 1)}
          className="btn-secondary px-3 py-1 disabled:opacity-30"
        >
          {'<<'} PREV
        </button>
        <span className="text-white/50">
          PAGE {page} / {data.totalPages || 1}
        </span>
        <button
          disabled={page >= (data.totalPages || 1) || loading}
          onClick={() => fetchHistory(page + 1)}
          className="btn-secondary px-3 py-1 disabled:opacity-30"
        >
          NEXT {'>>'}
        </button>
      </div>
    </div>
  );
}
