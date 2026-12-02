import React, { useState, useEffect } from 'react';
import { api } from '../../api';

const EMPTY_FORM = {
  scholarNo: '',
  fakeName: '',
  degree: '',
  specialization: '',
  cpiFinal: '',
  note: '',
  spi_sem_1: '', result_sem_1: '',
  spi_sem_2: '', result_sem_2: '',
  spi_sem_3: '', result_sem_3: '',
  spi_sem_4: '', result_sem_4: '',
  spi_sem_5: '', result_sem_5: '',
  spi_sem_6: '', result_sem_6: '',
  spi_sem_7: '', result_sem_7: '',
  spi_sem_8: '', result_sem_8: '',
};

export default function IllusionEntries() {
  const [entries, setEntries] = useState([]);
  const [botUsers, setBotUsers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [form, setForm] = useState(EMPTY_FORM);
  const [realPreview, setRealPreview] = useState(null);
  const [botUserId, setBotUserId] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [lookupLoading, setLookupLoading] = useState(false);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');

  const fetchAll = async () => {
    setLoading(true);
    try {
      const res = await api('/admin/illusion');
      setEntries(res.data?.entries || []);
      setBotUsers(res.data?.botUsers || []);
    } catch (e) {
      setErr(e.message || 'FAILED TO LOAD ILLUSION REGISTRY');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchAll();
  }, []);

  const handleLoadReal = async () => {
    const cleanNo = form.scholarNo.trim().toUpperCase();
    if (!cleanNo) return;
    setLookupLoading(true);
    setErr('');
    setMsg('');
    try {
      const res = await api(`/admin/illusion/lookup/${encodeURIComponent(cleanNo)}`);
      const real = res.data?.student;
      const existing = res.data?.illusionEntry;

      if (!real && !existing) {
        setRealPreview(null);
        setErr(`NO STUDENT RECORD FOUND FOR ${cleanNo}. YOU CAN STILL DEFINE A CUSTOM ENTRY.`);
        return;
      }

      setRealPreview(real || null);
      const next = {
        ...EMPTY_FORM,
        scholarNo: cleanNo,
        fakeName: existing?.fake_name || '',
        degree: existing?.degree || '',
        specialization: existing?.specialization || '',
        cpiFinal: existing?.cpi_final !== null && existing?.cpi_final !== undefined ? String(existing.cpi_final) : '',
        note: existing?.note || ''
      };

      for (let i = 1; i <= 8; i++) {
        const spi = existing?.[`spi_sem_${i}`];
        const r = existing?.[`result_sem_${i}`];
        next[`spi_sem_${i}`] = spi !== null && spi !== undefined ? String(spi) : '';
        next[`result_sem_${i}`] = r || '';
      }

      setForm(next);
      setMsg(
        existing
          ? `LOADED EXISTING ILLUSION OVERRIDES FOR ${cleanNo}. BLANK FIELDS KEEP ORIGINAL DATA.`
          : `LOADED REAL RECORD REFERENCE FOR ${cleanNo}. ENTER ONLY THE FIELDS YOU WANT TO CHANGE.`
      );
    } catch (e) {
      setErr(e.message || 'LOOKUP FAILED');
    } finally {
      setLookupLoading(false);
    }
  };

  const handleSave = async (e) => {
    e.preventDefault();
    if (!form.scholarNo.trim()) return;
    setSubmitting(true);
    setErr('');
    setMsg('');
    try {
      const res = await api('/admin/illusion', {
        method: 'POST',
        body: form
      });
      setMsg(res.message || 'ILLUSION ENTRY SAVED.');
      setForm(EMPTY_FORM);
      setRealPreview(null);
      fetchAll();
    } catch (e) {
      setErr(e.message || 'FAILED TO SAVE ILLUSION ENTRY');
    } finally {
      setSubmitting(false);
    }
  };

  const handleEdit = (entry) => {
    const next = {
      ...EMPTY_FORM,
      scholarNo: entry.scholar_no || '',
      fakeName: entry.fake_name || '',
      degree: entry.degree || '',
      specialization: entry.specialization || '',
      cpiFinal: entry.cpi_final !== null && entry.cpi_final !== undefined ? String(entry.cpi_final) : '',
      note: entry.note || ''
    };
    for (let i = 1; i <= 8; i++) {
      const spi = entry[`spi_sem_${i}`];
      const r = entry[`result_sem_${i}`];
      next[`spi_sem_${i}`] = spi !== null && spi !== undefined ? String(spi) : '';
      next[`result_sem_${i}`] = r || '';
    }
    setForm(next);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleDelete = async (scholarNo) => {
    if (!window.confirm(`DELETE ILLUSION ENTRY FOR ${scholarNo}?`)) return;
    setErr('');
    setMsg('');
    try {
      const res = await api(`/admin/illusion/${encodeURIComponent(scholarNo)}`, { method: 'DELETE' });
      setMsg(res.message || 'ENTRY REMOVED.');
      fetchAll();
    } catch (e) {
      setErr(e.message || 'DELETE FAILED');
    }
  };

  const handleAddBotUser = async (e) => {
    e.preventDefault();
    if (!botUserId.trim()) return;
    setErr('');
    setMsg('');
    try {
      const res = await api('/admin/illusion/bot-users', {
        method: 'POST',
        body: { userId: botUserId.trim() }
      });
      setMsg(res.message || 'BOT USER MARKED AS ILLUSIONED.');
      setBotUserId('');
      fetchAll();
    } catch (e) {
      setErr(e.message || 'FAILED TO ADD BOT USER');
    }
  };

  const handleRemoveBotUser = async (uid) => {
    setErr('');
    setMsg('');
    try {
      const res = await api(`/admin/illusion/bot-users/${encodeURIComponent(uid)}`, { method: 'DELETE' });
      setMsg(res.message || 'BOT USER REMOVED.');
      fetchAll();
    } catch (e) {
      setErr(e.message || 'FAILED TO REMOVE BOT USER');
    }
  };

  return (
    <div className="space-y-6 font-terminal">
      {/* Header */}
      <div className="border border-white/20 p-4 bg-black flex flex-wrap justify-between items-center gap-3">
        <div>
          <h2 className="text-xl font-bold tracking-widest">[ ILLUSION MATRIX // RAM CACHE ]</h2>
          <p className="text-xs text-white/50 tracking-wider">
            DEFINE ADMIN-DECIDED RESULTS SERVED IN-MEMORY TO ILLUSIONED OPERATORS
          </p>
        </div>
        <div className="text-xs font-mono text-white/60">
          ACTIVE ENTRIES IN RAM: <strong className="text-white">{entries.length}</strong> | BOT TARGETS:{' '}
          <strong className="text-white">{botUsers.length}</strong>
        </div>
      </div>

      {msg && (
        <div className="border border-white/40 p-3 bg-black text-xs text-white flex justify-between">
          <span>[ OK ] {msg}</span>
          <button onClick={() => setMsg('')} className="underline text-white/60">[ CLOSE ]</button>
        </div>
      )}

      {err && (
        <div className="border border-red-400/50 p-3 bg-black text-xs text-red-300 flex justify-between">
          <span>[ ERR ] {err}</span>
          <button onClick={() => setErr('')} className="underline text-white/60">[ CLOSE ]</button>
        </div>
      )}

      {/* Upsert Illusion Entry Form */}
      <form onSubmit={handleSave} className="border border-white/25 p-4 bg-black space-y-4">
        <div className="text-sm font-bold tracking-widest border-b border-white/15 pb-2">
          [ CONFIGURE ILLUSION ENTRY ]
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs font-mono">
          <div className="flex gap-2 md:col-span-2">
            <input
              type="text"
              required
              placeholder="SCHOLAR NO (E.G. 25U020130)"
              value={form.scholarNo}
              onChange={(e) => setForm({ ...form, scholarNo: e.target.value.toUpperCase() })}
              className="flex-1 bg-black border border-white/30 px-3 py-2 text-white focus:outline-none focus:border-white"
            />
            <button
              type="button"
              onClick={handleLoadReal}
              disabled={lookupLoading || !form.scholarNo.trim()}
              className="border border-white/40 px-3 py-2 hover:bg-white hover:text-black font-bold disabled:opacity-30"
            >
              {lookupLoading ? '[ LOADING... ]' : '[ LOAD REAL DATA ]'}
            </button>
          </div>
          <input
            type="text"
            placeholder={realPreview?.cpi_final !== null && realPreview?.cpi_final !== undefined ? `CPI (REAL: ${realPreview.cpi_final})` : 'CPI FINAL (BLANK = KEEP REAL)'}
            value={form.cpiFinal}
            onChange={(e) => setForm({ ...form, cpiFinal: e.target.value })}
            className="bg-black border border-white/30 px-3 py-2 text-white focus:outline-none focus:border-white"
          />
          <input
            type="text"
            placeholder={realPreview?.name ? `FAKE NAME (REAL: ${realPreview.name})` : 'FAKE NAME (BLANK = KEEP REAL)'}
            value={form.fakeName}
            onChange={(e) => setForm({ ...form, fakeName: e.target.value })}
            className="bg-black border border-white/30 px-3 py-2 text-white focus:outline-none focus:border-white"
          />
          <input
            type="text"
            placeholder={realPreview?.degree ? `DEGREE (REAL: ${realPreview.degree})` : 'DEGREE (BLANK = KEEP REAL)'}
            value={form.degree}
            onChange={(e) => setForm({ ...form, degree: e.target.value })}
            className="bg-black border border-white/30 px-3 py-2 text-white focus:outline-none focus:border-white"
          />
          <input
            type="text"
            placeholder={realPreview?.specialization ? `BRANCH (REAL: ${realPreview.specialization})` : 'SPECIALIZATION (BLANK = KEEP REAL)'}
            value={form.specialization}
            onChange={(e) => setForm({ ...form, specialization: e.target.value })}
            className="bg-black border border-white/30 px-3 py-2 text-white focus:outline-none focus:border-white"
          />
        </div>

        {/* Semester overrides */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs font-mono">
          {[1, 2, 3, 4, 5, 6, 7, 8].map((sem) => (
            <div key={sem} className="border border-white/15 p-2 space-y-1.5">
              <div className="text-white/50 text-[11px] font-bold">SEMESTER {sem}</div>
              <input
                type="text"
                placeholder={realPreview?.[`spi_sem_${sem}`] !== null && realPreview?.[`spi_sem_${sem}`] !== undefined ? `SPI (REAL: ${realPreview[`spi_sem_${sem}`]})` : `SEM ${sem} SPI`}
                value={form[`spi_sem_${sem}`]}
                onChange={(e) => setForm({ ...form, [`spi_sem_${sem}`]: e.target.value })}
                className="w-full bg-black border border-white/25 px-2 py-1 text-white focus:outline-none focus:border-white"
              />
              <input
                type="text"
                placeholder={realPreview?.[`result_sem_${sem}`] ? `RES (REAL: ${realPreview[`result_sem_${sem}`]})` : `SEM ${sem} RESULT`}
                value={form[`result_sem_${sem}`]}
                onChange={(e) => setForm({ ...form, [`result_sem_${sem}`]: e.target.value })}
                className="w-full bg-black border border-white/25 px-2 py-1 text-white focus:outline-none focus:border-white"
              />
            </div>
          ))}
        </div>

        <div className="flex flex-wrap gap-3 items-center text-xs font-mono">
          <input
            type="text"
            placeholder="ADMIN NOTE (OPTIONAL)"
            value={form.note}
            onChange={(e) => setForm({ ...form, note: e.target.value })}
            className="flex-1 min-w-[220px] bg-black border border-white/30 px-3 py-2 text-white focus:outline-none focus:border-white"
          />
          <button
            type="button"
            onClick={() => setForm(EMPTY_FORM)}
            className="border border-white/30 px-4 py-2 text-white/70 hover:border-white"
          >
            [ CLEAR ]
          </button>
          <button
            type="submit"
            disabled={submitting}
            className="border border-white bg-white text-black px-5 py-2 font-bold hover:bg-white/80 disabled:opacity-40"
          >
            {submitting ? '[ SAVING... ]' : '[ SAVE ILLUSION ENTRY ]'}
          </button>
        </div>
      </form>

      {/* Active Illusion Entries */}
      <div className="border border-white/25 bg-black">
        <div className="p-3 border-b border-white/15 text-xs font-bold tracking-widest text-white/70">
          ACTIVE ILLUSION ENTRIES ({entries.length})
        </div>
        {loading ? (
          <div className="p-6 text-center text-xs text-white/40 animate-pulse">-- LOADING RAM CACHE... --</div>
        ) : entries.length === 0 ? (
          <div className="p-6 text-center text-xs text-white/40">[ NO ILLUSION ENTRIES CONFIGURED ]</div>
        ) : (
          <div className="divide-y divide-white/10">
            {entries.map((entry) => (
              <div key={entry.scholar_no} className="p-3 flex flex-wrap items-center justify-between gap-3 text-xs font-mono">
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <span className="font-bold text-white">{entry.scholar_no}</span>
                    {entry.fake_name && <span className="text-purple-300">→ {entry.fake_name}</span>}
                    {entry.cpi_final !== null && entry.cpi_final !== undefined && (
                      <span className="border border-white/25 px-1.5 py-0.5 text-[11px]">CPI: {entry.cpi_final}</span>
                    )}
                  </div>
                  <div className="text-[11px] text-white/50">
                    {[entry.degree, entry.specialization].filter(Boolean).join(' // ') || 'Keep real degree/branch'}
                    {entry.note ? ` — NOTE: ${entry.note}` : ''}
                  </div>
                </div>
                <div className="flex gap-2">
                  <button
                    onClick={() => handleEdit(entry)}
                    className="border border-white/30 px-3 py-1 hover:border-white text-white/80"
                  >
                    [ EDIT ]
                  </button>
                  <button
                    onClick={() => handleDelete(entry.scholar_no)}
                    className="border border-red-400/40 px-3 py-1 hover:bg-red-500/20 text-red-300"
                  >
                    [ DELETE ]
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Telegram Bot Illusioned User IDs */}
      <div className="border border-white/25 p-4 bg-black space-y-3">
        <div className="text-xs font-bold tracking-widest text-white/70">
          TELEGRAM BOT ILLUSIONED USER IDS ({botUsers.length})
        </div>
        <form onSubmit={handleAddBotUser} className="flex gap-2 text-xs font-mono">
          <input
            type="text"
            placeholder="TELEGRAM USER ID (NUMERIC)"
            value={botUserId}
            onChange={(e) => setBotUserId(e.target.value)}
            className="flex-1 bg-black border border-white/30 px-3 py-1.5 text-white focus:outline-none focus:border-white"
          />
          <button
            type="submit"
            className="border border-white px-4 py-1.5 font-bold hover:bg-white hover:text-black"
          >
            [ ADD BOT TARGET ]
          </button>
        </form>
        {botUsers.length > 0 && (
          <div className="flex flex-wrap gap-2 text-xs font-mono">
            {botUsers.map((uid) => (
              <span key={uid} className="border border-purple-400/50 bg-purple-950/30 px-2 py-1 flex items-center gap-2">
                <span>{uid}</span>
                <button
                  type="button"
                  onClick={() => handleRemoveBotUser(uid)}
                  className="text-red-300 hover:text-white"
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
