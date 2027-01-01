require('dotenv').config();
const { composioExecute } = require('./src/utils');
const {
  normalizePhoneNumber,
  classifyTargetUrl,
  sendWhatsAppPitch,
  sendWhatsAppBump,
  checkGatewayConnected,
  updateWhatsAppSheetStatus
} = require('./src/8-whatsapp');

const SPREADSHEET_ID = '1fWDfzFew_vKfKErtoBzahlyDbG_NMvcZDpXPSDaMJ9k';
const NON_ICP_REGEX = /\b(subway|domino'?s|kfc|mcdonald|starbucks|pizza hut|burger king|haldiram|croma|reliance digital|vijay sales|general store|super ?market|kirana|wine|liquor|theka|hotel|resort|new shop)\b/i;
const BAD_STOCK_IMAGES = ['01_modern_workspace', '02_consultation_meeting', '03_technician_tools'];
const LEGACY_SKIP_BUMP_NAMES = /\b(subway|malt\s*&\s*co|gem clinic|your home salon|dr\.?\s*mithun hastir|haryana general store|kewal stores|new shop)\b/i;
const BUMP_MIN_AGE_MS = 44 * 60 * 60 * 1000;

function isDaytimeIST(date = new Date()) {
  const istHourStr = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    hour: 'numeric',
    hour12: false
  }).format(date);
  const istHour = parseInt(istHourStr, 10) % 24;
  return istHour >= 9 && istHour < 20;
}

function getStatusRank(st) {
  const s = String(st || '').trim().toUpperCase();
  if (s.startsWith('REPLIED')) return 4;
  if (s.startsWith('BUMP_SENT')) return 3;
  if (s.startsWith('FOLLOWUP_SENT')) return 2;
  if (s === 'OPENER_SENT' || s === 'SENT') return 1;
  return 0;
}

function getGatewayBaseUrl() {
  if (!process.env.WHATSAPP_API_URL) return '';
  return process.env.WHATSAPP_API_URL.replace(/\/(send|status|health|messages|mark-bumped)?$/, '');
}

async function fetchGatewayMessages() {
  const baseUrl = getGatewayBaseUrl();
  if (!baseUrl) return [];
  const headers = {};
  if (process.env.WHATSAPP_TOKEN) headers['x-api-key'] = process.env.WHATSAPP_TOKEN;
  const res = await fetch(`${baseUrl}/messages`, { headers, signal: AbortSignal.timeout(25000) });
  if (!res.ok) throw new Error(`Gateway /messages HTTP ${res.status}`);
  const json = await res.json();
  return Array.isArray(json.registeredLeads) ? json.registeredLeads : [];
}

async function markGatewayBumped(phone, bumpSentAt) {
  const baseUrl = getGatewayBaseUrl();
  if (!baseUrl) return;
  const headers = { 'Content-Type': 'application/json' };
  if (process.env.WHATSAPP_TOKEN) headers['x-api-key'] = process.env.WHATSAPP_TOKEN;
  try {
    await fetch(`${baseUrl}/mark-bumped`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ phone, bumpSentAt }),
      signal: AbortSignal.timeout(15000)
    });
  } catch (e) {
    console.warn(`[Outreach Worker] Failed to call /mark-bumped for ${phone}:`, e.message);
  }
}

async function syncLeadStatusesFromGateway(sheetRowsCache, gatewayLeads) {
  const isTestMode = !!process.env.TEST_OUTREACH_PHONE;
  if (isTestMode || gatewayLeads.length === 0) return 0;

  let synced = 0;
  for (const gl of gatewayLeads) {
    if (!gl.sheetName || !gl.rowId) continue;
    const rows = sheetRowsCache.get(gl.sheetName);
    if (!rows) continue;
    const rowIdx = gl.rowId - 2;
    const row = rows[rowIdx];
    if (!row) continue;

    const isSheet1 = gl.sheetName === 'Sector 17 Chandigarh';
    const currentCol = isSheet1 ? 13 : 14;
    const currentStatus = (row[currentCol] || '').trim();
    const currentRank = getStatusRank(currentStatus);

    let nextStatus = null;
    if (gl.state === 'redirect_number') {
      if (currentRank < 4) nextStatus = `REPLIED: Redirect ${gl.redirectTo || ''}`.trim();
    } else if (gl.state === 'replied' || (gl.postPitchReplyCount || 0) > 0) {
      if (currentRank < 4) nextStatus = `REPLIED:${gl.lastIncomingAt || new Date().toISOString()}`;
    } else if (gl.state === 'bump_sent') {
      if (currentRank < 3) nextStatus = `BUMP_SENT:${gl.bumpSentAt || new Date().toISOString()}`;
    } else if (gl.state === 'followup_sent') {
      if (currentRank < 2) nextStatus = `FOLLOWUP_SENT:${gl.followupSentAt || new Date().toISOString()}`;
    } else if (gl.state === 'bot_greeting_seen') {
      if (currentRank <= 1 && !currentStatus.startsWith('SKIPPED')) {
        nextStatus = 'SKIPPED: Bot auto-greeting';
      }
    }

    if (nextStatus && nextStatus !== currentStatus) {
      await updateWhatsAppSheetStatus(gl.sheetName, gl.rowId, nextStatus);
      row[currentCol] = nextStatus;
      synced++;
    }
  }
  return synced;
}

async function isDemoUrlClean(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(12000) });
    if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
    const html = await res.text();
    const bad = BAD_STOCK_IMAGES.find(token => html.includes(token));
    if (bad) return { ok: false, reason: `Broken stock photo (${bad})` };
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

async function isAdsSiteIndian(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(12000) });
    if (!res.ok) return { ok: true }; // don't drop reachable sites on transient fetch blocks
    const html = await res.text();
    const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const title = (titleMatch ? titleMatch[1] : '').toLowerCase();
    const body = html.toLowerCase();
    const hasForeign = /\b(ottawa|canada|ontario)\b/.test(title) || /\b(ottawa|canada)\b/.test(body.slice(0, 6000));
    const hasUsd = /\$[\d,]/.test(body.slice(0, 12000));
    const hasIndia = /(₹|india|chandigarh|mohali|panchkula|\+91)/.test(body);
    if ((hasForeign || hasUsd) && !hasIndia) {
      return { ok: false, reason: hasForeign ? 'Non-Indian location detected' : 'USD pricing with no India/₹ markers' };
    }
    return { ok: true };
  } catch (e) {
    return { ok: true };
  }
}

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
    console.error(`[Outreach Worker] ❌ WhatsApp Gateway is NOT connected (state=${gwStatus.state || 'unknown'}, error=${gwStatus.error || gwStatus.lastError || 'none'}). Aborting run.`);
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
    sheetNames = rawNames.filter(n => n !== 'Config' && n !== 'Sheet1');
    console.log(`[Outreach Worker] Found ${sheetNames.length} sheet(s) to scan:`, sheetNames);
  } catch (e) {
    console.warn('[Outreach Worker] Failed to list sheet names, falling back to defaults:', e.message);
    sheetNames = ['Sector 17 Chandigarh', 'Chandigarh'];
  }

  // Pass 1: Read all sheets once and build a global Set of already-contacted 10-digit phones
  const contactedPhones = new Set();
  const sheetRowsCache = new Map();
  const isAlreadyContactedStatus = (st) => {
    const s = String(st || '').trim().toUpperCase();
    return (
      s === 'SENT' ||
      s === 'OPENER_SENT' ||
      s.startsWith('FOLLOWUP_SENT') ||
      s.startsWith('BUMP_SENT') ||
      s.startsWith('REPLIED')
    );
  };

  for (const sheetName of sheetNames) {
    const isSheet1 = sheetName === 'Sector 17 Chandigarh';
    try {
      await sleep(300); // Avoid Composio Google Sheets burst rate limits
      const valRes = await composioExecute('GOOGLESHEETS_VALUES_GET', {
        spreadsheet_id: SPREADSHEET_ID,
        range: `'${sheetName}'!A2:O1000`,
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

  // Sync monotonic lead statuses from Render gateway back to Google Sheets
  let gatewayLeads = [];
  const gatewayLeadByPhone = new Map();
  if (process.env.WHATSAPP_API_URL) {
    try {
      gatewayLeads = await fetchGatewayMessages();
      for (const gl of gatewayLeads) {
        if (gl?.phone) gatewayLeadByPhone.set(gl.phone, gl);
      }
      const syncedCount = await syncLeadStatusesFromGateway(sheetRowsCache, gatewayLeads);
      console.log(`[Outreach Worker] Gateway sync complete: ${gatewayLeads.length} tracked lead(s), ${syncedCount} Sheet row(s) updated.`);
    } catch (e) {
      console.warn('[Outreach Worker] Gateway /messages sync failed (continuing):', e.message);
    }
  }

  // Option 3: Daytime IST Day-2 Bump loop (never runs before 9 AM or after 8 PM IST)
  const maxBumps = process.env.MAX_BUMPS_PER_RUN ? parseInt(process.env.MAX_BUMPS_PER_RUN, 10) : 5;
  let bumpsSent = 0;
  if (isDaytimeIST() && maxBumps > 0) {
    const bumpQueue = [];
    const bumpedPhones = new Set();

    for (const sheetName of sheetNames) {
      const isSheet1 = sheetName === 'Sector 17 Chandigarh';
      const rows = sheetRowsCache.get(sheetName) || [];
      for (let index = 0; index < rows.length; index++) {
        const row = rows[index];
        const rowId = index + 2;
        const businessName = row[0]?.trim() || '';
        const rawPhone = row[1]?.trim() || '';
        const waStatus = (isSheet1 ? row[13] : row[14])?.trim() || '';
        const generatedWebsite = isSheet1 ? (row[10]?.trim() || '') : (row[13]?.trim() || '');
        const pitchType = (generatedWebsite && generatedWebsite.startsWith('http')) ? 'website' : 'ads';

        if (!rawPhone || !businessName) continue;
        if (NON_ICP_REGEX.test(businessName) || LEGACY_SKIP_BUMP_NAMES.test(businessName)) continue;

        const phoneCheck = normalizePhoneNumber(rawPhone);
        if (!phoneCheck.valid) continue;
        const digits10 = phoneCheck.digitsOnly.slice(-10);
        if (bumpedPhones.has(digits10)) continue;

        const upStatus = waStatus.toUpperCase();
        if (upStatus.startsWith('BUMP_SENT') || upStatus.startsWith('REPLIED') || upStatus.startsWith('SKIPPED') || upStatus.startsWith('FAILED')) {
          continue;
        }

        const gl = gatewayLeadByPhone.get(digits10);
        if (gl && (gl.state === 'redirect_number' || gl.state === 'bot_greeting_seen' || gl.state === 'bump_sent' || gl.state === 'replied' || (gl.postPitchReplyCount || 0) > 0)) {
          continue;
        }

        let followupIso = '';
        if (upStatus.startsWith('FOLLOWUP_SENT:')) {
          followupIso = waStatus.slice('FOLLOWUP_SENT:'.length).trim();
        } else if (gl && gl.state === 'followup_sent' && gl.followupSentAt) {
          followupIso = gl.followupSentAt;
        }
        const followupMs = Date.parse(followupIso);
        if (!followupIso || Number.isNaN(followupMs)) continue;
        if (Date.now() - followupMs < BUMP_MIN_AGE_MS) continue;

        bumpedPhones.add(digits10);
        bumpQueue.push({ sheetName, rowId, businessName, rawPhone, digits10, pitchType });
      }
    }

    console.log(`[Outreach Worker] Day-2 bump pool: ${bumpQueue.length} eligible lead(s) (cap ${maxBumps}).`);
    for (const bumpLead of bumpQueue) {
      if (bumpsSent >= maxBumps) break;
      const bumpRes = await sendWhatsAppBump(
        bumpLead.rawPhone,
        bumpLead.businessName,
        bumpLead.pitchType,
        bumpLead.rowId,
        bumpLead.sheetName
      );
      if (bumpRes.disconnected) {
        console.error('[Outreach Worker] ❌ Gateway disconnected during bump. Stopping.');
        process.exit(1);
      }
      if (bumpRes.success) {
        bumpsSent++;
        if (!process.env.TEST_OUTREACH_PHONE && !bumpRes.simulated) {
          await markGatewayBumped(bumpLead.digits10, bumpRes.bumpSentAt);
        }
        console.log(`✅ Day-2 bump sent (${bumpsSent}/${maxBumps}) -> "${bumpLead.businessName}"`);
        if (bumpsSent < maxBumps) {
          const delaySec = Math.floor(Math.random() * 15) + 15;
          await sleep(delaySec * 1000);
        }
      }
    }
  } else {
    console.log(`[Outreach Worker] Skipping Day-2 bumps (outside 9 AM–8 PM IST window or cap=0).`);
  }

  // Pass 2: Collect eligible leads for BOTH website pitches and Meta ads pitches,
  // then interleave them so every daily run sends a balanced mix of both.
  const websiteLeads = [];
  const adsLeads = [];
  const queuedPhones = new Set();

  for (const sheetName of sheetNames) {
    const isSheet1 = sheetName === 'Sector 17 Chandigarh';
    const rows = sheetRowsCache.get(sheetName) || [];
    if (rows.length === 0) continue;

    for (let index = 0; index < rows.length; index++) {
      const row = rows[index];
      const rowId = index + 2; // Row 2 onwards

      const businessName = row[0]?.trim();
      const rawPhone = row[1]?.trim();
      const existingWebsite = row[2]?.trim() || '';
      const category = row[4]?.trim() || '';
      const rating = row[5]?.trim() || '';

      // Column N (index 13) is "made websites" (Col K / index 10 on Sector 17 Chandigarh)
      const generatedWebsite = isSheet1 ? (row[10]?.trim() || '') : (row[13]?.trim() || '');
      // Column O (index 14) is "WhatsApp Status" (Col N / index 13 on Sector 17 Chandigarh)
      const whatsappStatus = isSheet1 ? (row[13]?.trim() || '') : (row[14]?.trim() || '');

      // 1. Determine pitch type: generated demo site -> website pitch; existing site -> ads pitch
      let pitchType = null;
      let targetUrl = '';
      if (generatedWebsite && generatedWebsite.startsWith('http')) {
        pitchType = 'website';
        targetUrl = generatedWebsite;
      } else if (existingWebsite && existingWebsite.startsWith('http')) {
        pitchType = 'ads';
        targetUrl = existingWebsite;
      } else {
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

      // 2b. P0 ICP filter: skip obvious chains, hotels, kiranas, junk
      if (!businessName || NON_ICP_REGEX.test(businessName)) {
        continue;
      }

      // 3. Must have a valid mobile number & must not already be contacted/queued on another tab
      if (!rawPhone) continue;
      const phoneCheck = normalizePhoneNumber(rawPhone);
      if (!phoneCheck.valid) continue;
      const digits10 = phoneCheck.digitsOnly.slice(-10);
      if (contactedPhones.has(digits10) || queuedPhones.has(digits10)) continue;
      queuedPhones.add(digits10);

      const lead = { sheetName, rowId, businessName, rawPhone, digits10, targetUrl, rating, category, pitchType };
      if (pitchType === 'website') websiteLeads.push(lead);
      else adsLeads.push(lead);
    }
  }

  console.log(`[Outreach Worker] Eligible pool: ${websiteLeads.length} website + ${adsLeads.length} ads = ${websiteLeads.length + adsLeads.length} total.`);

  // Interleave website & ads leads 1-for-1 (falls back to whichever pool still has leads)
  const queue = [];
  const maxPool = Math.max(websiteLeads.length, adsLeads.length);
  for (let i = 0; i < maxPool; i++) {
    if (i < websiteLeads.length) queue.push(websiteLeads[i]);
    if (i < adsLeads.length) queue.push(adsLeads[i]);
  }

  // Balanced, antifragile dispatch: fill explicit website & ads quotas independently
  // so skipping bad demos never starves website outreach into 0 Website + 5 Ads.
  const targetWeb = Math.ceil(maxLimit / 2);
  const targetAds = maxLimit - targetWeb;
  let totalDispatched = 0;
  let webSent = 0;
  let adsSent = 0;
  let consecutiveFailures = 0;
  const usedPhones = new Set();

  const tryDispatchLead = async (lead) => {
    const { sheetName, rowId, businessName, rawPhone, digits10, targetUrl, rating, category, pitchType } = lead;
    if (usedPhones.has(digits10)) return false;

    // P0 quality gates right before dispatch (only fetches URLs for top candidates)
    if (pitchType === 'website') {
      const demoCheck = await isDemoUrlClean(targetUrl);
      if (!demoCheck.ok) {
        console.log(`⏭️ Skipping demo "${businessName}": ${demoCheck.reason}`);
        return false;
      }
    } else if (pitchType === 'ads' && classifyTargetUrl(targetUrl) === 'real_site') {
      const siteCheck = await isAdsSiteIndian(targetUrl);
      if (!siteCheck.ok) {
        console.log(`⏭️ Skipping ads "${businessName}": ${siteCheck.reason}`);
        return false;
      }
    }

    console.log(`\n[Lead Match] [${pitchType.toUpperCase()}] "${sheetName}" Row ${rowId}: "${businessName}"`);
    console.log(`  - Target Phone: ${rawPhone}`);
    console.log(`  - Pitch URL: ${targetUrl}`);
    console.log(`  - Rating: ${rating}★ | Category: ${category}`);

    const result = await sendWhatsAppPitch(
      rawPhone,
      businessName,
      targetUrl,
      rating,
      category,
      rowId,
      sheetName,
      pitchType
    );

    if (result.disconnected) {
      console.error('❌ WhatsApp Gateway disconnected mid-run. Stopping immediately to protect remaining rows.');
      return 'DISCONNECTED';
    }

    if (result.success) {
      usedPhones.add(digits10);
      contactedPhones.add(digits10);
      consecutiveFailures = 0;
      totalDispatched++;
      if (pitchType === 'website') webSent++;
      else adsSent++;
      console.log(`✅ Dispatched [${pitchType.toUpperCase()}] (${totalDispatched}/${maxLimit} | Web: ${webSent}/${targetWeb}, Ads: ${adsSent}/${targetAds})`);

      if (totalDispatched < maxLimit) {
        const delaySec = Math.floor(Math.random() * 15) + 15;
        console.log(`⏳ Pacing pause: Waiting ${delaySec}s before next message...`);
        await sleep(delaySec * 1000);
      }
      return true;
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
      return false;
    }
  };

  let disconnected = false;
  // Pass A: fill Website quota (keeps scanning past bad demos until targetWeb clean sites sent)
  for (const lead of websiteLeads) {
    if (totalDispatched >= maxLimit || webSent >= targetWeb) break;
    const status = await tryDispatchLead(lead);
    if (status === 'DISCONNECTED') { disconnected = true; break; }
  }
  // Pass B: fill Ads quota
  if (!disconnected) {
    for (const lead of adsLeads) {
      if (totalDispatched >= maxLimit || adsSent >= targetAds) break;
      const status = await tryDispatchLead(lead);
      if (status === 'DISCONNECTED') { disconnected = true; break; }
    }
  }
  // Pass C: backfill any remaining slots from whichever pool still has clean leads
  if (!disconnected && totalDispatched < maxLimit) {
    for (const lead of [...websiteLeads, ...adsLeads]) {
      if (totalDispatched >= maxLimit) break;
      const status = await tryDispatchLead(lead);
      if (status === 'DISCONNECTED') break;
    }
  }

  console.log('\n========================================');
  console.log(`🎉 OUTREACH RUN COMPLETE! Total sent: ${totalDispatched} (Website: ${webSent}, Ads: ${adsSent}, Bumps: ${bumpsSent})`);
  console.log('========================================');
}

main().catch(console.error);
