const fs = require('fs');
const path = require('path');
const cheerio = require('cheerio');
const Replicate = require('replicate');
const { GoogleGenAI } = require('@google/genai');

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const replicate = new Replicate({ auth: process.env.REPLICATE_API_TOKEN });

const BANNED_GENERIC_CURATED_TOKENS = [
  '01_modern_workspace',
  '02_consultation_meeting',
  '03_technician_tools'
];

const OFFICE_OR_REPAIR_REGEX = /\b(office|coworking|workspace|it|software|tech\s+company|consult|consulting|consultant|agency|architect|accountant|legal|law|advocate|repair|mechanic|plumb|plumber|electrician|hardware|technician|service\s+center|denting|painting|electronics|auto|motor|car\s|garage|workshop|mobile\s+repair)/i;

let pollinationsDisabled = false;

function isOfficeOrRepairBiz(researchData) {
  const category = Array.isArray(researchData?.category)
    ? researchData.category.join(' ')
    : String(researchData?.category || '');
  const title = String(researchData?.title || researchData?.name || '');
  return OFFICE_OR_REPAIR_REGEX.test(`${category} ${title}`);
}

function getFallbackBucketKey(templateId, researchData) {
  const text = `${researchData?.category || ''} ${researchData?.title || researchData?.name || ''}`.toLowerCase();
  if (templateId === 'healthcare-dental' || templateId === 'New folder (4)' || templateId === 'beauty and salon' || templateId === 'realestate') {
    return templateId;
  }
  if (/\b(gym|fitness|crossfit|workout|yoga|pilates|health club|bodybuilding|zumba)\b/i.test(text)) return 'fitness';
  if (/\b(denting|painting|electronics|auto|motor|car\s|bike|tyre|garage|workshop|mobile|repair|mechanic|hardware)\b/i.test(text)) return 'auto';
  if (/\b(store|shop|retail|mart|boutique|clothing|apparel|garment|jewel|furniture|tailor|export|export|grocery)\b/i.test(text)) return 'retail';
  if (isOfficeOrRepairBiz(researchData)) return 'New folder (5)';
  return 'general';
}

async function processImages(researchData, copyData, buildDir, templateId) {
  console.log('[Step 5] Starting Image Pipeline...');

  if (templateId === 'Landingpagetemplate') {
    await processReactImages(researchData, copyData, buildDir);
    return;
  }

  // Helper to sanitize filenames in a directory to prevent URL/path issues
  function sanitizeFolderFilenames(dir) {
    if (!fs.existsSync(dir)) return;
    try {
      const files = fs.readdirSync(dir);
      files.forEach(file => {
        const ext = path.extname(file);
        const base = path.basename(file, ext);
        // Replace spaces, dots, ellipses, and other special chars with a clean underscore
        let sanitizedBase = base
          .replace(/[\s\.…\-\+]+/g, '_')
          .replace(/[^a-zA-Z0-9_]/g, '')
          .replace(/_+/g, '_')
          .replace(/^_+|_+$/g, '');
        if (!sanitizedBase) sanitizedBase = 'image_' + Date.now();
        
        const newName = sanitizedBase + ext.toLowerCase();
        if (newName !== file) {
          const oldPath = path.join(dir, file);
          const newPath = path.join(dir, newName);
          fs.renameSync(oldPath, newPath);
          console.log(`[Sanitizer] Renamed curated file: ${file} -> ${newName}`);
        }
      });
    } catch (err) {
      console.warn(`[Sanitizer] Warning: Failed to sanitize folder ${dir}:`, err.message);
    }
  }

  // Automatically sanitize both source template and build directory copies of the curated folder
  const sourceCuratedPath = path.join(__dirname, '..', 'templates', templateId, 'assets', 'curated');
  const buildCuratedPath = path.join(buildDir, 'assets', 'curated');

  sanitizeFolderFilenames(sourceCuratedPath);
  sanitizeFolderFilenames(buildCuratedPath);

  // Load curated files dynamically if they exist.
  // For `New folder (5)`, skip generic curated stock photos for fitness/auto/retail/general
  // so gyms, auto shops, and stores get category-specific Unsplash photos instead of
  // `04_business_building.jpg` or generic office images.
  let curatedImages = [];
  const fallbackBucket = getFallbackBucketKey(templateId, researchData);
  const skipGenericFolder = templateId === 'New folder (5)' && fallbackBucket !== 'New folder (5)';
  const allowGenericCurated = !skipGenericFolder && isOfficeOrRepairBiz(researchData);
  if (!skipGenericFolder && fs.existsSync(buildCuratedPath)) {
    try {
      const files = fs.readdirSync(buildCuratedPath);
      const filtered = files
        .filter(f => f.match(/\.(jpe?g|png|webp|gif)$/i))
        .filter(f => allowGenericCurated || !BANNED_GENERIC_CURATED_TOKENS.some(tok => f.toLowerCase().includes(tok)))
        .map(f => `assets/curated/${f}`)
        .sort();
      curatedImages = (templateId === 'New folder (5)' && filtered.length < 2) ? [] : filtered;
      console.log(`[Step 5] Loaded ${curatedImages.length} curated images for template ${templateId} (bucket=${fallbackBucket}, allowGenericCurated=${allowGenericCurated}):`, curatedImages);
    } catch (err) {
      console.warn(`[Step 5] Failed to read curated files:`, err.message);
    }
  }
  let curatedIndex = 0;

  // Helper to format prompt placing the specific context/cuisine at the absolute front
  function formatPipelinePrompt(baseText, contextText, categoryList) {
    const cleanContext = (contextText || '').replace(/[^a-zA-Z0-9\s,\-\'&]/g, '').trim().substring(0, 80);
    const cleanCategories = (Array.isArray(categoryList) ? categoryList.join(', ') : String(categoryList || '')).trim();

    // Determine the primary focus
    let mainFocus = baseText;
    if (cleanContext && cleanContext.length > 3) {
      mainFocus = cleanContext;
    }

    // Keep it concise and direct for Pollinations AI
    return `Professional high-end stock photo of ${mainFocus}, styled in the aesthetic of a premium ${cleanCategories}, warm ambient lighting, highly detailed, photorealistic, 4k`;
  }

  const CURATED_FALLBACKS = {
    'healthcare-dental': [
      'https://images.unsplash.com/photo-1629909613654-28e377c37b09?q=80&w=1200', // Modern clinic lobby
      'https://images.unsplash.com/photo-1588776814546-1ffcf47267a5?q=80&w=1200', // Dentist chair / professional setting
      'https://images.unsplash.com/photo-1606811841689-23dfddce3e95?q=80&w=1200', // Dental office tools / tech
      'https://images.unsplash.com/photo-1598256989800-fe5f95da9787?q=80&w=1200', // Clean patient room
      'https://images.unsplash.com/photo-1576091160399-112ba8d25d1d?q=80&w=1200', // Doctor consulting patient
      'https://images.unsplash.com/photo-1622253692010-333f2da6031d?q=80&w=1200', // Close-up of medical scanner
      'https://images.unsplash.com/photo-1516549655169-df83a0774514?q=80&w=1200'  // Modern laboratory/tools
    ],
    'New folder (4)': [
      'https://images.unsplash.com/photo-1517248135467-4c7edcad34c4?q=80&w=1200', // Restaurant interior
      'https://images.unsplash.com/photo-1504674900247-0877df9cc836?q=80&w=1200', // Delicious plate
      'https://images.unsplash.com/photo-1565299624946-b28f40a0ae38?q=80&w=1200', // Pizza
      'https://images.unsplash.com/photo-1544025162-d76694265947?q=80&w=1200'  // Burger
    ],
    'beauty and salon': [
      'https://images.unsplash.com/photo-1560750588-73207b1ef5b8?q=80&w=1200', // Spa room
      'https://images.unsplash.com/photo-1522337360788-8b13dee7a37e?q=80&w=1200', // Salon wash
      'https://images.unsplash.com/photo-1607604276583-eef5d076aa5f?q=80&w=1200', // Manicure
      'https://images.unsplash.com/photo-1512290923902-8a9f81dc236c?q=80&w=1200'  // Facial
    ],
    'realestate': [
      'https://images.unsplash.com/photo-1564013799919-ab600027ffc6?q=80&w=1200', // House exterior
      'https://images.unsplash.com/photo-1600585154340-be6161a56a0c?q=80&w=1200', // Kitchen
      'https://images.unsplash.com/photo-1600607687939-ce8a6c25118c?q=80&w=1200', // Living room
      'https://images.unsplash.com/photo-1600566753190-17f0baa2a6c3?q=80&w=1200'  // Bathroom
    ],
    'New folder (5)': [
      'https://images.unsplash.com/photo-1497366216548-37526070297c?q=80&w=1200', // Modern workspace/office
      'https://images.unsplash.com/photo-1454165804606-c3d57bc86b40?q=80&w=1200', // Consultation / business meeting
      'https://images.unsplash.com/photo-1486406146926-c627a92ad1ab?q=80&w=1200', // Modern skyscraper exterior
      'https://images.unsplash.com/photo-1434030216411-0b793f4b4173?q=80&w=1200'  // Desk/writing/planning
    ],
    'fitness': [
      'https://images.unsplash.com/photo-1534438327276-14e5300c3a48?q=80&w=1200', // Gym floor
      'https://images.unsplash.com/photo-1517836357463-d25dfeac3438?q=80&w=1200', // Weights / barbell training
      'https://images.unsplash.com/photo-1571902943202-507ec2618e8f?q=80&w=1200', // Modern fitness studio
      'https://images.unsplash.com/photo-1540497077202-7c8a3999166f?q=80&w=1200'  // Cardio & strength equipment
    ],
    'retail': [
      'https://images.unsplash.com/photo-1441986300917-64674bd600d8?q=80&w=1200', // Clean retail boutique
      'https://images.unsplash.com/photo-1472851294608-062f824d29cc?q=80&w=1200', // Storefront display
      'https://images.unsplash.com/photo-1555529669-e69e7aa0ba9a?q=80&w=1200', // Retail interior aisles
      'https://images.unsplash.com/photo-1567401893414-76b7b1e5a7a5?q=80&w=1200'  // Organized merchandise
    ],
    'auto': [
      'https://images.unsplash.com/photo-1486262715619-67b85e0b08d3?q=80&w=1200', // Auto workshop / parts
      'https://images.unsplash.com/photo-1619642751034-765dfdf7c58e?q=80&w=1200', // Car maintenance bay
      'https://images.unsplash.com/photo-1581092160607-ee22621dd758?q=80&w=1200', // Electronics / technical bench
      'https://images.unsplash.com/photo-1503376780353-7e6692767b70?q=80&w=1200'  // Clean automotive exterior
    ],
    'general': [
      'https://images.unsplash.com/photo-1486406146926-c627a92ad1ab?q=80&w=1200', // Modern commercial building
      'https://images.unsplash.com/photo-1497366811353-6870744d04b2?q=80&w=1200', // Clean bright interior
      'https://images.unsplash.com/photo-1521791136064-7986c2920216?q=80&w=1200', // Customer service handshake
      'https://images.unsplash.com/photo-1556742049-0cfed4f6a45d?q=80&w=1200'  // Local business counter
    ]
  };

  const files = fs.readdirSync(buildDir);
  const htmlFiles = files.filter(f => f.endsWith('.html'));

  let availablePhotos = [...(researchData.photos || [])];

  for (const file of htmlFiles) {
    const filePath = path.join(buildDir, file);
    const htmlContent = fs.readFileSync(filePath, 'utf8');
    const $ = cheerio.load(htmlContent);
    const images = $('img');

    if (images.length === 0) continue;

    console.log(`Processing ${images.length} images in ${file}...`);
    const sleep = ms => new Promise(r => setTimeout(r, ms));

    for (let i = 0; i < images.length; i++) {
      await sleep(6000); // Sleep for 6 seconds to respect rate limits
      const img = $(images[i]);
      const imgId = img.attr('id') || `img-${i}`;
      // Enhanced context extraction
      let contextText = img.parent().text().trim();
      if (!contextText) contextText = img.parent().parent().text().trim();
      contextText = contextText.replace(/\s+/g, ' ').trim().substring(0, 100);
      const parentHtml = img.parent().html()?.slice(0, 300) || '';
      
      let basePrompt = '';
      let finalUrl = '';
      let isUnsplashDirect = false;

      const parentHtmlLower = parentHtml.toLowerCase();
      const contextLower = contextText.toLowerCase();

      // Check if it is a client avatar specifically
      const isAvatar = img.hasClass('author-avatar') || 
                       img.hasClass('avatar') ||
                       parentHtmlLower.includes('author-avatar') || 
                       parentHtmlLower.includes('testimonial') ||
                       contextLower.includes('client') || 
                       contextLower.includes('review') ||
                       contextLower.includes('avatar');

      // --- CURATED LOCAL IMAGE FOLDER CONVENTION ---
      // If a curated folder has files, we dynamically map them to people-facing/branded slots.
      if (curatedImages.length > 0) {
        if (isAvatar) {
          // Testimonial avatars: Use professional, generic portrait headshots from Unsplash (Option A)
          const avatarList = [
            'https://images.unsplash.com/photo-1534528741775-53994a69daeb?q=80&w=400',
            'https://images.unsplash.com/photo-1544005313-94ddf0286df2?q=80&w=400',
            'https://images.unsplash.com/photo-1507003211169-0a1dd7228f2d?q=80&w=400',
            'https://images.unsplash.com/photo-1494790108377-be9c29b29330?q=80&w=400',
            'https://images.unsplash.com/photo-1500648767791-00dcc994a43e?q=80&w=400'
          ];
          const avatarUrl = avatarList[i % avatarList.length];
          basePrompt = `Client avatar portrait`;
          finalUrl = avatarUrl;
          isUnsplashDirect = true;
          console.log(`Slot ${imgId} -> Curated Client Avatar (Option A): ${finalUrl}`);
        } else {
          // General people/branded/lobby/gallery slot: map dynamically from the local curated folder
          const localFile = curatedImages[curatedIndex % curatedImages.length];
          curatedIndex++;

          img.attr('src', localFile);
          img.removeAttr('srcset');
          console.log(`Slot ${imgId} -> Mapped to Curated Local Photo: ${localFile}`);
          continue; // Skip Groq matching, Pollinations, and download pipeline
        }
      }

      let decision;
      if (!isAvatar) {
        const prompt = `
You need to pick or generate the best image for a specific slot on a website.
Business Name: ${researchData.title}
Category: ${researchData.category}
Image Slot Context (Surrounding Text/HTML):
${contextText}
${parentHtml}

Available Real Photos from the Business:
${availablePhotos.map((url, idx) => `[ID: ${idx}] ${url}`).join('\n')}

Task: Decide if one of the real photos fits this slot perfectly. If so, return its ID. If no real photo fits, or there are no photos left, you must provide a detailed prompt to generate a high-quality, realistic stock photo.

CRITICAL RULE: The generation_prompt MUST strictly and directly reflect the specific heading or text of this section.
- If the section mentions "Chinese Cuisine", the prompt MUST explicitly describe "Chinese food, stir-fry, noodles".
- If it mentions "Non-Vegetarian", it MUST describe a "meat dish".
- DO NOT use generic prompts. Tailor the visual exactly to the text context.

Output strictly as JSON:
{
  "action": "use_real_photo" | "generate_new",
  "selected_photo_id": <number or null>,
  "generation_prompt": "<detailed prompt if action is generate_new, else null>"
}
`;

        try {
          const { withTimeout } = require('./utils');
          const json = await withTimeout((async () => {
            const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
              method: 'POST',
              headers: {
                'Authorization': `Bearer ${process.env.GROQ_API_KEY}`,
                'Content-Type': 'application/json'
              },
              body: JSON.stringify({
                model: 'openai/gpt-oss-20b',
                messages: [{ role: 'user', content: prompt }],
                response_format: { type: 'json_object' }
              })
            });
            if (!res.ok) {
              const errorText = await res.text();
              throw new Error(`HTTP ${res.status}: ${errorText}`);
            }
            return await res.json();
          })(), 60000, 'Groq image prompt selection');
          
          decision = JSON.parse(json.choices[0].message.content);
        } catch (err) {
          console.warn(`Groq matching failed for slot ${imgId}, defaulting to generate.`);
          decision = { action: 'generate_new', generation_prompt: `A professional stock photo matching the text: ${contextText.slice(0, 50)}` };
        }

        basePrompt = '';
        finalUrl = '';

        if (decision.action === 'generate_new' && (!decision.generation_prompt || decision.generation_prompt === 'null')) {
           decision.generation_prompt = `High quality, professional stock photography of ${researchData.category}, matching text: ${contextText.slice(0, 100)}`;
        }

        isUnsplashDirect = false;

        if (decision.action === 'use_real_photo' && decision.selected_photo_id !== null && availablePhotos[decision.selected_photo_id]) {
          const originalUrl = availablePhotos[decision.selected_photo_id];
          console.log(`Slot ${imgId} -> Real Photo [${decision.selected_photo_id}]`);
          try {
            if (process.env.REPLICATE_API_TOKEN) {
              console.log(`Enhancing photo with Real-ESRGAN...`);
              const { withTimeout } = require('./utils');
              const output = await withTimeout(
                replicate.run(
                  "nightmareai/real-esrgan:42fed1c4974146d4d2414e2be2c5277c7fcf05fcc3a73abf41610695738c1d7b",
                  { input: { image: originalUrl, scale: 2 } }
                ),
                90000,
                'Replicate Real-ESRGAN'
              );
              finalUrl = output;
            } else {
              finalUrl = originalUrl;
            }
          } catch (e) {
            console.warn('Real-ESRGAN failed, using original.', e.message);
            finalUrl = originalUrl;
          }
        } else {
          const fallbackBucketKey = getFallbackBucketKey(templateId, researchData);
          if (templateId === 'healthcare-dental' || pollinationsDisabled || (templateId === 'New folder (5)' && !allowGenericCurated)) {
            const list = CURATED_FALLBACKS[fallbackBucketKey] || CURATED_FALLBACKS['general'];
            finalUrl = list[i % list.length];
            isUnsplashDirect = true;
            console.log(`Slot ${imgId} -> Curated Unsplash (${fallbackBucketKey}): ${finalUrl}`);
          } else {
            let rawPrompt = (decision.generation_prompt || '').replace(/\s+/g, ' ').trim();
            if (!rawPrompt || rawPrompt === 'null') {
               rawPrompt = contextText || (Array.isArray(researchData.category) ? researchData.category.join(' ') : String(researchData.category || ''));
            }
            basePrompt = formatPipelinePrompt(rawPrompt, contextText, researchData.category);
            console.log(`Slot ${imgId} -> Generating New: ${basePrompt}`);
            const encodedPrompt = encodeURIComponent(basePrompt);
            const seed = Math.floor(Math.random() * 1000000);
            finalUrl = `https://image.pollinations.ai/prompt/${encodedPrompt}?nologo=true&seed=${seed}`;
          }
        }
      }

      // -----------------------------------------------------------------------
      // Download with retry — images MUST be local files on Cloudflare Pages.
      // We never fall back to a live remote URL; that causes broken images on
      // the deployed site when Pollinations is slow or rate-limits the browser.
      // -----------------------------------------------------------------------
      const assetsDir = path.join(buildDir, 'assets');
      if (!fs.existsSync(assetsDir)) fs.mkdirSync(assetsDir, { recursive: true });

      const localFilename = `assets/img-${Date.now()}-${i}.jpg`;
      const localPath = path.join(buildDir, localFilename);

      const MAX_ATTEMPTS = (isUnsplashDirect || pollinationsDisabled) ? 1 : 3;
      let downloaded = false;
      let attempt = 1;

      for (attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        if (!isUnsplashDirect && pollinationsDisabled) {
          console.warn(`  Pollinations disabled for this run; skipping directly to Unsplash fallback for slot ${imgId}.`);
          break;
        }
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 60000); // 60s timeout for full download

        try {
          // On retries, generate a fresh Pollinations URL with a simplified prompt
          if (attempt > 1 && basePrompt) {
            const retryPrompt = `Professional photo of ${researchData.category} representing ${contextText.slice(0, 60)}`;
            const retryEncoded = encodeURIComponent(retryPrompt);
            const retrySeed = Math.floor(Math.random() * 1000000);
            finalUrl = `https://image.pollinations.ai/prompt/${retryEncoded}?nologo=true&seed=${retrySeed}`;
            await sleep(8000); // extra pause before retry
          }

          console.log(`  Downloading image for slot ${imgId} (attempt ${attempt})...`);
          const imgRes = await fetch(finalUrl, { signal: controller.signal });
          if (!imgRes.ok) {
            if (!isUnsplashDirect && (imgRes.status === 402 || imgRes.status === 401)) {
              pollinationsDisabled = true;
              console.warn(`  ✗ Pollinations returned HTTP ${imgRes.status} — disabling Pollinations for rest of run and falling back immediately to Unsplash.`);
              clearTimeout(timeout);
              break;
            }
            throw new Error(`HTTP ${imgRes.status}: ${imgRes.statusText}`);
          }

          const buffer = Buffer.from(await imgRes.arrayBuffer());
          clearTimeout(timeout);

          // Reject placeholder/error responses that are suspiciously small (<5KB)
          if (buffer.length < 5000) throw new Error(`Response too small (${buffer.length} bytes) — likely an error page`);

          fs.writeFileSync(localPath, buffer);
          img.attr('src', localFilename);
          img.removeAttr('srcset');
          downloaded = true;
          console.log(`  ✓ Saved ${localFilename} (${(buffer.length / 1024).toFixed(0)} KB)`);
          break;
        } catch (err) {
          clearTimeout(timeout);
          console.warn(`  ✗ Attempt ${attempt} failed: ${err.message}`);
        }
      }

      // Final guaranteed fallback: use a category-specific Unsplash image, downloaded locally.
      // Never write a live remote URL into the HTML.
      if (!downloaded) {
        const fbKey = getFallbackBucketKey(templateId, researchData);
        const fallbacksList = CURATED_FALLBACKS[fbKey] || CURATED_FALLBACKS['general'];
        const fallbackUrl = fallbacksList[i % fallbacksList.length];
        console.warn(`  Falling back to curated Unsplash image (${fbKey}) for slot ${imgId}.`);
        
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 30000); // 30s fallback timeout

        try {
          const fbRes = await fetch(fallbackUrl, { signal: controller.signal });
          if (!fbRes.ok) throw new Error(`Unsplash HTTP ${fbRes.status}`);
          const buffer = Buffer.from(await fbRes.arrayBuffer());
          clearTimeout(timeout);
          fs.writeFileSync(localPath, buffer);
          img.attr('src', localFilename);
          img.removeAttr('srcset');
          console.log(`  ✓ Curated Unsplash fallback saved for slot ${imgId}`);
        } catch (fbErr) {
          clearTimeout(timeout);
          // Absolute last resort: omit the image src so the browser shows nothing
          // rather than a broken link icon. The QA step will flag this slot.
          console.error(`  ✗ Unsplash fallback also failed: ${fbErr.message}. Slot ${imgId} will be empty.`);
          img.attr('src', '');
          img.removeAttr('srcset');
        }
      }

      // Throttle between slots
      await new Promise(resolve => setTimeout(resolve, 5000));
    }

    fs.writeFileSync(filePath, $.html(), 'utf8');
  }

  console.log('[Step 5] Image Pipeline complete.');
}

async function processReactImages(researchData, copyData, buildDir) {
  const { execSync } = require('child_process');
  console.log('[Step 5] Starting custom image pipeline for React Landingpagetemplate...');

  const appJsxPath = path.join(buildDir, 'src', 'App.jsx');
  if (!fs.existsSync(appJsxPath)) {
    console.error('[Step 5] Error: src/App.jsx not found in build directory!');
    return;
  }

  let appContent = fs.readFileSync(appJsxPath, 'utf8');

  // 1. Process product images (up to 4 products)
  for (let i = 0; i < 4; i++) {
    const placeholder = `https://images.unsplash.com/photo-placeholder-${i + 1}`;
    if (appContent.includes(placeholder)) {
      const productName = copyData.services?.[i]?.name || "Premium Product";
      console.log(`[Step 5] Generating image for product ${i + 1}: ${productName}`);
      
      const rawPrompt = `Professional high-end studio commercial photo of product: ${productName}, styled in the aesthetic of a premium retail brand, soft warm studio lighting, highly detailed, photorealistic, 4k`;
      const encodedPrompt = encodeURIComponent(rawPrompt);
      const seed = Math.floor(Math.random() * 1000000);
      const imageUrl = `https://image.pollinations.ai/prompt/${encodedPrompt}?nologo=true&seed=${seed}`;

      const assetsDir = path.join(buildDir, 'assets');
      if (!fs.existsSync(assetsDir)) fs.mkdirSync(assetsDir, { recursive: true });

      const localFilename = `assets/img-product-${Date.now()}-${i + 1}.jpg`;
      const localPath = path.join(buildDir, localFilename);

      // Download
      let downloaded = false;
      try {
        const res = await fetch(imageUrl);
        if (res.ok) {
          const buffer = Buffer.from(await res.arrayBuffer());
          if (buffer.length > 5000) {
            fs.writeFileSync(localPath, buffer);
            downloaded = true;
            console.log(`  Saved ${localFilename}`);
          }
        }
      } catch (err) {
        console.warn(`  Failed to download product image ${i + 1}: ${err.message}`);
      }

      if (!downloaded) {
        // Use curated fallback
        const fallbacks = [
          'https://images.unsplash.com/photo-1556229010-aa3f7ff66b24?q=80&w=1200',
          'https://images.unsplash.com/photo-1612817288484-6f916006741a?q=80&w=1200',
          'https://images.unsplash.com/photo-1598440947619-2c35fc9aa908?q=80&w=1200',
          'https://images.unsplash.com/photo-1472851294608-062f824d29cc?q=80&w=1200'
        ];
        const fbUrl = fallbacks[i % fallbacks.length];
        try {
          const fbRes = await fetch(fbUrl);
          const buffer = Buffer.from(await fbRes.arrayBuffer());
          fs.writeFileSync(localPath, buffer);
          downloaded = true;
        } catch (e) {
          console.error(`  Fallback failed too: ${e.message}`);
        }
      }

      if (downloaded) {
        appContent = appContent.replace(placeholder, localFilename);
      }
      await new Promise(r => setTimeout(r, 4000));
    }
  }

  // 2. Process gallery images (3 images)
  const category = (Array.isArray(researchData.category) ? researchData.category.join(' ') : String(researchData.category || '')).trim();
  for (let i = 0; i < 3; i++) {
    const placeholder = `https://images.unsplash.com/photo-gallery-${i + 1}`;
    if (appContent.includes(placeholder)) {
      console.log(`[Step 5] Generating gallery image ${i + 1}`);

      const rawPrompt = `Professional architectural interior editorial photo of a premium ${category} store, modern minimal layout, warm ambient lighting, photorealistic, 4k`;
      const encodedPrompt = encodeURIComponent(rawPrompt);
      const seed = Math.floor(Math.random() * 1000000);
      const imageUrl = `https://image.pollinations.ai/prompt/${encodedPrompt}?nologo=true&seed=${seed}`;

      const assetsDir = path.join(buildDir, 'assets');
      if (!fs.existsSync(assetsDir)) fs.mkdirSync(assetsDir, { recursive: true });

      const localFilename = `assets/img-gallery-${Date.now()}-${i + 1}.jpg`;
      const localPath = path.join(buildDir, localFilename);

      let downloaded = false;
      try {
        const res = await fetch(imageUrl);
        if (res.ok) {
          const buffer = Buffer.from(await res.arrayBuffer());
          if (buffer.length > 5000) {
            fs.writeFileSync(localPath, buffer);
            downloaded = true;
            console.log(`  Saved ${localFilename}`);
          }
        }
      } catch (err) {
        console.warn(`  Failed to download gallery image ${i + 1}: ${err.message}`);
      }

      if (!downloaded) {
        const fallbacks = [
          'https://images.unsplash.com/photo-1441986300917-64674bd600d8?q=80&w=1200',
          'https://images.unsplash.com/photo-1472851294608-062f824d29cc?q=80&w=1200',
          'https://images.unsplash.com/photo-1556229010-aa3f7ff66b24?q=80&w=1200'
        ];
        const fbUrl = fallbacks[i % fallbacks.length];
        try {
          const fbRes = await fetch(fbUrl);
          const buffer = Buffer.from(await fbRes.arrayBuffer());
          fs.writeFileSync(localPath, buffer);
          downloaded = true;
        } catch (e) {
          console.error(`  Fallback failed too: ${e.message}`);
        }
      }

      if (downloaded) {
        appContent = appContent.replace(placeholder, localFilename);
      }
      await new Promise(r => setTimeout(r, 4000));
    }
  }

  // Save modified App.jsx
  fs.writeFileSync(appJsxPath, appContent, 'utf8');

  // 3. Compile the React app using Vite
  console.log('[Step 5] Compiling React template (npm run build)...');
  try {
    execSync('npm run build', { cwd: buildDir, stdio: 'inherit' });
    console.log('[Step 5] React compilation successful!');
  } catch (err) {
    console.error('[Step 5] React compilation failed!', err.message);
    throw err;
  }

  // 4. Move compiled dist files to root of buildDir
  const distDir = path.join(buildDir, 'dist');
  if (fs.existsSync(distDir)) {
    console.log('[Step 5] Moving compiled files to root directory and cleaning up source files...');
    fs.cpSync(distDir, buildDir, { recursive: true });
    
    // Cleanup build items to leave only the built static website
    const cleanupItems = [
      'src', 'node_modules', 'dist', 'package.json', 'package-lock.json', 
      'vite.config.js', 'tailwind.config.js', '.oxlintrc.json', '.gitignore', 'postcss.config.js', 'README.md'
    ];
    cleanupItems.forEach(item => {
      const itemPath = path.join(buildDir, item);
      if (fs.existsSync(itemPath)) {
        try {
          fs.rmSync(itemPath, { recursive: true, force: true });
        } catch (e) {
          console.warn(`[Cleanup Warning] Could not remove ${item}:`, e.message);
        }
      }
    });
    console.log('[Step 5] Cleanup complete. Static directory is ready for deployment!');
  }
}

module.exports = { processImages };
