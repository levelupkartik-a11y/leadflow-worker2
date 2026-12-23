const { composioExecute, withTimeout, normalizePhoneNumber } = require('./utils');

const SPREADSHEET_ID = '1fWDfzFew_vKfKErtoBzahlyDbG_NMvcZDpXPSDaMJ9k';

const SOCIAL_DOMAINS = [
  'instagram.com', 'facebook.com', 'fb.com', 'g.co', 'google.com',
  'zomato.com', 'swiggy.com', 'practo.com', 'justdial.com', 'indiamart.com', 'linktr.ee'
];

/**
 * Strips branch suffixes, SEO fluff, and city/sector spam; caps at 5 words.
 */
function sanitizeBusinessName(businessName) {
  if (!businessName) return 'there';
  let name = String(businessName)
    .split(/[-|,]/)[0]
    .replace(/\.{2,}.*$/, '')
    .replace(/\b(best|top|leading|#1|no\.?\s*1)\b.*$/i, '')
    .replace(/\bin\s+chandigarh\b.*$/i, '')
    .replace(/\bsector\s*\d+[a-z]?\b.*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!name) {
    name = String(businessName).split(/[-|,]/)[0].replace(/\s+/g, ' ').trim();
  }
  const words = name.split(' ').filter(Boolean);
  return (words.slice(0, 5).join(' ') || 'there').trim();
}

function getDomainOnly(url) {
  if (!url) return '';
  try {
    return new URL(url.startsWith('http') ? url : `https://${url}`).hostname.replace(/^www\./i, '').toLowerCase();
  } catch (e) {
    return String(url).replace(/^https?:\/\//i, '').replace(/^www\./i, '').split('/')[0].toLowerCase();
  }
}

function classifyTargetUrl(url) {
  const host = getDomainOnly(url);
  if (!host) return 'social';
  if (SOCIAL_DOMAINS.some(d => host === d || host.endsWith(`.${d}`))) {
    return 'social';
  }
  return 'real_site';
}

function getSocialLabel(url) {
  const host = getDomainOnly(url);
  if (host.includes('instagram.com')) return 'an Instagram page';
  if (host.includes('facebook.com') || host.includes('fb.com')) return 'a Facebook page';
  if (host.includes('g.co') || host.includes('google.com')) return 'a Google link';
  return 'a listing link';
}

/**
 * Builds a short, natural 1-line opener (no link in message #1).
 */
function buildOpenerMessage(businessName) {
  const cleanName = sanitizeBusinessName(businessName);
  return `Hey, is this ${cleanName}?`;
}

/**
 * Builds tight 2-line plain-English follow-up copy for WhatsApp (zero emojis, zero buzzwords).
 */
function buildWhatsAppPitch(businessName, targetUrl, rating = '', category = '', pitchType = 'website', sheetName = '') {
  const cleanName = sanitizeBusinessName(businessName);

  if (pitchType === 'ads') {
    if (classifyTargetUrl(targetUrl) === 'social') {
      const socialLabel = getSocialLabel(targetUrl);
      return `Sorry, I am not a customer. Saw ${cleanName} only has ${socialLabel} on Google, no website yet.
We make simple websites and run Instagram ads in Chandigarh. Want to know more, or leave it?`;
    }
    const domainOnly = getDomainOnly(targetUrl);
    return `Sorry, I am not a customer. Saw your website ${domainOnly} and had 2 simple Instagram ad ideas to get more calls for ${cleanName}.
Should I send them here, or leave it?`;
  }

  return `Sorry, I am not a customer. Saw ${cleanName} had no website on Google, so I made a quick demo for you: ${targetUrl}
This is just a basic sample, real one looks much better. Want to see it, or not needed?`;
}

/**
 * Builds reception/front-desk handoff copy asking to pass along to the owner.
 */
function buildReceptionFollowUp(businessName, targetUrl, pitchType = 'website') {
  const cleanName = sanitizeBusinessName(businessName);
  if (pitchType === 'ads') {
    return `This message is for the owner, not a booking. I have 2 simple ad ideas for ${cleanName}.
Can you tell the owner, or share their number?`;
  }
  return `This message is for the owner, not a booking. I made a sample website for ${cleanName}: ${targetUrl}
Can you share this with the owner, or give me their number?`;
}

/**
 * Builds 1-line Day-2 bump copy (fired once ~44h after followup_sent with zero reply).
 */
function buildBumpMessage(businessName, pitchType = 'website') {
  const cleanName = sanitizeBusinessName(businessName);
  if (pitchType === 'ads') {
    return `Should I send those 2 ad ideas for ${cleanName}, or not needed right now?`;
  }
  return `Should I delete ${cleanName}'s demo website, or keep it open for 2 more days?`;
}

/**
 * Checks if the Cloud WhatsApp Gateway is currently connected.
 */
async function checkGatewayConnected() {
  if (!process.env.WHATSAPP_API_URL || process.env.DRY_RUN_WHATSAPP === 'true') {
    return { connected: true, skipped: true };
  }
  const baseUrl = process.env.WHATSAPP_API_URL.replace(/\/(send|status|health)?$/, '');
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await withTimeout(fetch(`${baseUrl}/status`), 25000, 'Gateway /status');
      const json = await res.json();
      if (json.connected) {
        return { connected: true, state: json.state, phone: json.phone };
      }
      if (attempt < 3 && json.state === 'connecting') {
        console.log(`[Step 8] Gateway is connecting, waiting 15s before retry (${attempt}/2)...`);
        await new Promise(r => setTimeout(r, 15000));
        continue;
      }
      return { connected: false, state: json.state, phone: json.phone, lastError: json.lastError };
    } catch (err) {
      if (attempt === 1) {
        await new Promise(r => setTimeout(r, 5000));
        continue;
      }
      return { connected: false, error: err.message };
    }
  }
}

/**
 * Dispatches WhatsApp message across available providers with graceful fallback.
 */
async function sendWhatsAppPitch(phone, businessName, targetUrl, rating = '', category = '', rowId = null, sheetName = null, pitchType = 'website') {
  console.log(`[Step 8] Starting WhatsApp outreach (${pitchType.toUpperCase()} PITCH) for "${businessName}"...`);

  // Test mode safeguard: if TEST_OUTREACH_PHONE is set, divert outgoing message
  let dispatchPhone = phone;
  const isTestMode = !!process.env.TEST_OUTREACH_PHONE;
  if (isTestMode) {
    console.log(`[Step 8] ⚠️ TEST MODE ACTIVE: Diverting message from "${phone}" to personal test number "${process.env.TEST_OUTREACH_PHONE}"`);
    dispatchPhone = process.env.TEST_OUTREACH_PHONE;
  }

  // 1. Phone number validation
  const phoneInfo = normalizePhoneNumber(dispatchPhone);
  if (!phoneInfo.valid) {
    console.log(`[Step 8] Skipping WhatsApp: ${phoneInfo.reason} (Raw: "${dispatchPhone}")`);
    if (rowId && sheetName && !isTestMode) {
      await updateWhatsAppSheetStatus(sheetName, rowId, `SKIPPED: ${phoneInfo.reason}`);
    }
    return { success: false, skipped: true, reason: phoneInfo.reason };
  }

  // 2. Validate URL (if website pitch, requires valid live url)
  if (pitchType === 'website' && (!targetUrl || !targetUrl.startsWith('http'))) {
    console.log(`[Step 8] Skipping WhatsApp: Invalid or missing live website URL ("${targetUrl}")`);
    if (rowId && sheetName && !isTestMode) {
      await updateWhatsAppSheetStatus(sheetName, rowId, 'SKIPPED: No live website URL');
    }
    return { success: false, skipped: true, reason: 'No live website URL' };
  }

  const useOpener = process.env.OUTREACH_OPENER !== 'false';
  const followUpText = buildWhatsAppPitch(businessName, targetUrl, rating, category, pitchType, sheetName);
  const receptionFollowUpText = buildReceptionFollowUp(businessName, targetUrl, pitchType);
  const messageText = useOpener ? buildOpenerMessage(businessName) : followUpText;
  console.log(`[Step 8] Target Phone: ${phoneInfo.formatted}`);
  console.log(`[Step 8] Message Preview (${useOpener ? 'OPENER' : 'FULL PITCH'}):\n---\n${messageText}\n---`);

  // 3. Provider Dispatch Logic
  let dispatchResult = null;

  // Check for Dry Run mode
  if (process.env.DRY_RUN_WHATSAPP === 'true') {
    console.log('[Step 8] [DRY RUN] DRY_RUN_WHATSAPP is enabled. Simulated successful dispatch.');
    dispatchResult = { success: true, simulated: true, provider: 'dry-run' };
  }

  // Provider A: Free Cloud-Hosted WhatsApp Gateway (Sends from your real phone number via Baileys)
  else if (process.env.WHATSAPP_API_URL) {
    try {
      console.log('[Step 8] Sending via Free Cloud WhatsApp Gateway...');
      const targetUrl = process.env.WHATSAPP_API_URL.endsWith('/send')
        ? process.env.WHATSAPP_API_URL
        : `${process.env.WHATSAPP_API_URL.replace(/\/$/, '')}/send`;

      const headers = { 'Content-Type': 'application/json' };
      if (process.env.WHATSAPP_TOKEN) {
        headers['x-api-key'] = process.env.WHATSAPP_TOKEN;
      }

      const res = await withTimeout(
        fetch(targetUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            token: process.env.WHATSAPP_TOKEN,
            to: phoneInfo.digitsOnly,
            message: messageText,
            body: messageText,
            ...(useOpener ? {
              followUp: followUpText,
              leadMeta: { businessName, targetUrl, pitchType, sheetName, rowId, receptionFollowUp: receptionFollowUpText }
            } : {})
          })
        }),
        30000,
        'Free Cloud WhatsApp Gateway'
      );
      const json = await res.json();
      if (!res.ok || json.success === false) {
        const errMsg = json.error || JSON.stringify(json);
        if (json.skipped) {
          if (rowId && sheetName && !isTestMode) {
            await updateWhatsAppSheetStatus(sheetName, rowId, `SKIPPED: ${errMsg}`);
          }
          return { success: false, skipped: true, reason: errMsg };
        }
        const isDisconnected = res.status === 503 || errMsg.toLowerCase().includes('not connected');
        if (isDisconnected) {
          return { success: false, disconnected: true, error: errMsg };
        }
        throw new Error(errMsg);
      }
      dispatchResult = { success: true, provider: 'cloud-gateway', messageId: json.messageId };
    } catch (err) {
      console.error('[Step 8] Free Cloud WhatsApp Gateway failed:', err.message);
      dispatchResult = { success: false, error: err.message };
    }
  }

  // Provider B: Meta WhatsApp Cloud API (Graph API)
  else if (process.env.WHATSAPP_ACCESS_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID) {
    try {
      console.log('[Step 8] Sending via Meta WhatsApp Cloud API...');
      const graphUrl = `https://graph.facebook.com/v20.0/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`;

      const cleanName = businessName
        ? businessName.split('-')[0].split('|')[0].split(',')[0].trim()
        : 'there';

      const templateName = (pitchType === 'ads')
        ? (process.env.WHATSAPP_ADS_TEMPLATE || 'leadflow_ads_pitch')
        : (process.env.WHATSAPP_WEBSITE_TEMPLATE || 'leadflow_website_pitch');

      const useTemplate = process.env.WHATSAPP_USE_TEXT !== 'true';

      const requestBody = useTemplate ? {
        messaging_product: 'whatsapp',
        to: phoneInfo.digitsOnly,
        type: 'template',
        template: {
          name: templateName,
          language: { code: process.env.WHATSAPP_TEMPLATE_LANG || 'en_US' },
          components: [
            {
              type: 'body',
              parameters: [
                { type: 'text', text: cleanName },
                { type: 'text', text: targetUrl || 'https://leadfirstai.com' }
              ]
            }
          ]
        }
      } : {
        messaging_product: 'whatsapp',
        to: phoneInfo.digitsOnly,
        type: 'text',
        text: { body: messageText }
      };

      const res = await withTimeout(
        fetch(graphUrl, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${process.env.WHATSAPP_ACCESS_TOKEN}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(requestBody)
        }),
        30000,
        'Meta WhatsApp API'
      );
      const json = await res.json();
      if (!res.ok) throw new Error(json.error?.message || JSON.stringify(json));
      dispatchResult = { success: true, provider: 'meta-cloud-api', messageId: json.messages?.[0]?.id };
    } catch (err) {
      console.error('[Step 8] Meta WhatsApp Cloud API failed:', err.message);
      dispatchResult = { success: false, error: err.message };
    }
  }

  // Provider C: Composio WhatsApp Tool
  else if (process.env.COMPOSIO_API_KEY && process.env.ENABLE_COMPOSIO_WHATSAPP === 'true') {
    try {
      console.log('[Step 8] Sending via Composio WhatsApp Tool...');
      const composioRes = await composioExecute('WHATSAPP_SEND_MESSAGE', {
        recipient: phoneInfo.digitsOnly,
        message: messageText
      });
      dispatchResult = { success: true, provider: 'composio', data: composioRes };
    } catch (err) {
      console.warn('[Step 8] Composio WhatsApp Tool execution returned:', err.message);
      dispatchResult = { success: false, error: err.message };
    }
  }

  // Provider D: Fallback Simulator Mode (Safe default when no active credentials configured)
  else {
    console.log('[Step 8] No active live WhatsApp credentials found in environment. Running in SIMULATOR mode.');
    dispatchResult = {
      success: true,
      simulated: true,
      provider: 'simulator',
      note: 'To send live messages, set WHATSAPP_ACCESS_TOKEN & WHATSAPP_PHONE_NUMBER_ID or DRY_RUN_WHATSAPP=true'
    };
  }

  // 4. Update status in Google Sheet (never overwrite real status with SIMULATED or in test mode)
  if (rowId && sheetName && !dispatchResult.simulated && !isTestMode) {
    const sentLabel = useOpener ? 'OPENER_SENT' : 'SENT';
    const statusText = dispatchResult.success
      ? sentLabel
      : `FAILED: ${dispatchResult.error || 'Unknown error'}`;

    await updateWhatsAppSheetStatus(sheetName, rowId, statusText);
  }

  return dispatchResult;
}

/**
 * Dispatches a 1-line Day-2 bump without re-arming awaiting_reply on the gateway.
 */
async function sendWhatsAppBump(phone, businessName, pitchType = 'website', rowId = null, sheetName = null) {
  console.log(`[Step 8] Sending Day-2 bump (${pitchType.toUpperCase()}) for "${businessName}"...`);
  let dispatchPhone = phone;
  const isTestMode = !!process.env.TEST_OUTREACH_PHONE;
  if (isTestMode) {
    console.log(`[Step 8] ⚠️ TEST MODE ACTIVE: Diverting bump from "${phone}" to "${process.env.TEST_OUTREACH_PHONE}"`);
    dispatchPhone = process.env.TEST_OUTREACH_PHONE;
  }

  const phoneInfo = normalizePhoneNumber(dispatchPhone);
  if (!phoneInfo.valid) {
    return { success: false, skipped: true, reason: phoneInfo.reason };
  }

  const messageText = buildBumpMessage(businessName, pitchType);
  console.log(`[Step 8] Bump Preview:\n---\n${messageText}\n---`);

  if (process.env.DRY_RUN_WHATSAPP === 'true') {
    return { success: true, simulated: true, provider: 'dry-run' };
  }

  if (!process.env.WHATSAPP_API_URL) {
    return { success: true, simulated: true, provider: 'simulator' };
  }

  try {
    const sendUrl = process.env.WHATSAPP_API_URL.endsWith('/send')
      ? process.env.WHATSAPP_API_URL
      : `${process.env.WHATSAPP_API_URL.replace(/\/$/, '')}/send`;
    const headers = { 'Content-Type': 'application/json' };
    if (process.env.WHATSAPP_TOKEN) {
      headers['x-api-key'] = process.env.WHATSAPP_TOKEN;
    }

    const res = await withTimeout(
      fetch(sendUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          token: process.env.WHATSAPP_TOKEN,
          to: phoneInfo.digitsOnly,
          message: messageText,
          body: messageText
        })
      }),
      30000,
      'Free Cloud WhatsApp Gateway Bump'
    );
    const json = await res.json();
    if (!res.ok || json.success === false) {
      const errMsg = json.error || JSON.stringify(json);
      if (json.skipped) return { success: false, skipped: true, reason: errMsg };
      const isDisconnected = res.status === 503 || errMsg.toLowerCase().includes('not connected');
      if (isDisconnected) return { success: false, disconnected: true, error: errMsg };
      throw new Error(errMsg);
    }

    const bumpIso = new Date().toISOString();
    if (rowId && sheetName && !isTestMode) {
      await updateWhatsAppSheetStatus(sheetName, rowId, `BUMP_SENT:${bumpIso}`);
    }
    return { success: true, provider: 'cloud-gateway', messageId: json.messageId, bumpSentAt: bumpIso };
  } catch (err) {
    console.error('[Step 8] Day-2 bump failed:', err.message);
    return { success: false, error: err.message };
  }
}

/**
 * Updates Google Sheet with WhatsApp outreach status and updates Status column to Outreached/Pitched.
 */
async function updateWhatsAppSheetStatus(sheetName, rowId, statusText) {
  try {
    const isSheet1 = sheetName === 'Sector 17 Chandigarh';
    const statusCol = isSheet1 ? 'N' : 'O';

    // 1. Ensure header exists
    await composioExecute('GOOGLESHEETS_BATCH_UPDATE', {
      spreadsheet_id: SPREADSHEET_ID,
      sheet_name: sheetName,
      first_cell_location: `${statusCol}1`,
      value_input_option: 'RAW',
      values: [['WhatsApp Status']]
    });

    // 2. Write status to row
    await composioExecute('GOOGLESHEETS_BATCH_UPDATE', {
      spreadsheet_id: SPREADSHEET_ID,
      sheet_name: sheetName,
      first_cell_location: `${statusCol}${rowId}`,
      value_input_option: 'RAW',
      values: [[statusText]]
    });

    // 3. For Sheet 2+, if sent/opener_sent/followup_sent/simulated, update Column H ("Status") to "Outreached"
    if (!isSheet1 && (
      statusText === 'SENT' ||
      statusText === 'OPENER_SENT' ||
      statusText.startsWith('FOLLOWUP_SENT') ||
      statusText.startsWith('SIMULATED')
    )) {
      await composioExecute('GOOGLESHEETS_BATCH_UPDATE', {
        spreadsheet_id: SPREADSHEET_ID,
        sheet_name: sheetName,
        first_cell_location: `H${rowId}`,
        value_input_option: 'RAW',
        values: [['Outreached']]
      });
    }

    console.log(`[Step 8] Successfully recorded WhatsApp status ("${statusText}") in Sheet "${sheetName}" row ${rowId}.`);
  } catch (err) {
    console.warn(`[Step 8] Failed to update WhatsApp status in Google Sheet:`, err.message);
  }
}

module.exports = {
  normalizePhoneNumber,
  sanitizeBusinessName,
  classifyTargetUrl,
  getDomainOnly,
  getSocialLabel,
  buildOpenerMessage,
  buildWhatsAppPitch,
  buildReceptionFollowUp,
  buildBumpMessage,
  checkGatewayConnected,
  sendWhatsAppPitch,
  sendWhatsAppBump,
  updateWhatsAppSheetStatus
};
