import { supabase } from '../db/supabase.js';
import { buildInterestProfile, matchTopics, topicSimilarity } from './interest-profile.js';
import { resolveLink } from './content-search.js';

const BASE_URL = process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com';
const MODEL = process.env.DEEPSEEK_MODEL || 'deepseek-chat';

async function complete(system, prompt, maxTokens) {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) throw new Error('DEEPSEEK_API_KEY is not configured');
  const response = await fetch(`${BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: maxTokens,
      temperature: 0.2,
      messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }],
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`DeepSeek ${response.status}: ${(await response.text()).slice(0, 200)}`);
  const data = await response.json();
  return data?.choices?.[0]?.message?.content?.trim() || '';
}

function parseJSON(text) {
  const cleaned = text.replace(/^```(?:json)?\n?/i, '').replace(/\n?```$/i, '').trim();
  return JSON.parse(cleaned.match(/[\[{][\s\S]*[\]}]/)?.[0] || cleaned);
}

export async function analyzeGoalLimited(title, learner = {}) {
  const raw = await complete(
    'Return only compact JSON: {"topics":["..."],"rationale":"one short sentence"}. Use 3-5 specific learning topics. Use the learner context only when it makes the goal more specific.',
    JSON.stringify({ learning_goal: title.slice(0, 200), learner }),
    220,
  );
  const parsed = parseJSON(raw);
  return {
    topics: Array.isArray(parsed.topics) ? parsed.topics.filter(t => typeof t === 'string').slice(0, 5) : [],
    rationale: typeof parsed.rationale === 'string' ? parsed.rationale.slice(0, 300) : '',
  };
}

const W = { interest: 0.75, format: 0.15, trend: 0.1 };
const MAX_PER_TOPIC = 2;
const KEEP = 6;

const normTitle = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * Pure re-ranking of AI candidates against the interest profile.
 * interest = blend of behaviour match and declared match (weighted by how much the user has consumed).
 */
export function rankCandidates(candidates, profile) {
  const exclude = new Set([...(profile.libraryTitles || []), ...(profile.dismissedTitles || [])].map(normTitle));
  const dw = profile.declaredWeight ?? 0.5;
  const trendVec = Object.fromEntries((profile.trendKeywords || []).map(t => [t, 1]));

  const scored = candidates
    .filter(c => c?.title && !exclude.has(normTitle(c.title)))
    .filter(c => !(c.topics || []).some(t => (profile.avoid || []).some(a => topicSimilarity(a, t) >= 0.8)))
    .map(c => {
      const behaviour = matchTopics(c.topics, profile.behaviour || {});
      const declared = matchTopics(c.topics, profile.declared || {});
      const interest = (1 - dw) * behaviour + dw * declared;
      const fmtKey = c.isVideo ? 'video' : 'article';
      const format = profile.formats?.[fmtKey] ?? 0.5;
      const trend = matchTopics(c.topics, trendVec);
      const score = W.interest * interest + W.format * format + W.trend * trend;
      return {
        ...c,
        score: Math.round(Math.min(1, score) * 1000) / 1000,
        breakdown: {
          behaviour: Math.round(behaviour * 100) / 100,
          declared: Math.round(declared * 100) / 100,
          declared_weight: dw,
          format: Math.round(format * 100) / 100,
          trend: Math.round(trend * 100) / 100,
        },
      };
    })
    .sort((a, b) => b.score - a.score);

  // Diversity: at most MAX_PER_TOPIC items sharing a primary topic.
  const perTopic = {};
  const picked = [];
  for (const c of scored) {
    const key = normTitle(c.topics?.[0] || 'general');
    if ((perTopic[key] || 0) >= MAX_PER_TOPIC) continue;
    perTopic[key] = (perTopic[key] || 0) + 1;
    picked.push(c);
    if (picked.length === KEEP) break;
  }
  return picked;
}

export async function generateWeeklyRecommendations(userId, goalId = null) {
  let goal = null;
  if (goalId) {
    const { data } = await supabase.from('goals')
      .select('id, title, goal_topics(topics(name))').eq('id', goalId).eq('user_id', userId).maybeSingle();
    if (data) goal = { title: data.title, topics: (data.goal_topics || []).map(x => x.topics?.name).filter(Boolean) };
  }
  const { data: goals } = await supabase.from('goals')
    .select('title, goal_topics(topics(name))').eq('user_id', userId).eq('status', 'active').limit(5);

  const profile = await buildInterestProfile(userId, { goalTopics: goal?.topics || [] });
  const top = (vec, n) => Object.entries(vec).sort((a, b) => b[1] - a[1]).slice(0, n).map(([topic, w]) => ({ topic, weight: w }));

  const context = {
    focus: goal ? `Recommendations for the learning goal "${goal.title}" (${goal.topics.join(', ')}).` : 'General recommendations.',
    consumption: {
      recently_finished: profile.recentlyConsumed,
      most_engaged: profile.mostEngaged,
      topics_by_engagement: top(profile.behaviour, 10),
      emerging_interests: profile.emerging,
      avoid_topics: profile.avoid,
      finished_count: profile.finishedCount,
    },
    stated: {
      ...profile.learner,
      topics: top(profile.declared, 10).map(t => t.topic),
      sample_content_they_liked: profile.seeds,
      trends_to_follow: profile.trendKeywords,
      gaps_not_yet_explored: profile.gaps,
      goals: (goals || []).map(g => ({ title: g.title, topics: (g.goal_topics || []).map(x => x.topics?.name).filter(Boolean) })),
    },
    preferred_formats: profile.formats,
    already_have_or_rejected: [...profile.libraryTitles.slice(0, 40), ...profile.dismissedTitles.slice(0, 20)],
  };
  if (!profile.libraryTitles.length && !Object.keys(profile.declared).length && !(goals || []).length) return [];

  const raw = await complete(
    `You recommend the next things a learner should watch or read. Return only a JSON array of up to 10 items:
[{"title":"specific, real-sounding piece of content","type":"video or article","creator":"publisher or channel","topics":["1-3 topics"],"search_query":"query that would find this exact piece","builds_on":"the finished/engaged item, goal, sample or trend it follows","reason":"one short sentence for the learner"}]
Rules:
- Weight what they actually finished and engaged with most heavily (consumption.recently_finished, most_engaged, topics_by_engagement). Use stated preferences mainly when finished_count is small.
- Each item is a next step: go one level deeper than something they finished, or an adjacent idea that connects two things they engaged with. Include 1-2 items on a trend_to_follow or gap if present.
- Match their level and depth, and favour their preferred formats while keeping a mix of videos and articles.
- Never repeat anything in already_have_or_rejected and never recommend avoid_topics.
- reason must name the concrete signal, e.g. "Because you finished 'X'…" or "Builds on your note about Y…"; never generic wording.`,
    JSON.stringify(context),
    1100,
  );
  const parsed = parseJSON(raw);
  const candidates = (Array.isArray(parsed) ? parsed : [])
    .slice(0, 12)
    .filter(r => r && typeof r.title === 'string')
    .map(r => ({
      title: String(r.title).slice(0, 200),
      isVideo: String(r.type).toLowerCase() === 'video',
      creator: String(r.creator || '').slice(0, 120),
      topics: Array.isArray(r.topics) ? r.topics.filter(t => typeof t === 'string').slice(0, 3) : [],
      search_query: String(r.search_query || r.title).slice(0, 200),
      builds_on: String(r.builds_on || '').slice(0, 200),
      reason: String(r.reason || '').slice(0, 300),
    }));

  const ranked = rankCandidates(candidates, profile);
  if (!ranked.length) return [];

  const excludeUrls = new Set(profile.libraryUrls.map(u => u.replace(/\/$/, '')));
  const links = await Promise.all(ranked.map(c => resolveLink(c.search_query, { isVideo: c.isVideo, excludeUrls })));

  let dismiss = supabase.from('recommendations').update({
    status: 'dismissed', dismissed_at: new Date().toISOString(),
  }).eq('user_id', userId).eq('status', 'active');
  dismiss = goalId ? dismiss.eq('goal_id', goalId) : dismiss.is('goal_id', null);
  await dismiss;

  const now = new Date().toISOString();
  const { data, error } = await supabase.from('recommendations').insert(ranked.map((r, i) => ({
    user_id: userId,
    goal_id: goalId,
    title: links[i].title || r.title,
    source_type: r.isVideo ? 'youtube' : 'article',
    creator_name: r.creator || null,
    url: links[i].url,
    thumbnail_url: links[i].thumbnail,
    topics: r.topics,
    score: r.score,
    reason: r.reason,
    reason_detail: r.builds_on ? `Builds on: ${r.builds_on}` : r.reason,
    score_breakdown: { ...r.breakdown, link_resolved: links[i].resolved },
    recommendation_type: goalId ? 'goal' : 'general',
    status: 'active',
    generated_at: now,
  }))).select();
  if (error) throw error;
  return data || [];
}
