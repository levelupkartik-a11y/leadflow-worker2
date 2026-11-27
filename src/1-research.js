const { composioExecute } = require('./utils');

async function researchBusiness(mapsUrl, rowId, sheetName) {
  console.log(`[Step 1] Researching business using Maps link: ${mapsUrl}`);
  
  let sheetRow = null;
  let query = mapsUrl;
  if (rowId && sheetName) {
    try {
      const sheetResult = await composioExecute('GOOGLESHEETS_VALUES_GET', {
        spreadsheet_id: '1fWDfzFew_vKfKErtoBzahlyDbG_NMvcZDpXPSDaMJ9k',
        range: `'${sheetName}'!A${rowId}:G${rowId}`,
        value_render_option: 'FORMATTED_VALUE'
      });
      const rows = sheetResult?.data?.values || [];
      if (rows.length > 0 && rows[0][0]) {
        const [name, phone, website, address, category, rating, sheetMapsUrl] = rows[0].map(v => (v || '').trim());
        sheetRow = { name, phone, website, address, category, rating, mapsUrl: sheetMapsUrl || mapsUrl };
        const genericNames = new Set(['restaurant', 'salon', 'spa', 'shop', 'store', 'hotel', 'dhaba', 'cafe', 'bar', 'gym', 'clinic', 'hospital']);

        if (genericNames.has(name.toLowerCase()) && address) {
          query = `${name} ${address}`;
          console.log(`[Step 1] Generic name detected. Extracted combined query from sheet: ${query}`);
        } else {
          query = `${name} in ${sheetName}`;
          console.log(`[Step 1] Extracted business name from sheet for reliable search: ${query}`);
        }
      }
    } catch (e) {
      console.warn('Failed to fetch business name from sheet, falling back to URL extraction.', e.message);
    }
  }

  // Extract place_id from Maps URL if present (e.g. place_id:ChIJ...)
  const targetUrl = sheetRow?.mapsUrl || mapsUrl || '';
  const placeIdMatch = targetUrl.match(/place_id:([A-Za-z0-9_-]+)/);

  let place = null;
  try {
    if (placeIdMatch) {
      const detailRes = await composioExecute('GOOGLE_MAPS_GET_PLACE_DETAILS', {
        place_id: placeIdMatch[1]
      });
      if (detailRes?.successful !== false && detailRes?.data && !detailRes?.data?.http_error) {
        place = detailRes.data.result || detailRes.data;
      }
    }
    if (!place) {
      const searchRes = await composioExecute('GOOGLE_MAPS_TEXT_SEARCH', {
        textQuery: query,
        maxResultCount: 1,
        fieldMask: 'places.displayName,places.formattedAddress,places.types,places.rating,places.nationalPhoneNumber,places.regularOpeningHours,places.priceLevel,places.editorialSummary,places.photos'
      });
      const places = searchRes?.data?.places || [];
      if (places.length > 0) {
        place = places[0];
      }
    }
  } catch (mapsErr) {
    console.warn(`[Step 1] Composio Google Maps lookup failed (${mapsErr.message}).`);
  }

  // Fallback to Google Sheet row data if Maps API is rate-limited (429) or unavailable
  if (!place && sheetRow?.name) {
    console.warn(`[Step 1] Using Google Sheet fallback data for "${sheetRow.name}" (Maps API unavailable/rate-limited).`);
    return {
      title: sheetRow.name,
      description: `${sheetRow.name} is a trusted ${sheetRow.category || 'local business'} located at ${sheetRow.address || sheetName}.`,
      category: sheetRow.category || 'General',
      reviews: [],
      photos: [],
      hours: '',
      address: sheetRow.address || sheetName || '',
      phone: sheetRow.phone || '',
      rating: sheetRow.rating || '',
      priceLevel: '',
      attributes: '',
      posts: []
    };
  }

  if (!place) {
    throw new Error('Could not find business data for the provided Maps link.');
  }

  const resolvedTitle = place.displayName?.text || place.displayName || place.name || place.title || sheetRow?.name || '';
  const resolvedCategory = (Array.isArray(place.types) && place.types[0]) ? place.types[0].replace(/_/g, ' ') : (place.type || sheetRow?.category || 'General');

  const researchData = {
    title: resolvedTitle,
    description: place.editorialSummary?.text || place.description || place.about || '',
    category: resolvedCategory,
    reviews: (() => {
      let r = place.reviews;
      if (!r && place.user_reviews && place.user_reviews.most_relevant) r = place.user_reviews.most_relevant;
      if (!Array.isArray(r)) r = [];
      return r.map(x => x.text?.text || x.text || x.snippet || x.description || '').filter(Boolean);
    })(),
    photos: (place.photos || []).map(p => p.image || p.link || (typeof p === 'string' ? p : '')).filter(Boolean),
    hours: (() => {
      const h = place.regularOpeningHours?.weekdayDescriptions || place.operating_hours || place.hours;
      if (Array.isArray(h)) {
        return h.map(item => {
          if (typeof item === 'object' && item !== null) {
            return Object.entries(item).map(([day, time]) => `${day}: ${time}`).join(', ');
          }
          return item;
        }).join(', ');
      }
      if (typeof h === 'object' && h !== null) {
        return Object.entries(h).map(([day, time]) => `${day}: ${time}`).join(', ');
      }
      return h || '';
    })(),
    address: place.formattedAddress || place.formatted_address || place.address || sheetRow?.address || '',
    phone: place.nationalPhoneNumber || place.formatted_phone_number || place.phone || sheetRow?.phone || '',
    rating: place.rating || place.stars || place.review_rating || sheetRow?.rating || '',
    priceLevel: place.priceLevel || place.price || place.price_level || '',
    attributes: (() => {
      if (typeof place.attributes === 'object' && place.attributes !== null) {
        return Object.entries(place.attributes)
          .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v}`)
          .join('; ');
      }
      return place.attributes || '';
    })(),
    posts: place.posts || []
  };

  console.log(`[Step 1] Research complete for ${researchData.title}`);
  return researchData;
}

module.exports = { researchBusiness };
