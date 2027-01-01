require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { composioExecute, normalizePhoneNumber } = require('./src/utils');

const SPREADSHEET_ID = '1fWDfzFew_vKfKErtoBzahlyDbG_NMvcZDpXPSDaMJ9k';
const BACKLOG_PATH = path.join(__dirname, 'config', 'scrape-targets.json');
const AUTO_REFILL_COUNT = 3;

function emitWarning(message) {
  console.warn(`[Scraper] WARNING: ${message}`);
  console.log(`::warning::${message}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- **Warning:** ${message}\n`);
    } catch (e) {
      console.warn(`[Scraper] Failed to write GITHUB_STEP_SUMMARY: ${e.message}`);
    }
  }
}

function loadTargetBacklog() {
  if (!fs.existsSync(BACKLOG_PATH)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(BACKLOG_PATH, 'utf8'));
    if (!Array.isArray(raw)) return [];
    return raw.map(s => String(s || '').trim()).filter(Boolean);
  } catch (e) {
    emitWarning(`Failed to parse ${BACKLOG_PATH}: ${e.message}`);
    return [];
  }
}

const DEFAULT_CATEGORIES = [
  'restaurant',
  'cafe',
  'salon',
  'dental clinic',
  'gym',
  'real estate',
  'boutique',
  'clinic',
  'bakery'
];

const SHEET_HEADERS = [
  'Business Name',
  'Phone',
  'Website',
  'Address',
  'Auto-Category',
  'Rating',
  'Google Maps URL',
  'Status',
  'Date Added',
  'Service'
];

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function mapAutoCategory(types = [], fallbackCategory = '') {
  const joined = (Array.isArray(types) ? types.join(' ') : String(types || '')).toLowerCase() + ' ' + fallbackCategory.toLowerCase();
  if (/restaurant|cafe|bakery|food|dhaba|meal/.test(joined)) return 'Food & Beverage';
  if (/dentist|dental|clinic|hospital|doctor|medical|health/.test(joined)) return 'Healthcare';
  if (/beauty|salon|hair|spa|barber/.test(joined)) return 'Beauty & Wellness';
  if (/real_estate|property|builder/.test(joined)) return 'Real Estate';
  if (/gym|fitness|yoga/.test(joined)) return 'Fitness';
  return 'Local Business';
}

async function ensureSheetExists(sheetName, existingSheets) {
  if (existingSheets.includes(sheetName)) return;
  console.log(`[Scraper] Creating new sheet tab "${sheetName}"...`);
  let created = false;
  let lastErr = '';

  try {
    const addRes = await composioExecute('GOOGLESHEETS_ADD_SHEET', {
      spreadsheet_id: SPREADSHEET_ID,
      title: sheetName
    });
    if (addRes?.successful !== false) {
      created = true;
    } else {
      lastErr = addRes?.error || addRes?.data?.message || 'GOOGLESHEETS_ADD_SHEET returned successful=false';
      console.warn(`[Scraper] GOOGLESHEETS_ADD_SHEET failed for "${sheetName}": ${lastErr}`);
    }
  } catch (e) {
    lastErr = e.message;
    console.warn(`[Scraper] GOOGLESHEETS_ADD_SHEET threw for "${sheetName}": ${lastErr}`);
  }

  if (!created) {
    try {
      const createRes = await composioExecute('GOOGLESHEETS_CREATE_GOOGLE_SHEET1', {
        spreadsheet_id: SPREADSHEET_ID,
        title: sheetName
      });
      if (createRes?.successful !== false) {
        created = true;
      } else {
        const fbErr = createRes?.error || createRes?.data?.message || 'GOOGLESHEETS_CREATE_GOOGLE_SHEET1 returned successful=false';
        lastErr = `${lastErr}; fallback: ${fbErr}`;
      }
    } catch (e) {
      lastErr = `${lastErr}; fallback: ${e.message}`;
    }
  }

  if (!created) {
    throw new Error(`Failed to create sheet tab "${sheetName}": ${lastErr}`);
  }

  const headerRes = await composioExecute('GOOGLESHEETS_BATCH_UPDATE', {
    spreadsheet_id: SPREADSHEET_ID,
    sheet_name: sheetName,
    first_cell_location: 'A1',
    values: [SHEET_HEADERS]
  });
  if (headerRes?.successful === false) {
    throw new Error(`Failed to write headers to "${sheetName}" A1: ${headerRes?.error || headerRes?.data?.message || 'unknown error'}`);
  }
}

async function getExistingKeys(sheetName, { allowMissing = false } = {}) {
  const keys = new Set();
  let rowCount = 0;
  let res;
  try {
    res = await composioExecute('GOOGLESHEETS_VALUES_GET', {
      spreadsheet_id: SPREADSHEET_ID,
      range: `'${sheetName}'!A2:G5000`,
      value_render_option: 'FORMATTED_VALUE'
    });
  } catch (e) {
    if (allowMissing) {
      console.warn(`[Scraper] Dry-run: sheet "${sheetName}" not readable (${e.message}); assuming empty.`);
      return { keys, rowCount };
    }
    throw new Error(`Failed to read existing rows in "${sheetName}": ${e.message}`);
  }
  if (res?.successful === false) {
    const msg = res?.error || res?.data?.message || 'GOOGLESHEETS_VALUES_GET returned successful=false';
    if (allowMissing) {
      console.warn(`[Scraper] Dry-run: sheet "${sheetName}" not readable (${msg}); assuming empty.`);
      return { keys, rowCount };
    }
    throw new Error(`Failed to read existing rows in "${sheetName}": ${msg}`);
  }
  const rows = res?.data?.values || [];
  rowCount = rows.length;
  for (const r of rows) {
    const name = (r[0] || '').trim().toLowerCase();
    const phone = (r[1] || '').replace(/\D/g, '').slice(-10);
    const url = (r[6] || '').trim();
    const pidMatch = url.match(/place_id:([A-Za-z0-9_-]+)/);
    if (name) keys.add(`name:${name}`);
    if (phone) keys.add(`phone:${phone}`);
    if (pidMatch) keys.add(`pid:${pidMatch[1]}`);
  }
  return { keys, rowCount };
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const maxTargets = parseInt(process.env.MAX_SCRAPE_TARGETS || '2', 10);
  const categories = process.env.SCRAPE_CATEGORIES
    ? process.env.SCRAPE_CATEGORIES.split(',').map(s => s.trim()).filter(Boolean)
    : DEFAULT_CATEGORIES;

  console.log(`[Scraper] Starting (dryRun=${dryRun}, maxTargets=${maxTargets}, categories=${categories.length})...`);

  const metaRes = await composioExecute('GOOGLESHEETS_GET_SHEET_NAMES', { spreadsheet_id: SPREADSHEET_ID });
  const existingSheets = metaRes?.data?.sheet_names || [];

  // Read targets from Config tab (Target | Status | Date Completed)
  const cfgRes = await composioExecute('GOOGLESHEETS_VALUES_GET', {
    spreadsheet_id: SPREADSHEET_ID,
    range: `'Config'!A2:C200`,
    value_render_option: 'FORMATTED_VALUE'
  });
  const cfgRows = cfgRes?.data?.values || [];
  const existingConfigTargets = new Set();
  const pendingTargets = [];
  cfgRows.forEach((r, idx) => {
    const target = (r[0] || '').trim();
    const status = (r[1] || '').trim().toLowerCase();
    if (target) existingConfigTargets.add(target.toLowerCase());
    if (target && status !== 'done' && status !== 'skipped') {
      pendingTargets.push({ target, rowId: idx + 2 });
    }
  });

  if (pendingTargets.length === 0) {
    const backlog = loadTargetBacklog();
    const nextAreas = backlog
      .filter(area => !existingConfigTargets.has(area.toLowerCase()))
      .slice(0, AUTO_REFILL_COUNT);

    if (nextAreas.length > 0) {
      const startCfgRow = cfgRows.length + 2;
      if (!dryRun) {
        const refillRes = await composioExecute('GOOGLESHEETS_BATCH_UPDATE', {
          spreadsheet_id: SPREADSHEET_ID,
          sheet_name: 'Config',
          first_cell_location: `A${startCfgRow}`,
          values: nextAreas.map(area => [area, '', ''])
        });
        if (refillRes?.successful === false) {
          throw new Error(`Failed to auto-refill Config tab at row ${startCfgRow}: ${refillRes?.error || refillRes?.data?.message || 'unknown error'}`);
        }
        console.log(`[Scraper] Auto-refilled Config tab with ${nextAreas.length} target(s): ${nextAreas.join(', ')}`);
      } else {
        console.log(`[Scraper] Dry-run: would auto-refill Config tab at row ${startCfgRow} with ${nextAreas.length} target(s): ${nextAreas.join(', ')}`);
      }
      nextAreas.forEach((area, i) => {
        pendingTargets.push({ target: area, rowId: startCfgRow + i });
      });
    }
  }

  if (pendingTargets.length === 0) {
    emitWarning('No pending targets remain in Config tab or config/scrape-targets.json backlog. Add new areas to scrape.');
    return;
  }

  const today = new Date().toISOString().slice(0, 10);
  let processedTargets = 0;

  for (const item of pendingTargets) {
    if (processedTargets >= maxTargets) break;
    const { target, rowId } = item;
    console.log(`\n[Scraper] Target: "${target}" (Config row ${rowId})`);

    if (!dryRun) {
      await ensureSheetExists(target, existingSheets);
      if (!existingSheets.includes(target)) existingSheets.push(target);
    }

    const { keys: existingKeys, rowCount: existingRowCount } = await getExistingKeys(target, { allowMissing: dryRun });
    const newRows = [];
    let quotaExhausted = false;

    for (const cat of categories) {
      const q = `${cat} in ${target}`;
      console.log(`  Searching: "${q}"...`);
      try {
        const res = await composioExecute('GOOGLE_MAPS_TEXT_SEARCH', {
          textQuery: q,
          maxResultCount: 20,
          fieldMask: 'places.id,places.displayName,places.formattedAddress,places.types,places.rating,places.websiteUri,places.nationalPhoneNumber,places.googleMapsUri'
        });

        if (res?.data?.status_code === 429 || String(res?.error || '').includes('429')) {
          console.warn('  [Scraper] Google Maps API 429 quota exhausted. Stopping further queries for this run.');
          quotaExhausted = true;
          break;
        }

        const places = res?.data?.places || [];
        for (const p of places) {
          const name = (p.displayName?.text || p.displayName || '').trim();
          const phone = (p.nationalPhoneNumber || '').trim();
          const website = (p.websiteUri || '').trim();
          const address = (p.formattedAddress || '').trim();
          const rating = p.rating != null ? String(p.rating) : '';
          const pid = p.id || '';
          const mapsUrl = pid ? `https://www.google.com/maps/place/?q=place_id:${pid}` : (p.googleMapsUri || '');

          if (!name) continue;
          const phoneDigits = phone.replace(/\D/g, '').slice(-10);
          if ((pid && existingKeys.has(`pid:${pid}`)) ||
              (phoneDigits && existingKeys.has(`phone:${phoneDigits}`)) ||
              existingKeys.has(`name:${name.toLowerCase()}`)) {
            continue;
          }

          const phoneInfo = normalizePhoneNumber(phone);
          if (!phoneInfo.valid) continue;

          if (pid) existingKeys.add(`pid:${pid}`);
          if (phoneDigits) existingKeys.add(`phone:${phoneDigits}`);
          existingKeys.add(`name:${name.toLowerCase()}`);

          const service = website ? 'meta_ads_pitch' : 'website_build';
          newRows.push([
            name,
            phone,
            website,
            address,
            mapAutoCategory(p.types, cat),
            rating,
            mapsUrl,
            'New',
            today,
            service
          ]);
        }
      } catch (err) {
        if (/429|quota/i.test(err.message || '')) {
          console.warn(`  [Scraper] Google Maps API 429/quota error on "${q}": ${err.message}. Stopping further queries for this run.`);
          quotaExhausted = true;
          break;
        }
        console.warn(`  [Scraper] Query "${q}" error: ${err.message}`);
      }
      await sleep(500);
    }

    console.log(`[Scraper] Found ${newRows.length} new valid mobile leads for "${target}".`);

    if (!dryRun && newRows.length > 0) {
      const startRow = existingRowCount + 2;
      const chunkSize = 100;
      for (let i = 0; i < newRows.length; i += chunkSize) {
        const chunk = newRows.slice(i, i + chunkSize);
        const batchRes = await composioExecute('GOOGLESHEETS_BATCH_UPDATE', {
          spreadsheet_id: SPREADSHEET_ID,
          sheet_name: target,
          first_cell_location: `A${startRow + i}`,
          values: chunk
        });
        if (batchRes?.successful === false) {
          throw new Error(`GOOGLESHEETS_BATCH_UPDATE failed for "${target}" at row ${startRow + i}: ${batchRes?.error || 'unknown error'}`);
        }
      }
      console.log(`[Scraper] Appended ${newRows.length} rows to "${target}" starting at row ${startRow}.`);
    }

    if (!dryRun && !quotaExhausted) {
      const doneRes = await composioExecute('GOOGLESHEETS_BATCH_UPDATE', {
        spreadsheet_id: SPREADSHEET_ID,
        sheet_name: 'Config',
        first_cell_location: `B${rowId}`,
        values: [['Done', today]]
      });
      if (doneRes?.successful === false) {
        throw new Error(`Failed to mark "${target}" as Done in Config row ${rowId}: ${doneRes?.error || doneRes?.data?.message || 'unknown error'}`);
      }
      console.log(`[Scraper] Marked "${target}" as Done in Config.`);
    } else if (!dryRun && quotaExhausted && newRows.length > 0) {
      const partialRes = await composioExecute('GOOGLESHEETS_BATCH_UPDATE', {
        spreadsheet_id: SPREADSHEET_ID,
        sheet_name: 'Config',
        first_cell_location: `B${rowId}`,
        values: [['Partial', today]]
      });
      if (partialRes?.successful === false) {
        throw new Error(`Failed to mark "${target}" as Partial in Config row ${rowId}: ${partialRes?.error || partialRes?.data?.message || 'unknown error'}`);
      }
      console.log(`[Scraper] Marked "${target}" as Partial in Config (${newRows.length} leads saved before 429).`);
    }

    processedTargets++;
    if (quotaExhausted) {
      emitWarning(`Google Maps API 429/quota exhaustion stopped scraper early on target "${target}" (${newRows.length} new leads collected).`);
      break;
    }
  }
}

main().catch(err => {
  console.error('[Scraper] Fatal error:', err.message);
  process.exit(1);
});
