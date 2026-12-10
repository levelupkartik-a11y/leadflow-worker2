require('dotenv').config();
const { composioExecute } = require('./src/utils');
const { normalizePhoneNumber, sendWhatsAppPitch, checkGatewayConnected } = require('./src/8-whatsapp');

const SPREADSHEET_ID = '1fWDfzFew_vKfKErtoBzahlyDbG_NMvcZDpXPSDaMJ9k';

// Helper: Sleep with jitter
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function main() {
  const args = process.argv.slice(2);
  const isTestFlag = args.includes('--test');
  const isLiveFlag = args.includes('--live');
  const limitArg = args.find(a => a.startsWith('--limit='));
  const maxLimit = limitArg ? parseInt(limitArg.split('=')[1], 10) : (process.env.MAX_OUTREACH_PER_RUN ? parseInt(process.env.MAX_OUTREACH_PER_RUN, 10) : 5);

  // If --live is explicitly requested, clear TEST_OUTREACH_PHONE
  if (isLiveFlag) {
    delete process.env.TEST_OUTREACH_PHONE;
    console.log(`\n======================================================`);
    console.log(`🚀 LIVE OUTREACH ACTIVE: Messages will be dispatched to actual leads!`);
    console.log(`   Daily Cap: ${maxLimit} messages`);
    console.log(`======================================================\n`);
  } else {
    // Test mode safeguard: if --test flag or TEST_OUTREACH_PHONE is set in env
    const testPhone = isTestFlag ? (process.env.TEST_OUTREACH_PHONE || '8264922342') : process.env.TEST_OUTREACH_PHONE;
    if (testPhone) {
      process.env.TEST_OUTREACH_PHONE = testPhone;
      console.log(`\n======================================================`);
      console.log(`🛡️ SAFE TEST MODE ACTIVE: All pitches divert to ${testPhone}`);
      console.log(`   (No actual leads will be messaged during this run)`);
      console.log(`======================================================\n`);
    }
  }

  // Pre-flight gateway check: abort immediately if disconnected instead of marking rows FAILED
  const gwStatus = await checkGatewayConnected();
  if (!gwStatus.connected) {
    console.error(`[Outreach Worker] ❌ WhatsApp Gateway is NOT connected (state=${gwStatus.state || 'unknown'}, error=${gwStatus.error || 'none'}). Aborting run.`);
    process.exit(1);
  }
  console.log(`[Outreach Worker] 🟢 WhatsApp Gateway connected as ${gwStatus.phone || 'ready'}`);

  console.log('[Outreach Worker] Fetching all sheet names...');
  let sheetNames = [];
  try {
    const sheetsRes = await composioExecute('GOOGLESHEETS_GET_SHEET_NAMES', {
      spreadsheet_id: SPREADSHEET_ID
    });
    const rawNames = sheetsRes?.data?.sheet_names || [];
    sheetNames = rawNames.filter(n => n !== 'Config');
    console.log(`[Outreach Worker] Found ${sheetNames.length} sheet(s) to scan:`, sheetNames);
  } catch (e) {
    console.warn('[Outreach Worker] Failed to list sheet names, falling back to defaults:', e.message);
    sheetNames = ['Sector 17 Chandigarh', 'Chandigarh'];
  }

  // Pass 1: Read all sheets once and build a global Set of already-contacted 10-digit phones
  const contactedPhones = new Set();
  const sheetRowsCache = new Map();
  const isAlreadyContactedStatus = (st) =>
    st === 'SENT' || st === 'OPENER_SENT' || st === 'FOLLOWUP_SENT' || st.startsWith('REPLIED');

  for (const sheetName of sheetNames) {
    const isSheet1 = sheetName === 'Sector 17 Chandigarh';
    try {
      await sleep(300); // Avoid Composio Google Sheets burst rate limits
      const valRes = await composioExecute('GOOGLESHEETS_VALUES_GET', {
        spreadsheet_id: SPREADSHEET_ID,
        range: `'${sheetName}'!A2:O500`,
        value_render_option: 'FORMATTED_VALUE'
      });
      const rows = valRes?.data?.values || [];
      sheetRowsCache.set(sheetName, rows);
      for (const row of rows) {
        const waStatus = (isSheet1 ? row[13] : row[14])?.trim() || '';
        if (isAlreadyContactedStatus(waStatus)) {
          const norm = normalizePhoneNumber(row[1]?.trim() || '');
          if (norm.valid) contactedPhones.add(norm.digitsOnly.slice(-10));
        }
      }
    } catch (e) {
      console.error(`[Outreach Worker] Failed to read sheet "${sheetName}":`, e.message);
    }
  }
  console.log(`[Outreach Worker] Cross-sheet dedup loaded ${contactedPhones.size} already-contacted phone(s).`);

  let totalDispatched = 0;
  let consecutiveFailures = 0;

  for (const sheetName of sheetNames) {
    if (totalDispatched >= maxLimit) {
      console.log(`[Outreach Worker] Reached run limit (${maxLimit} messages). Stopping.`);
      break;
    }

    console.log(`\n========================================`);
    console.log(`📋 Scanning Sheet: "${sheetName}"`);
    console.log(`========================================`);

    const isSheet1 = sheetName === 'Sector 17 Chandigarh';
    const rows = sheetRowsCache.get(sheetName) || [];

    if (rows.length === 0) {
      console.log(`[Outreach Worker] No rows found in "${sheetName}".`);
      continue;
    }

    for (let index = 0; index < rows.length; index++) {
      if (totalDispatched >= maxLimit) break;

      const row = rows[index];
      const rowId = index + 2; // Row 2 onwards

      const businessName = row[0]?.trim();
      const rawPhone = row[1]?.trim();
      const category = row[4]?.trim() || '';
      const rating = row[5]?.trim() || '';
      
      // Column N (index 13) is "made websites"
      const generatedWebsite = isSheet1 ? row[10]?.trim() : row[13]?.trim();
      // Column O (index 14) is "WhatsApp Status"
      const whatsappStatus = isSheet1 ? row[13]?.trim() : row[14]?.trim();

      // Check criteria:
      // 1. Must have a generated website
      if (!generatedWebsite || !generatedWebsite.startsWith('http')) {
        continue;
      }

      // 2. Must not already have a recorded WhatsApp status
      if (whatsappStatus && (
        isAlreadyContactedStatus(whatsappStatus) ||
        whatsappStatus.startsWith('SKIPPED') ||
        whatsappStatus.startsWith('FAILED')
      )) {
        continue;
      }

      // 3. Must have a valid mobile number & must not already be contacted on another tab
      if (!rawPhone) {
        console.log(`[Skip] Row ${rowId} ("${businessName}"): No phone number provided.`);
        continue;
      }
      const phoneCheck = normalizePhoneNumber(rawPhone);
      if (!phoneCheck.valid) {
        continue;
      }
      const digits10 = phoneCheck.digitsOnly.slice(-10);
      if (contactedPhones.has(digits10)) {
        console.log(`[Skip Duplicate] Row ${rowId} ("${businessName}", ${digits10}) already contacted on another tab.`);
        continue;
      }

      console.log(`\n[Lead Match] Row ${rowId}: "${businessName}"`);
      console.log(`  - Target Phone: ${rawPhone}`);
      console.log(`  - Pitch URL: ${generatedWebsite}`);
      console.log(`  - Rating: ${rating}★ | Category: ${category}`);

      // Dispatch 2-step opener pitch
      const result = await sendWhatsAppPitch(
        rawPhone,
        businessName,
        generatedWebsite,
        rating,
        category,
        rowId,
        sheetName,
        'website',
        { twoStep: true }
      );

      if (result.disconnected) {
        console.error('❌ WhatsApp Gateway disconnected mid-run. Stopping immediately to protect remaining rows.');
        totalDispatched = maxLimit; // Break outer sheet loop too
        break;
      }

      if (result.success) {
        contactedPhones.add(digits10);
        consecutiveFailures = 0;
        totalDispatched++;
        console.log(`✅ Dispatched (${totalDispatched}/${maxLimit})`);

        // Add human-like jitter delay between 15s and 30s to prevent spam detection
        if (totalDispatched < maxLimit) {
          const delaySec = Math.floor(Math.random() * 15) + 15;
          console.log(`⏳ Pacing pause: Waiting ${delaySec}s before next message...`);
          await sleep(delaySec * 1000);
        }
      } else {
        const errMsg = String(result.error || result.reason || '');
        console.log(`⚠️ Dispatch skipped/failed for "${businessName}":`, errMsg);
        if (errMsg.includes('not connected') || errMsg.includes('503')) {
          console.error('[Outreach Worker] ❌ Gateway disconnected mid-run. Stopping immediately.');
          process.exit(1);
        }
        if (!result.skipped) {
          consecutiveFailures++;
          if (consecutiveFailures >= 5) {
            console.error(`[Outreach Worker] ❌ ${consecutiveFailures} consecutive dispatch failures (last: ${errMsg}). Aborting run to prevent marking remaining rows FAILED.`);
            process.exit(1);
          }
        }
      }
    }
  }

  console.log('\n========================================');
  console.log(`🎉 OUTREACH RUN COMPLETE! Total sent: ${totalDispatched}`);
  console.log('========================================');
}

main().catch(console.error);
