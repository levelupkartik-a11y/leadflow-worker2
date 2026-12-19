require('dotenv').config();
const { composioExecute, normalizePhoneNumber } = require('./src/utils');

const SPREADSHEET_ID = '1fWDfzFew_vKfKErtoBzahlyDbG_NMvcZDpXPSDaMJ9k';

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
  await composioExecute('GOOGLESHEETS_CREATE_GOOGLE_SHEET1', {
    spreadsheet_id: SPREADSHEET_ID,
    title: sheetName
  }).catch(async () => {
    await composioExecute('GOOGLESHEETS_ADD_SHEET', {
      spreadsheet_id: SPREADSHEET_ID,
      title: sheetName
    });
  });
  await composioExecute('GOOGLESHEETS_BATCH_UPDATE', {
    spreadsheet_id: SPREADSHEET_ID,
    sheet_name: sheetName,
    first_cell_location: 'A1',
    values: [SHEET_HEADERS]
  });
}

async function getExistingKeys(sheetName) {
  const keys = new Set();
  let rowCount = 0;
  try {
    const res = await composioExecute('GOOGLESHEETS_VALUES_GET', {
      spreadsheet_id: SPREADSHEET_ID,
      range: `'${sheetName}'!A2:G1000`,
      value_render_option: 'FORMATTED_VALUE'
    });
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
  } catch (e) {
    console.warn(`[Scraper] Could not read existing rows in "${sheetName}": ${e.message}`);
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
  const pendingTargets = [];
  cfgRows.forEach((r, idx) => {
    const target = (r[0] || '').trim();
    const status = (r[1] || '').trim().toLowerCase();
    if (target && status !== 'done' && status !== 'skipped') {
      pendingTargets.push({ target, rowId: idx + 2 });
    }
  });

  if (pendingTargets.length === 0) {
    console.log('[Scraper] No pending targets in Config tab (add rows with blank Status in Config to scrape new areas).');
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

    const { keys: existingKeys, rowCount: existingRowCount } = await getExistingKeys(target);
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
      await composioExecute('GOOGLESHEETS_BATCH_UPDATE', {
        spreadsheet_id: SPREADSHEET_ID,
        sheet_name: 'Config',
        first_cell_location: `B${rowId}`,
        values: [['Done', today]]
      });
      console.log(`[Scraper] Marked "${target}" as Done in Config.`);
    }

    processedTargets++;
    if (quotaExhausted) break;
  }
}

main().catch(err => {
  console.error('[Scraper] Fatal error:', err.message);
  process.exit(1);
});
