import React, { useState, useEffect } from 'react';
import { api, apiDownload } from '../api';
import Mark from '../marks/Mark';

// Section 9.4: Student subject file - NOT a card
// Torn paper strip behind name, ledger rows with dotted leaders, CPI with glow
// Admin: redaction peel for registration data

function getTornClass(id) {
  // Pick torn variant based on hash of scholar number
  const hash = (id || '').split('').reduce((a, c) => a + c.charCodeAt(0), 0);
  const variants = ['torn', 'torn-v2', 'torn-v3', 'torn-v4'];
  return variants[hash % variants.length];
}

export default function StudentCard({ student, isAdmin = false, onTrackUpdated, onPinUpdated }) {
  const [showReg, setShowReg] = useState(true);
  const [tracking, setTracking] = useState(false);
  const [trackMsg, setTrackMsg] = useState('');
  const [peeling, setPeeling] = useState(false);
  const [pinned, setPinned] = useState(Boolean(student.isPinned));
  const [pinLoading, setPinLoading] = useState(false);
  const [pinMsg, setPinMsg] = useState('');
  const [availableSemesters, setAvailableSemesters] = useState([]);
  const [pdfQuota, setPdfQuota] = useState(null);
  const [pdfLoadingSem, setPdfLoadingSem] = useState(null);
  const [pdfStatus, setPdfStatus] = useState(null); // { type: 'ok' | 'err', text: string, fileName?: string }

  useEffect(() => {
    let active = true;
    if (!student?.scholarNo) return;
    setAvailableSemesters([]);
    setPdfStatus(null);
    api(`/pdfs/availability/${encodeURIComponent(student.scholarNo)}`)
      .then((res) => {
        if (!active || !res?.data) return;
        setAvailableSemesters(res.data.availableSemesters || []);
        setPdfQuota(res.data.quota || null);
      })
      .catch(() => {});
    return () => { active = false; };
  }, [student?.scholarNo]);

  const handleDownloadPdf = async (semNum) => {
    setPdfLoadingSem(semNum);
    setPdfStatus(null);
    try {
      const reqRes = await api('/pdfs/request', {
        method: 'POST',
        body: { scholarNo: student.scholarNo, semester: semNum },
      });
      const { token, fileName, quota } = reqRes.data;
      if (quota) setPdfQuota(quota);
      setPdfStatus({
        type: 'ok',
        text: `SEM ${semNum} FILE GENERATED: ${fileName}`,
        fileName,
      });

      const { blob } = await apiDownload(`/pdfs/download/${encodeURIComponent(token)}`);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);

      // Refresh quota after download
      const qRes = await api('/pdfs/quota').catch(() => null);
      if (qRes?.data) setPdfQuota(qRes.data);
    } catch (err) {
      setPdfStatus({ type: 'err', text: `FAULT: ${err.message || 'PDF download failed.'}` });
    } finally {
      setPdfLoadingSem(null);
    }
  };

  if (!student) return null;

  const handleTogglePin = async () => {
    setPinLoading(true);
    setPinMsg('');
    try {
      if (pinned) {
        await api(`/favorites/${encodeURIComponent(student.scholarNo)}`, { method: 'DELETE' });
        setPinned(false);
        setPinMsg('EJECTED FROM CH 02');
        if (onPinUpdated) onPinUpdated(student.scholarNo, false);
      } else {
        await api('/favorites', {
          method: 'POST',
          body: { scholarNo: student.scholarNo }
        });
        setPinned(true);
        setPinMsg('RETAINED IN CH 02');
        if (onPinUpdated) onPinUpdated(student.scholarNo, true);
      }
    } catch (err) {
      setPinMsg(`FAULT: ${err.message}`);
    } finally {
      setPinLoading(false);
    }
  };

  const handleTrackScholar = async () => {
    setTracking(true);
    setTrackMsg('');
    try {
      await api('/admin/special', {
        method: 'POST',
        body: { scholarNo: student.scholarNo, note: 'Tracked from student card' }
      });
      setTrackMsg('[ TRACKING ACTIVE ]');
      if (onTrackUpdated) onTrackUpdated();
    } catch (err) {
      setTrackMsg(`FAULT: ${err.message}`);
    } finally {
      setTracking(false);
    }
  };

  const handleRevealReg = () => {
    if (!showReg) {
      setPeeling(true);
      setTimeout(() => {
        setShowReg(true);
        setPeeling(false);
      }, 400);
    } else {
      setShowReg(false);
    }
  };

  const parseFailedSubjects = (res) => {
    if (!res || typeof res !== 'string') return [];
    const clean = res.replace(/\r?\n|\r/g, ' ').trim();
    const match = clean.match(/Fail\s+in\s*\((.*?)\)/i);
    if (match && match[1]) {
      return match[1].split(',').map(s => s.trim()).filter(Boolean);
    }
    if (clean.toUpperCase().includes('FAIL')) {
      return [clean];
    }
    return [];
  };

  const getStatusLabel = (res, failedSubjects = []) => {
    const r = (res || '').toUpperCase();
    if (r.includes('PASS')) return '[ PASS ]';
    if (r.includes('FAIL')) {
      const fails = failedSubjects.length > 0 ? failedSubjects : parseFailedSubjects(res);
      if (fails.length === 1) return `[ FAIL: ${fails[0]} ]`;
      if (fails.length > 1) return `[ FAIL: ${fails.length} SUBJECTS ]`;
      return '[ FAIL ]';
    }
    if (r.includes('WH') || r.includes('WITHHELD')) return '[ WH / WITHHELD ]';
    return 'NO SIGNAL';
  };

  const getStatusStyle = (res) => {
    const r = (res || '').toUpperCase();
    if (r.includes('FAIL') || r.includes('WH') || r.includes('WITHHELD')) {
      return { background: '#fff', color: '#000', padding: '0 4px', fontWeight: 'bold' };
    }
    if (r.includes('PASS')) return { color: 'var(--bone-80)' };
    return { color: 'var(--bone-35)' };
  };

  return (
    <div className="my-6 relative">
      {/* Stick figure mark */}
      <div className="absolute -left-2 -top-1" style={{ opacity: 0.6 }}>
        <Mark name="figure" />
      </div>

      {/* Torn paper strip behind name */}
      <div
        className={getTornClass(student.scholarNo)}
        style={{
          padding: '16px 24px 12px 40px',
          transform: 'rotate(-1deg)',
          marginBottom: '-8px',
          position: 'relative',
          zIndex: 1,
        }}
      >
        <div className="font-terminal text-xs tracking-widest" style={{ color: 'var(--bone-35)' }}>
          SUBJECT FILE // {student.scholarNo}
        </div>
      </div>

      {/* Main content - directly on black */}
      <div className="pl-10 pr-4 py-4" style={{ position: 'relative', zIndex: 2 }}>
        {/* Name with glitch */}
        <h2
          className="glitch font-terminal font-bold tracking-wider mb-1"
          data-text={student.name}
          style={{ fontSize: '48px', lineHeight: 1.1 }}
        >
          {student.name}
        </h2>

        {/* Scholar number */}
        <div className="font-terminal text-sm tracking-wider mb-4" style={{ color: 'var(--bone-60)' }}>
          SCHOLAR NO: {student.scholarNo}
          <span className="ml-4">{student.degree || 'B.Tech'} // {student.branch || 'N/A'}</span>
        </div>

        {/* CPI with glow */}
        <div className="mb-6">
          <div className="font-terminal text-xs tracking-widest" style={{ color: 'var(--bone-35)' }}>
            CUMULATIVE PERFORMANCE INDEX
          </div>
          <div className="font-terminal font-bold cpi-glow" style={{ fontSize: '82px', lineHeight: 1 }}>
            {student.cpi !== null && student.cpi !== undefined ? Number(student.cpi).toFixed(2) : 'N/A'}
          </div>
        </div>

        {/* Operator Actions Bar */}
        <div className="mb-6 flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={handleTogglePin}
            disabled={pinLoading}
            className={`font-mono text-xs px-3 py-1.5 border transition-all ${
              pinned
                ? 'border-white bg-white text-black font-bold'
                : 'border-white/40 hover:border-white text-white hover:bg-white/10'
            }`}
          >
            {pinLoading
              ? '[ TRANSMITTING... ]'
              : pinned
              ? '[ * PINNED IN CH 02 ]'
              : '[ + PIN TAPE TO CH 02 ]'}
          </button>

          {isAdmin && (
            <button
              onClick={handleTrackScholar}
              disabled={tracking}
              className="btn-secondary text-xs"
            >
              {tracking ? 'TRANSMITTING...' : '> TRACK THIS SUBJECT'}
            </button>
          )}

          {pinMsg && (
            <span className="font-typewriter text-xs text-white/70">
              // {pinMsg}
            </span>
          )}
          {trackMsg && (
            <span className="font-typewriter text-xs text-white/70">
              // {trackMsg}
            </span>
          )}
        </div>

        {/* Zigzag divider */}
        <div className="my-4" style={{ opacity: 0.3 }}>
          <Mark name="zigzag" />
        </div>

        {/* Semester performance ledger - section 9.4 */}
        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          <div className="font-terminal text-xs tracking-widest" style={{ color: 'var(--bone-35)' }} data-corruptible>
            SEMESTER PERFORMANCE LEDGER
          </div>
          {pdfQuota && (
            <div className="font-mono text-[11px] tracking-wider" style={{ color: 'var(--bone-60)' }}>
              DAILY PDF QUOTA: {pdfQuota.remaining} / {pdfQuota.limit} REMAINING
            </div>
          )}
        </div>

        {pdfStatus && (
          <div
            className={`mb-3 px-3 py-2 font-mono text-xs border ${
              pdfStatus.type === 'err'
                ? 'border-white bg-white text-black font-bold'
                : 'border-white/40 bg-white/5 text-white'
            }`}
          >
            {pdfStatus.text}
          </div>
        )}

        <div className="space-y-1">
          {Array.from({ length: 8 }, (_, idx) => {
            const semNum = idx + 1;
            const semData = student.semesters?.find((s) => s.sem === semNum);
            const spi = semData && semData.spi !== null && semData.spi !== undefined
              ? Number(semData.spi).toFixed(2)
              : '--';
            const failedSubjects = semData ? (semData.failedSubjects || parseFailedSubjects(semData.result)) : [];
            const status = semData ? getStatusLabel(semData.result, failedSubjects) : 'NO SIGNAL';
            const statusStyle = semData ? getStatusStyle(semData.result) : { color: 'var(--bone-35)' };
            const hasPdf = availableSemesters.includes(semNum);
            const isDownloading = pdfLoadingSem === semNum;

            return (
              <div key={semNum} className="py-0.5">
                <div className="ledger-row font-typewriter" style={{ fontSize: '18px' }}>
                  <span className="font-terminal" style={{ width: '60px', display: 'inline-block', flexShrink: 0 }}>
                    SEM {semNum}
                  </span>
                  <span className="leader" />
                  <span className="font-terminal" style={{ width: '50px', textAlign: 'right', display: 'inline-block', flexShrink: 0 }}>
                    {spi}
                  </span>
                  <span style={{ width: '16px', display: 'inline-block', flexShrink: 0 }} />
                  <span style={statusStyle} className="text-right">{status}</span>
                  {hasPdf && (
                    <button
                      type="button"
                      onClick={() => handleDownloadPdf(semNum)}
                      disabled={isDownloading || (pdfQuota && pdfQuota.remaining <= 0)}
                      className="ml-3 font-mono text-[11px] px-2 py-0.5 border border-white/40 hover:border-white hover:bg-white hover:text-black transition-colors disabled:opacity-30 flex-shrink-0"
                      title={`Download Semester ${semNum} Result PDF`}
                    >
                      {isDownloading ? '[ ... ]' : '[ PDF ]'}
                    </button>
                  )}
                </div>
                {failedSubjects.length > 0 && (
                  <div className="mt-1 ml-4 pl-3 py-1 bg-white/5 border-l-2 border-white font-mono text-xs flex flex-wrap items-center gap-1.5">
                    <span className="text-white/50 tracking-wider font-bold">FAILED CODES:</span>
                    {failedSubjects.map((sub, sIdx) => (
                      <span
                        key={sIdx}
                        className="bg-white text-black px-1.5 py-0.2 font-bold tracking-wide"
                      >
                        {sub}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {/* Admin registration data block */}
        {isAdmin && student.registration && (
          <div className="mt-6 border-t border-white/20 pt-4 font-terminal">
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center space-x-2 text-xs tracking-wider font-bold">
                <span className="bg-white text-black px-1.5 py-0.5">ADMIN INTELLIGENCE</span>
                <span className="text-white/60">REGISTRATION MASTER RECORD</span>
              </div>
              <button
                type="button"
                onClick={() => setShowReg(!showReg)}
                className="text-[11px] font-mono text-white/50 hover:text-white underline cursor-pointer"
              >
                {showReg ? '[-] CONCEAL' : '[+] EXPAND'}
              </button>
            </div>

            {showReg && (
              <div className="font-mono text-xs space-y-2.5 p-3.5 bg-white/5 border border-white/10">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div>
                    <span className="text-white/40 block text-[10px]">CANDIDATE NAME:</span>
                    <span className="text-white font-bold">{student.registration.name || student.name || 'N/A'}</span>
                  </div>
                  <div>
                    <span className="text-white/40 block text-[10px]">FATHER'S NAME:</span>
                    <span className="text-white font-bold">{student.registration.fatherName || student.registration.guardian || 'N/A'}</span>
                  </div>
                  <div>
                    <span className="text-white/40 block text-[10px]">CATEGORY:</span>
                    <span className="text-white font-bold">{student.registration.category || 'N/A'}</span>
                  </div>
                  <div>
                    <span className="text-white/40 block text-[10px]">CONTACT NO:</span>
                    <span className="text-white font-bold">{student.registration.phones?.join(', ') || student.registration.phoneNumbers?.join(', ') || 'N/A'}</span>
                  </div>
                  <div className="sm:col-span-2">
                    <span className="text-white/40 block text-[10px]">REGISTERED EMAIL(S):</span>
                    <span className="text-white font-bold">{student.registration.emails?.join(', ') || 'N/A'}</span>
                  </div>
                </div>

                {student.registration.addresses && student.registration.addresses.length > 0 && (
                  <div className="pt-2 border-t border-white/10">
                    <span className="text-white/40 block text-[10px] mb-1">RECORDED RESIDENTIAL ADDRESS(ES):</span>
                    <ul className="space-y-1 pl-0 list-none">
                      {student.registration.addresses.map((addr, aIdx) => (
                        <li key={aIdx} className="text-white/90 text-xs pl-2 border-l border-white/20">
                          {addr.text}
                          {addr.semesters && addr.semesters.length > 0 && (
                            <span className="text-[11px] text-white/40 ml-2">
                              [Sem: {addr.semesters.join(', ')}]
                            </span>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
