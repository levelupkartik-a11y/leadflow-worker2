require('dotenv').config();
process.env.DISABLE_WHATSAPP = 'true'; // Enforce zero outreach during website build batches
const { exec } = require('child_process');
const util = require('util');
const execPromise = util.promisify(exec);
const fs = require('fs');
const path = require('path');
const { composioExecute, normalizePhoneNumber } = require('./src/utils');

const SPREADSHEET_ID = '1fWDfzFew_vKfKErtoBzahlyDbG_NMvcZDpXPSDaMJ9k';
const CONCURRENCY_LIMIT = 1; // Set to 1 to prevent concurrent threads from congesting the Gemini API (causing 429 failures)

// Verify whether a generated URL is actually live on Cloudflare Pages
// (avoids rebuilding live sites that aren't committed to git pitches/)
async function isLiveUrl(url) {
  const tryFetch = async (method) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await fetch(url, { method, redirect: 'follow', signal: controller.signal });
      return res.status;
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    let status = await tryFetch('HEAD');
    if (status === 405 || status === 403) status = await tryFetch('GET');
    return status >= 200 && status < 400;
  } catch {
    return false;
  }
}

// Run a list of commands with limits checks, allowing active tasks to finish before stopping
async function runWithLimitChecks(tasks, limit, startTime, maxDurationMs, maxBuilds) {
  let buildsCount = 0;
  const executing = [];
  
  for (const task of tasks) {
    // Check limit conditions before starting any new website build task
    const elapsed = Date.now() - startTime;
    if (elapsed > maxDurationMs) {
      console.log(`\n[Limit Check] Time limit reached (${Math.round(elapsed / 60000)} minutes elapsed). Stopping new tasks queue...`);
      break;
    }
    if (buildsCount >= maxBuilds) {
      console.log(`\n[Limit Check] Batch limit of ${maxBuilds} builds reached. Stopping new tasks queue...`);
      break;
    }
    
    console.log(`[Runner] Starting Row ${task.row}: ${task.name}...`);
    const p = execPromise(task.command)
      .then((res) => {
        console.log(`[SUCCESS] Sheet: "${task.sheet}", Row ${task.row}: ${task.name}`);
        return { success: true };
      })
      .catch((err) => {
        console.error(`[FAILED] Sheet: "${task.sheet}", Row ${task.row}: ${task.name} - ${err.message}`);
        return { success: false };
      });
      
    executing.push(p);
    buildsCount++;
    
    // Remove completed promises from the executing array
    p.then(() => executing.splice(executing.indexOf(p), 1));
    
    if (executing.length >= limit) {
      await Promise.race(executing);
    }
    
    // Add artificial delay between task starts to stagger API bursts
    await new Promise(r => setTimeout(r, 5000));
  }
  
  // Wait for all currently running active tasks to finish completely
  if (executing.length > 0) {
    console.log(`[Runner] Waiting for ${executing.length} active builds to finish...`);
    await Promise.all(executing);
  }
  
  return buildsCount;
}

async function main() {
  console.log('Starting Batch Sheet Runner...');
  
  const startTime = Date.now();
  const maxBuilds = parseInt(process.env.MAX_BUILDS_PER_DAY || '100', 10);
  const maxDurationMinutes = parseInt(process.env.MAX_RUN_TIME_MINUTES || '330', 10); // 5.5 hours default to prevent GitHub Action 6-hour force kills
  const maxDurationMs = maxDurationMinutes * 60 * 1000;
  
  console.log(`[Runner] Settings: MAX_BUILDS_PER_DAY=${maxBuilds}, MAX_RUN_TIME_MINUTES=${maxDurationMinutes}`);
  
  let totalBuildsCompleted = 0;
  
  try {
    // 1. Fetch all sheet names in the spreadsheet
    console.log('[Runner] Fetching sheet names from spreadsheet...');
    const metaRes = await composioExecute('GOOGLESHEETS_GET_SHEET_NAMES', {
      spreadsheet_id: SPREADSHEET_ID
    });
    
    const sheets = metaRes.data?.sheet_names || metaRes.data?.sheets || [];
    const skipSheets = ['Sheet1', 'Config'];
    const targetSheets = sheets.filter(name => !skipSheets.includes(name));
    
    console.log(`[Runner] Found sheets to process: ${targetSheets.join(', ')}`);

    const newTasks = [];
    const retryTasks = [];

    for (const sheetName of targetSheets) {
      console.log(`\n========================================`);
      console.log(`SCANNING SHEET: "${sheetName}"`);
      console.log(`========================================`);

      // 2. Fetch rows including headers (Range A1:N1000)
      console.log(`[Runner] Fetching row values from "${sheetName}" (Range A1:N1000)...`);
      const valRes = await composioExecute('GOOGLESHEETS_VALUES_GET', {
        spreadsheet_id: SPREADSHEET_ID,
        range: `'${sheetName}'!A1:N1000`,
        value_render_option: 'FORMATTED_VALUE'
      });

      const allRows = valRes?.data?.values || [];
      if (allRows.length <= 1) {
        console.log(`[Runner] No data rows found in sheet "${sheetName}". Moving to next sheet.`);
        continue;
      }

      const headers = allRows[0].map(h => (h || '').trim().toLowerCase());
      const dataRows = allRows.slice(1);

      const isSheet1 = sheetName === 'Sector 17 Chandigarh';

      // Dynamic column identification
      const phoneColIdx = headers.findIndex(h => h.includes('phone'));
      const websiteColIdx = headers.findIndex(h => h === 'website');
      const mapsUrlColIdx = headers.findIndex(h => h.includes('maps url') || h.includes('google maps'));
      const addressColIdx = headers.findIndex(h => h.includes('address'));
      const generatedSiteColIdx = headers.findIndex(h => h.includes('generated demo') || h.includes('made websites'));
      const qaColIdx = headers.findIndex(h => h.includes('qa status'));
      const serviceColIdx = headers.findIndex(h => h.includes('service') || h.includes('pitch type'));

      const pendingLiveChecks = [];
      let sheetNew = 0;
      let sheetRetry = 0;

      const makeTask = (row, rowId, name) => {
        let mapsLink = (mapsUrlColIdx !== -1 && row[mapsUrlColIdx]) ? row[mapsUrlColIdx].trim() : '';
        if (!mapsLink && addressColIdx !== -1 && row[addressColIdx]) {
          mapsLink = row[addressColIdx].trim();
        }
        if (!mapsLink) {
          mapsLink = `${name} ${sheetName}`;
        }
        let queryUrl = mapsLink;
        if (!mapsLink.startsWith('http')) {
          queryUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(mapsLink)}`;
        }
        return {
          row: rowId,
          name,
          sheet: sheetName,
          command: `node index.js "${queryUrl}" ${rowId} "${sheetName}"`
        };
      };

      dataRows.forEach((row, index) => {
        const rowId = index + 2; // 1-indexed, starting after header row (row 2)
        const name = row[0]?.trim();
        if (!name) return;

        // 1. Phone number pre-filter
        const rawPhone = (phoneColIdx !== -1 ? row[phoneColIdx] : row[1])?.trim() || '';
        const phoneInfo = normalizePhoneNumber(rawPhone);
        if (!phoneInfo.valid) return;

        // 2. Official website & service check
        if (websiteColIdx !== -1) {
          const scrapedWebsite = row[websiteColIdx]?.trim();
          if (scrapedWebsite && scrapedWebsite.startsWith('http')) return;
        }
        if (serviceColIdx !== -1) {
          const service = (row[serviceColIdx] || '').trim().toLowerCase();
          if (service && !service.includes('website')) return;
        }

        // 3. Generated website check
        const fallbackGeneratedCol = isSheet1 ? 10 : 13;
        const generatedWebsite = (generatedSiteColIdx !== -1 ? row[generatedSiteColIdx] : row[fallbackGeneratedCol])?.trim() || '';
        const qaStatus = (qaColIdx !== -1 ? row[qaColIdx] : row[12])?.trim() || '';
        const isFailed = qaStatus.includes('NEEDS REVIEW') || qaStatus.includes('FAILED') || generatedWebsite === '-';

        if (isFailed) {
          retryTasks.push(makeTask(row, rowId, name));
          sheetRetry++;
          return;
        }

        if (generatedWebsite && generatedWebsite.startsWith('http')) {
          const siteSlug = generatedWebsite.split('/').filter(Boolean).pop();
          const existsOnDisk = Boolean(siteSlug && fs.existsSync(path.join(__dirname, 'pitches', siteSlug, 'index.html')));
          if (existsOnDisk) return; // Fast skip: verified in repo
          // Not in git pitches/ — check whether it's actually live on Cloudflare before rebuilding
          pendingLiveChecks.push({ row, rowId, name, url: generatedWebsite });
          return;
        }

        // Brand-new pending row
        newTasks.push(makeTask(row, rowId, name));
        sheetNew++;
      });

      // Check live status in parallel batches of 10
      let liveSkipped = 0;
      let phantom404 = 0;
      for (let i = 0; i < pendingLiveChecks.length; i += 10) {
        const batch = pendingLiveChecks.slice(i, i + 10);
        const results = await Promise.all(batch.map(async (item) => ({ item, live: await isLiveUrl(item.url) })));
        for (const { item, live } of results) {
          if (live) {
            liveSkipped++;
          } else {
            phantom404++;
            retryTasks.push(makeTask(item.row, item.rowId, item.name));
            sheetRetry++;
          }
        }
      }

      console.log(`[Scan] "${sheetName}": new=${sheetNew} | retry=${sheetRetry} (404=${phantom404}) | live-skipped=${liveSkipped}`);
      await new Promise(r => setTimeout(r, 250));
    }

    console.log(`\n[Runner] TOTAL QUEUED: ${newTasks.length} brand-new + ${retryTasks.length} retries.`);

    // Pass 1: Build brand-new pending rows across ALL sheets first
    if (newTasks.length > 0) {
      console.log(`\n=== PASS 1: Building ${newTasks.length} brand-new websites ===`);
      const builtNew = await runWithLimitChecks(newTasks, CONCURRENCY_LIMIT, startTime, maxDurationMs, maxBuilds);
      totalBuildsCompleted += builtNew;
    }

    // Pass 2: Retry NEEDS REVIEW / 404 rows with any remaining time & build cap
    const remainingBuilds = maxBuilds - totalBuildsCompleted;
    const remainingTime = Date.now() - startTime < maxDurationMs;
    if (retryTasks.length > 0 && remainingBuilds > 0 && remainingTime) {
      console.log(`\n=== PASS 2: Retrying ${retryTasks.length} failed/404 websites (cap ${remainingBuilds}) ===`);
      const builtRetries = await runWithLimitChecks(retryTasks, CONCURRENCY_LIMIT, startTime, maxDurationMs, remainingBuilds);
      totalBuildsCompleted += builtRetries;
    }

    console.log('\n========================================');
    console.log(`ALL PROCESSABLE SHEETS FULLY PROCESSED! Built ${totalBuildsCompleted} websites total. 🎉`);
    console.log('========================================');
    
  } catch (err) {
    console.error('Fatal runner error:', err.message);
  }
}

main();
