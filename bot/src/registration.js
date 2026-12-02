const XLSX = require('xlsx');
const path = require('path');
const fs = require('fs');

const REGISTRATION_FILE = path.resolve(process.env.REGISTRATION_FILE_PATH || './registration_data.xlsx');

let registrationCache = null;
let externalRegProvider = null;

function setRegistrationProvider(provider) {
  externalRegProvider = provider;
}

const ROMAN_ORDER = {
  'I': 1, 'II': 2, 'III': 3, 'IV': 4,
  'V': 5, 'VI': 6, 'VII': 7, 'VIII': 8
};

function isValidAddress(addr) {
  if (!addr || typeof addr !== 'string') return false;
  const cleaned = addr.replace(/[\s,.\-_/]/g, '').toUpperCase();
  if (cleaned.length < 2) return false;
  if (['NA', 'NONE', 'NIL', 'NULL'].includes(cleaned)) return false;
  return true;
}

function normalizeAddress(addr) {
  return addr.trim().replace(/\s+/g, ' ');
}

/**
 * Load and aggregate registration data from Excel.
 * Each student may have multiple rows across semesters with different address lines.
 */
function loadRegistrationData(forceReload = false) {
  if (externalRegProvider?.loadRegistrationData) {
    return externalRegProvider.loadRegistrationData(forceReload);
  }
  if (registrationCache && !forceReload) {
    return registrationCache;
  }

  registrationCache = new Map();

  if (!fs.existsSync(REGISTRATION_FILE)) {
    console.warn(`[Registration] File not found: ${REGISTRATION_FILE}`);
    return registrationCache;
  }

  try {
    const workbook = XLSX.readFile(REGISTRATION_FILE);
    const sheetName = workbook.SheetNames[0];
    const sheet = workbook.Sheets[sheetName];
    const rows = XLSX.utils.sheet_to_json(sheet, { defval: '' });

    for (const row of rows) {
      const scholarRaw = row['Scholar No'] || row['Scholar No.'] || row['scholar_no'];
      if (!scholarRaw) continue;
      const scholarNo = String(scholarRaw).trim().toUpperCase();

      let student = registrationCache.get(scholarNo);
      if (!student) {
        student = {
          scholarNo,
          name: '',
          fatherName: '',
          category: '',
          phones: new Set(),
          emails: new Set(),
          addressesMap: new Map(), // key (lowercase) -> { text, semesters: Set }
        };
        registrationCache.set(scholarNo, student);
      }

      const name = String(row['Candidate Name'] || row['Name'] || '').trim();
      if (name && !student.name) student.name = name;

      const father = String(row['Father/Guardian Name'] || row['Father Name'] || '').trim();
      if (father && !student.fatherName) student.fatherName = father;

      const category = String(row['Category'] || row['category'] || '').trim();
      if (category && !student.category) student.category = category;

      const phone = String(row['Contact No'] || row['Phone'] || '').trim();
      if (phone && phone.length >= 6) {
        student.phones.add(phone);
      }

      const email = String(row['Email'] || '').trim();
      if (email && email.includes('@')) {
        student.emails.add(email);
      }

      const sem = String(row['Semester'] || '').trim();
      const rawAddr = String(row['Present Address'] || '').trim();
      if (isValidAddress(rawAddr)) {
        const norm = normalizeAddress(rawAddr);
        const key = norm.toLowerCase();
        if (!student.addressesMap.has(key)) {
          student.addressesMap.set(key, {
            text: norm,
            semesters: new Set()
          });
        }
        if (sem) {
          student.addressesMap.get(key).semesters.add(sem);
        }
      }
    }

    console.log(`[Registration] Loaded ${registrationCache.size} unique students from registration data.`);
  } catch (err) {
    console.error(`[Registration] Failed to read registration data:`, err.message);
  }

  return registrationCache;
}

/**
 * Get aggregated registration details for a scholar number.
 * @param {string} scholarNo
 * @returns {Object|null}
 */
function getRegistrationByScholarNo(scholarNo) {
  if (externalRegProvider?.getRegistrationByScholarNo) {
    return externalRegProvider.getRegistrationByScholarNo(scholarNo);
  }
  if (!scholarNo) return null;
  const cache = loadRegistrationData();
  const raw = cache.get(scholarNo.trim().toUpperCase());
  if (!raw) return null;

  const addresses = [];
  for (const entry of raw.addressesMap.values()) {
    const sortedSems = Array.from(entry.semesters).sort((a, b) => {
      const orderA = ROMAN_ORDER[a] || 99;
      const orderB = ROMAN_ORDER[b] || 99;
      return orderA - orderB;
    });

    addresses.push({
      text: entry.text,
      semesters: sortedSems
    });
  }

  return {
    scholarNo: raw.scholarNo,
    name: raw.name,
    fatherName: raw.fatherName,
    category: raw.category,
    phoneNumbers: Array.from(raw.phones),
    emails: Array.from(raw.emails),
    addresses
  };
}

/**
 * Search registration records by partial name.
 * @param {string} name
 * @returns {Array<Object>}
 */
function searchRegistrationByName(name, limit = null) {
  if (externalRegProvider?.searchRegistrationByName) {
    return externalRegProvider.searchRegistrationByName(name, limit);
  }
  if (!name) return [];
  const cache = loadRegistrationData();
  const trimmed = name.trim().toUpperCase();
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const matches = [];

  for (const student of cache.values()) {
    if (!student.name) continue;
    const studentNameUpper = student.name.toUpperCase();
    const isDirectMatch = studentNameUpper.includes(trimmed);
    const isTokensMatch = tokens.length > 1 && tokens.every(token => studentNameUpper.includes(token));

    if (isDirectMatch || isTokensMatch) {
      matches.push(getRegistrationByScholarNo(student.scholarNo));
      if (limit && matches.length >= limit) break;
    }
  }

  return matches;
}

module.exports = {
  loadRegistrationData,
  getRegistrationByScholarNo,
  searchRegistrationByName,
  setRegistrationProvider
};
