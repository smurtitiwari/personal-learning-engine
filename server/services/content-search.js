/**
 * Turns an AI-suggested resource into a real link. Uses Firecrawl search when
 * FIRECRAWL_API_KEY is set; otherwise (or when nothing suitable is found)
 * falls back to a YouTube/Google search URL, as before.
 */
const FIRECRAWL_URL = 'https://api.firecrawl.dev/v1/search';

function youtubeId(url) {
  const m = String(url).match(/(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/shorts\/)([\w-]{11})/);
  return m ? m[1] : null;
}

export function searchFallbackUrl(query, isVideo) {
  const q = encodeURIComponent(String(query).slice(0, 200));
  return isVideo ? `https://www.youtube.com/results?search_query=${q}` : `https://www.google.com/search?q=${q}`;
}

/**
 * @returns {{url:string, title:string|null, thumbnail:string|null, resolved:boolean}}
 */
export async function resolveLink(query, { isVideo = false, excludeUrls = new Set() } = {}) {
  const apiKey = process.env.FIRECRAWL_API_KEY;
  const fallback = { url: searchFallbackUrl(query, isVideo), title: null, thumbnail: null, resolved: false };
  if (!apiKey) return fallback;

  try {
    const resp = await fetch(FIRECRAWL_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ query: isVideo ? `${query} site:youtube.com` : query, limit: 5 }),
      signal: AbortSignal.timeout(8000),
    });
    if (!resp.ok) throw new Error(`Firecrawl ${resp.status}`);
    const json = await resp.json();
    const results = Array.isArray(json?.data) ? json.data : (json?.data?.web ?? []);
    const hit = results.find(r => {
      if (!r?.url || excludeUrls.has(r.url.replace(/\/$/, ''))) return false;
      if (isVideo) return Boolean(youtubeId(r.url));
      return !/youtube\.com|youtu\.be|google\.com\/search/.test(r.url);
    });
    if (!hit) return fallback;
    const vid = youtubeId(hit.url);
    return {
      url: hit.url,
      title: hit.title ? String(hit.title).replace(/\s*[-|]\s*YouTube\s*$/i, '').slice(0, 200) : null,
      thumbnail: vid ? `https://img.youtube.com/vi/${vid}/hqdefault.jpg` : null,
      resolved: true,
    };
  } catch (err) {
    console.warn('[content-search] lookup failed:', err.message);
    return fallback;
  }
}
