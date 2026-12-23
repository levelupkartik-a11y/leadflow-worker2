export async function onRequestPost(context) {
  try {
    const { request, env } = context;
    
    // 1. CORS Validation
    const origin = request.headers.get('Origin') || '';
    const headers = {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': origin || '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    };

    // Handle preflight OPTIONS request
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers, status: 204 });
    }

    // 1.5. IP Rate Limiting (Max 20 requests per hour per IP)
    const ip = request.headers.get('CF-Connecting-IP') || 'anonymous';
    if (ip !== 'anonymous') {
      try {
        const cache = caches.default;
        // Segment time into 1-hour blocks (3600 seconds)
        const hourSegment = Math.floor(Date.now() / (3600 * 1000));
        const cacheKey = `https://rate-limit.local/ip/${ip}/${hourSegment}`;
        
        const cachedResponse = await cache.match(cacheKey);
        let count = 0;
        if (cachedResponse) {
          count = parseInt(await cachedResponse.text(), 10) || 0;
        }
        
        if (count >= 20) {
          return new Response(JSON.stringify({ error: 'Too many requests from this IP. Please try again in an hour or contact the business directly.' }), {
            status: 429,
            headers
          });
        }
        
        // Save updated count back to cache
        count++;
        const newResponse = new Response(count.toString(), {
          headers: {
            'Cache-Control': 'public, max-age=3600'
          }
        });
        context.waitUntil(cache.put(cacheKey, newResponse));
      } catch (cacheErr) {
        console.warn('Rate limiter warning:', cacheErr.message);
        // Fallback: don't block the user if cache API has temporary issues
      }
    }

    // 2. Read GROQ_API_KEY from environment secrets
    const apiKey = env.GROQ_API_KEY;
    if (!apiKey) {
      return new Response(JSON.stringify({ error: 'API key not configured on backend.' }), {
        status: 500,
        headers
      });
    }

    // 3. Parse user messages payload
    const payload = await request.json();
    const userMessages = payload.messages || [];

    // Enforce server-side limit of 8 custom messages per session to prevent API abuse
    const userQueryCount = userMessages.filter(m => m.role === 'user').length;
    if (userQueryCount > 8) {
      return new Response(JSON.stringify({ error: 'You have reached the limit of 8 custom questions for this session.' }), {
        status: 429,
        headers
      });
    }

    // 4. Construct System Prompt using compiled or payload-provided business facts
    const bizFacts = payload.facts || {
  "name": "Adv. Ankush Verma Criminal Advocate in Chandigarh | Punjab, Haryana High Court | MACT Lawyers | NDPS & Court Marriage |Bail",
  "category": "Professional Services",
  "description": "Adv. Ankush Verma Criminal Advocate in Chandigarh | Punjab, Haryana High Court | MACT Lawyers | NDPS & Court Marriage |Bail is a trusted Professional Services located at H.no, Criminal advocate, 629, 8B, Sector 8, Chandigarh, 160009, India.",
  "address": "H.no, Criminal advocate, 629, 8B, Sector 8, Chandigarh, 160009, India",
  "phone": "+91 94173 15629",
  "hours": "",
  "services": [
    {
      "name": "Criminal Advocacy",
      "description": "Expert representation for criminal cases in local courts."
    },
    {
      "name": "High Court Representation",
      "description": "Legal counsel for Punjab and Haryana High Court matters."
    },
    {
      "name": "MACT Claim Lawyers",
      "description": "Specialized legal assistance for Motor Accident Claims Tribunal cases."
    },
    {
      "name": "NDPS Case Defense",
      "description": "Legal support for drug-related offenses under the NDPS Act."
    },
    {
      "name": "Court Marriage Services",
      "description": "Legalization and assistance for court marriage procedures."
    },
    {
      "name": "Bail Petitions",
      "description": "Filing and arguing bail applications in relevant courts."
    }
  ]
};
    
    const systemPrompt = {
      role: 'system',
      content: `You are an AI Host for the business. Answer customer questions politely and accurately based ONLY on the following facts. If the answer is not in the facts, politely tell the customer you don't know and ask them to contact the business directly. Do not invent any facts, services, or pricing.
      
Facts:
${JSON.stringify(bizFacts, null, 2)}`
    };

    // Combine system prompt and user chat history
    const apiMessages = [systemPrompt, ...userMessages];

    // 5. Call Groq Llama-3.1-8b model
    const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: 'openai/gpt-oss-20b',
        messages: apiMessages,
        max_tokens: 150,
        temperature: 0.5
      })
    });

    const data = await response.json();
    if (!response.ok) {
      return new Response(JSON.stringify({ error: data.error?.message || 'Upstream API error.' }), {
        status: response.status,
        headers
      });
    }

    const reply = data.choices?.[0]?.message?.content || "I'm sorry, I couldn't process that.";
    return new Response(JSON.stringify({ reply }), { headers, status: 200 });

  } catch (err) {
    return new Response(JSON.stringify({ error: err.message }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' }
    });
  }
}
