// Main Worker script for artisttaanmusic.com
//
// This does four things:
//   1. POST /subscribe                        -> adds an email to your Brevo "Release Updates" list
//   2. POST /demo                              -> emails your team the demo submission (with attachment)
//   3. GET  /api/spotify-top-tracks/:artistId  -> an artist's top 5 tracks, pulled live from Spotify
//   4. Everything else                         -> serves your normal website files, unchanged
//
// Required environment variables (set in Cloudflare -> Settings -> Environment variables):
//   BREVO_API_KEY          - same key you used on Netlify
//   TEAM_EMAIL             - the inbox that should receive demo submissions, e.g. hello@artisttaanmusic.com
//   SENDER_EMAIL           - a verified "from" address in your Brevo account, e.g. noreply@artisttaanmusic.com
//   SPOTIFY_CLIENT_ID      - from your app at developer.spotify.com/dashboard
//   SPOTIFY_CLIENT_SECRET  - from the same app

const BREVO_LIST_ID = 3; // your "Release Updates" list in Brevo -- used for both newsletter signups and demo submissions

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === 'POST' && url.pathname === '/subscribe') {
      return handleSubscribe(request, env);
    }

    if (request.method === 'POST' && url.pathname === '/demo') {
      return handleDemo(request, env, ctx);
    }

    const topTracksMatch = url.pathname.match(/^\/api\/spotify-top-tracks\/([^\/]+)\/?$/);
    if (request.method === 'GET' && topTracksMatch) {
      return handleSpotifyTopTracks(request, env, ctx, topTracksMatch[1]);
    }

    // Clean artist URLs: /artist/abir or /artist/abir/ -> serve artist/index.html
    // directly (the page itself reads the slug from the URL path). This has to be
    // done here in the Worker rather than via the _redirects file, because
    // Cloudflare does not apply _redirects rules to requests handled by Worker
    // code -- see https://developers.cloudflare.com/workers/static-assets/redirects/
    const artistSlugMatch = url.pathname.match(/^\/artist\/([^\/]+)\/?$/);
    if (artistSlugMatch && artistSlugMatch[1] !== 'index.html') {
      return withEdgeCache(ctx, 'artist:' + artistSlugMatch[1], 300, async function () {
        // Request the FOLDER path ("/artist/"), not the literal filename
        // ("/artist/index.html"). Requesting the filename directly triggers
        // Cloudflare's default html_handling redirect chain
        // (/artist/index.html -> 307 -> /artist -> 307 -> /artist/), which is
        // exactly what was sending every visitor back to the bare /artist/ URL.
        const assetUrl = new URL('/artist/', url.origin);
        const assetRequest = new Request(assetUrl.toString(), request);
        const assetResponse = await env.ASSETS.fetch(assetRequest);
        return renderArtistMeta(assetResponse, artistSlugMatch[1], url.origin, env);
      });
    }

    // Clean team-member URLs: /team/<slug> or /team/<slug>/ -> serve
    // team-profile/index.html (NOT team/index.html, which is the team grid
    // page -- same split as /artists/ [grid] vs /artist/:slug/ [profile]
    // above). This regex requires a slug segment, so bare /team/ still falls
    // through untouched to the static team/index.html grid.
    const teamSlugMatch = url.pathname.match(/^\/team\/([^\/]+)\/?$/);
    if (teamSlugMatch && teamSlugMatch[1] !== 'index.html') {
      return withEdgeCache(ctx, 'team:' + teamSlugMatch[1], 300, async function () {
        const assetUrl = new URL('/team-profile/', url.origin);
        const assetRequest = new Request(assetUrl.toString(), request);
        const assetResponse = await env.ASSETS.fetch(assetRequest);
        return renderTeamMeta(assetResponse, teamSlugMatch[1], url.origin, env);
      });
    }

    // Clean culture-article URLs: /culture/<slug> or /culture/<slug>/ -> serve
    // culture/index.html directly (same single-page pattern as /artist/:slug/
    // above). "posts" is reserved since that's the real folder the raw .md
    // files live in (e.g. /culture/posts/my-post.md) -- that path has two
    // segments after /culture/ so this regex won't match it anyway, but it's
    // excluded explicitly for clarity.
    const cultureSlugMatch = url.pathname.match(/^\/culture\/([^\/]+)\/?$/);
    if (cultureSlugMatch && cultureSlugMatch[1] !== 'index.html' && cultureSlugMatch[1] !== 'posts') {
      return withEdgeCache(ctx, 'culture:' + cultureSlugMatch[1], 300, async function () {
        const assetUrl = new URL('/culture/', url.origin);
        const assetRequest = new Request(assetUrl.toString(), request);
        const assetResponse = await env.ASSETS.fetch(assetRequest);
        return renderCultureMeta(assetResponse, cultureSlugMatch[1], url.origin, ctx);
      });
    }

    // Live releases index. The home page and /releases/ list releases from
    // /assets/data/releases-index.json. That used to be a static file that
    // nothing regenerated when a release was added through the CMS (which only
    // edits artists.json), so new releases never showed up in the lists. It is
    // now built straight from artists.json on every cache refresh, so a release
    // added in the backend appears as soon as the deploy is live.
    if (request.method === 'GET' && url.pathname === '/assets/data/releases-index.json') {
      return handleReleasesIndex(request, url.origin, env);
    }

    // Clean release URLs: /release/<slug> or /release/<slug>/ -> serve
    // release/index.html directly (same single-page pattern as /artist/:slug/
    // above). The Worker rewrites the meta tags server-side so search engines
    // and link-preview bots (WhatsApp, Slack, Twitter/X, etc.) see the real
    // song title/cover/description immediately, without executing JS.
    const releaseSlugMatch = url.pathname.match(/^\/release\/([^\/]+)\/?$/);
    if (releaseSlugMatch && releaseSlugMatch[1] !== 'index.html') {
      // 15 min edge cache — artists.json only changes on deploy, so longer TTL
      // is safe and keeps popular release pages fast even after isolate recycling.
      return withEdgeCache(ctx, 'release:' + releaseSlugMatch[1], 900, async function () {
        const assetUrl = new URL('/release/', url.origin);
        const assetRequest = new Request(assetUrl.toString(), request);
        const assetResponse = await env.ASSETS.fetch(assetRequest);
        return renderReleaseMeta(assetResponse, releaseSlugMatch[1], url.origin, env);
      });
    }

    // /releases/ (the full discography grid). The grid is normally built by
    // client-side JS, so a crawler that doesn't run JS (or hasn't rendered it
    // yet) sees an empty page with ZERO links to the ~90 release pages --
    // which is a big reason those pages weren't being discovered/indexed.
    // Here the same cards are written into the HTML server-side as real
    // <a href> links. The client script still replaces them on load.
    if (request.method === 'GET' && (url.pathname === '/releases/' || url.pathname === '/releases')) {
      const assetResponse = await env.ASSETS.fetch(request);
      const ctype = assetResponse.headers.get('content-type') || '';
      if (assetResponse.status !== 200 || ctype.indexOf('text/html') === -1) return assetResponse;
      return renderReleasesGrid(assetResponse, url.origin, env);
    }

    // Members-only files (Modern Kumaon poster, tracklist, audio snippets).
    // wrangler.toml sends /assets/protected/* here first. They are only served
    // to a browser holding the signed unlock cookie that /subscribe sets, so
    // the direct file URLs are useless on their own.
    if (url.pathname.indexOf('/assets/protected/') === 0) {
      return handleProtectedAsset(request, env);
    }

    // Anything else: serve the static website files as normal.
    return env.ASSETS.fetch(request);
  },
};

// ---------- Whole-page edge cache for the meta-rewrite routes ----------
//
// Before this, an artist/team/culture/release page re-ran its full Worker
// logic (fetch the HTML asset, load artists.json, run HTMLRewriter) on EVERY
// request, even back-to-back requests for the identical URL. This puts the
// finished, already-rewritten response into Cloudflare's edge cache
// (caches.default -- the same cache used for Spotify top tracks below) keyed
// by slug, so repeat traffic to a popular artist/release page is served
// straight from cache with none of that work re-run. 5 minutes keeps this in
// step with the artists.json cache above, so a slug never serves stale meta
// for longer than the underlying data itself is considered fresh. Only
// successful (200) responses are cached, since 404s should keep re-checking
// in case an artist/post is added under that slug shortly after.
async function withEdgeCache(ctx, cacheKeySuffix, ttlSeconds, computeResponse) {
  const cache = caches.default;
  const cacheKey = new Request('https://artisttaanmusic.com/__page-cache/' + cacheKeySuffix);

  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  const response = await computeResponse();
  if (response.status !== 200) return response;

  const cacheableResponse = new Response(response.body, response);
  cacheableResponse.headers.set('Cache-Control', 'public, max-age=' + ttlSeconds);
  ctx.waitUntil(cache.put(cacheKey, cacheableResponse.clone()));
  return cacheableResponse;
}

// ---------- Server-rendered artist meta tags ----------
//
// artist/index.html ships with empty <title>/meta description/canonical/OG
// tags and fills them in client-side via JS once artists.json loads. That's
// invisible to anything that doesn't execute JS -- notably link-preview bots
// (WhatsApp, iMessage, Instagram, Twitter/X, Slack) and it's also slower for
// search engines than plain HTML. This rewrites those tags (and the visible
// <h1> artist name) server-side before the response ever reaches the client,
// using Cloudflare's streaming HTMLRewriter so we don't have to buffer or
// re-parse the whole page. The client-side JS still runs afterwards and sets
// the same values again, so nothing changes if this ever fails open.
// ---------- Shared, cached artists.json loader ----------
//
// Every meta-rewrite function below (artist, team, release) plus the Spotify
// endpoint used to each independently re-fetch and re-parse this ~40KB file
// on EVERY request -- four separate copies of the same fetch+JSON.parse work
// on the hot path of the most-visited pages on the site. This caches the
// parsed object in module scope (shared across requests handled by the same
// Worker isolate, exactly like cachedSpotifyToken below) for a few minutes.
// artists.json only changes on deploy, and a fresh isolate always re-fetches
// on cold start, so a short TTL just avoids repeat work within a burst of
// traffic without ever serving badly stale data for long.
let cachedArtistsData = null; // { data, expiresAt }
const ARTISTS_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes — only changes on deploy

async function getArtistsData(origin, env) {
  if (cachedArtistsData && cachedArtistsData.expiresAt > Date.now()) {
    return cachedArtistsData.data;
  }
  const dataRes = await env.ASSETS.fetch(new URL('/assets/data/artists.json', origin));
  if (!dataRes.ok) throw new Error('artists.json fetch failed with status ' + dataRes.status);
  const data = await dataRes.json();
  cachedArtistsData = { data: data, expiresAt: Date.now() + ARTISTS_CACHE_TTL_MS };
  return data;
}

// ---------- Small helpers shared by the server-rendering functions ----------

function escHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// JSON for an inline <script type="application/ld+json">. "<" is escaped so
// a value containing "</script>" can never break out of the tag.
function jsonLd(obj) {
  return JSON.stringify(obj).replace(/</g, '\\u003c');
}

// Canonical URLs always use the real domain, even if the page is reached via
// a *.workers.dev address -- otherwise that address would compete with the
// real site as a duplicate.
const SITE_ORIGIN = 'https://artisttaanmusic.com';

// A release belongs to an artist if artist_id matches, or (for rows that
// never had artist_id filled in) the artist name matches exactly.
function releaseBelongsTo(r, a) {
  if (!r || !a) return false;
  if (r.artist_id) return r.artist_id === a.id;
  return !!r.artist && !!a.name && String(r.artist).trim().toLowerCase() === String(a.name).trim().toLowerCase();
}

// ---------- Live /assets/data/releases-index.json ----------

const RELEASE_COVER_FALLBACK = 'assets/images/logo/og-image.jpg';

function buildReleasesIndex(releases) {
  const seen = {};
  const out = [];
  (releases || []).forEach(function (r) {
    if (!r) return;
    const base = slugify(r.title);
    if (!base) return; // skip untitled rows
    // Two releases with the same title get -2, -3... (matches the old static index)
    let slug = base;
    for (let n = 2; seen[slug]; n++) slug = base + '-' + n;
    seen[slug] = true;
    out.push({
      slug: slug,
      title: r.title,
      artist: r.artist || '',
      artist_id: r.artist_id || null,
      year: r.year == null ? '' : String(r.year),
      type: r.type || 'single',
      cover: r.cover || RELEASE_COVER_FALLBACK,
      label: r.label ? String(r.label) : 'ARTISTTAAN',
      // The CMS select saves "true"/"false" as text; always emit a real boolean.
      external: r.external === true || r.external === 1 || r.external === 'true',
      host_artist: r.host_artist || null,
      spotify_url: r.spotify_url || '',
      release_date: r.release_date ? String(r.release_date) : ''
    });
  });
  // Newest year first, then A-Z -- the same order the lists were built in.
  out.sort(function (a, b) {
    const ya = parseInt(a.year, 10) || 0;
    const yb = parseInt(b.year, 10) || 0;
    if (yb !== ya) return yb - ya;
    const dd = String(b.release_date || '').localeCompare(String(a.release_date || ''));
    if (dd) return dd;
    const ta = String(a.title).toLowerCase();
    const tb = String(b.title).toLowerCase();
    return ta < tb ? -1 : ta > tb ? 1 : 0;
  });
  return out;
}

async function handleReleasesIndex(request, origin, env) {
  try {
    const data = await getArtistsData(origin, env);
    return new Response(JSON.stringify({ releases: buildReleasesIndex(data.releases) }), {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=300, stale-while-revalidate=86400'
      }
    });
  } catch (e) {
    console.error('handleReleasesIndex: falling back to static file', e);
    return env.ASSETS.fetch(request);
  }
}

function assetUrlPath(p) {
  return p ? '/' + String(p).replace(/^\/+/, '') : '';
}

// Unknown /release/<slug>/ and /artist/<slug>/ URLs used to return the empty
// template with HTTP 200 (a "soft 404" -- Google reports those as an indexing
// problem). Return a real 404 status instead; the page body is unchanged so
// the client-side "not found" message still shows for visitors.
function notFoundResponse(assetResponse) {
  return new Response(assetResponse.body, {
    status: 404,
    statusText: 'Not Found',
    headers: assetResponse.headers
  });
}

function firstSentences(text, maxChars) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (t.length <= maxChars) return t;
  const cut = t.slice(0, maxChars);
  const lastStop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
  return lastStop > 60 ? cut.slice(0, lastStop + 1) : cut.replace(/\s+\S*$/, '') + '…';
}

function joinNames(names) {
  if (names.length <= 1) return names.join('');
  return names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1];
}

// Build a case-insensitive map of display names -> profile path.
// Roster artists -> /artist/<id>/   |   Team members -> /team/<id>/
// Only names in our data are linked; external collaborators stay plain text.
function buildPeopleLinkMap(data) {
  const map = {};
  (data && data.team || []).forEach(function (m) {
    if (!m || !m.id || !m.name) return;
    map[String(m.name).trim().toLowerCase()] = '/team/' + m.id + '/';
  });
  (data && data.artists || []).forEach(function (a) {
    if (!a || !a.id || !a.name) return;
    map[String(a.name).trim().toLowerCase()] = '/artist/' + a.id + '/';
  });
  return map;
}

// If name matches a roster artist or team member, return an <a> tag.
function personNameLink(name, peopleMap) {
  if (!name) return escHtml(name);
  const key = String(name).trim().toLowerCase();
  const href = peopleMap && peopleMap[key];
  if (href) {
    return '<a href="' + escHtml(href) + '" class="person-link">' + escHtml(name) + '</a>';
  }
  return escHtml(name);
}

// Replace known artist/team names inside free text with links.
// Longest names first so partial overlaps don't break.
function linkifyPeopleInText(text, peopleMap) {
  if (!text || !peopleMap) return escHtml(text);
  const names = Object.keys(peopleMap).sort(function (a, b) { return b.length - a.length; });
  if (!names.length) return escHtml(text);
  let out = escHtml(text);
  names.forEach(function (key) {
    const parts = key.split(/\s+/).map(function (w) {
      return w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    });
    const re = new RegExp('\\b' + parts.join('\\s+') + '\\b', 'gi');
    out = out.replace(re, function (match) {
      return '<a href="' + escHtml(peopleMap[key]) + '" class="person-link">' + match + '</a>';
    });
  });
  return out;
}

// ---------- Server-rendered /releases/ grid (crawlable links) ----------

async function renderReleasesGrid(assetResponse, origin, env) {
  let releases;
  try {
    const data = await getArtistsData(origin, env);
    releases = data.releases || [];
  } catch (e) {
    console.error('renderReleasesGrid: could not load artists.json', e);
    return assetResponse;
  }
  if (!releases.length) return assetResponse;

  const seen = {};
  const cards = [];
  releases.forEach(function (r) {
    const slug = slugify(r.title);
    if (!slug || seen[slug]) return; // skip untitled rows and duplicate slugs
    seen[slug] = true;
    cards.push(
      '<a class="release-card" href="/release/' + slug + '/">' +
        '<div class="poster"><img src="' + escHtml(assetUrlPath(r.cover)) + '" alt="' + escHtml(r.title + ' cover art') + '" loading="lazy"/></div>' +
        '<p class="release-title">' + escHtml(r.title) + '</p>' +
        '<p class="release-artist">' + escHtml(r.artist) + '</p>' +
        '<p class="release-year">' + escHtml(r.year) + '</p>' +
      '</a>'
    );
  });

  const countText = cards.length + ' releases';
  return new HTMLRewriter()
    .on('div#releases-grid', { element: function (el) { el.setInnerContent(cards.join(''), { html: true }); } })
    .on('#release-count', { element: function (el) { el.setInnerContent(countText); } })
    .transform(assetResponse);
}

async function renderArtistMeta(assetResponse, slug, origin, env) {
  let artist, artistReleases = [];
  try {
    const data = await getArtistsData(origin, env);
    artist = (data.artists || []).find(function (a) { return a.id === slug; });
    if (artist) {
      const seenSlugs = {};
      artistReleases = (data.releases || []).filter(function (r) {
        const s = slugify(r.title);
        if (!releaseBelongsTo(r, artist) || !s || seenSlugs[s]) return false;
        seenSlugs[s] = true;
        return true;
      });
    }
  } catch (e) {
    console.error('renderArtistMeta: could not load artists.json', e);
    return assetResponse;
  }

  if (!artist) return notFoundResponse(assetResponse); // Unknown slug -> real 404 (client-side "Artist not found" still shows).

  const pageUrl = SITE_ORIGIN + '/artist/' + artist.id + '/';
  const title = artist.name + ' — ARTISTTAAN';
  const ogTitle = artist.name + ' | ARTISTTAAN';
  const description = artist.full_bio || artist.bio || '';
  const shortDescription = artist.bio || description;
  const image = artist.square_photo ? origin + '/' + String(artist.square_photo).replace(/^\/+/, '') : '';

  const rewriter = new HTMLRewriter()
    .on('title#page-title', { element: function (el) { el.setInnerContent(title); } })
    .on('meta#meta-description', { element: function (el) { el.setAttribute('content', description); } })
    .on('link#canonical-url', { element: function (el) { el.setAttribute('href', pageUrl); } })
    .on('meta#og-url', { element: function (el) { el.setAttribute('content', pageUrl); } })
    .on('meta#og-title', { element: function (el) { el.setAttribute('content', ogTitle); } })
    .on('meta#og-description', { element: function (el) { el.setAttribute('content', shortDescription); } })
    .on('meta#twitter-title', { element: function (el) { el.setAttribute('content', ogTitle); } })
    .on('meta#twitter-description', { element: function (el) { el.setAttribute('content', shortDescription); } })
    .on('h1#hero-name', { element: function (el) { el.setInnerContent(artist.name); } });

  // Visible page content, written into the HTML server-side so it exists
  // without running any JS (the client script rewrites the same elements
  // with identical values afterwards).
  const heroImg = assetUrlPath(artist.banner || artist.photo);
  const aboutPhoto = assetUrlPath(artist.photo);
  const releaseRows = artistReleases.map(function (r, i) {
    return '<a class="track-row" href="/release/' + slugify(r.title) + '/">' +
      '<span class="track-num display">' + String(i + 1).padStart(2, '0') + '</span>' +
      '<span class="track-title">' + escHtml(r.title) + '</span>' +
      '<span class="track-year">' + escHtml(r.year) + '</span>' +
      '<span class="track-cta">Listen</span>' +
      '<div class="track-thumb"><img src="' + escHtml(assetUrlPath(r.cover)) + '" alt="' + escHtml(r.title + ' cover art') + '" loading="lazy" /></div>' +
    '</a>';
  }).join('');
  const genreTags = (Array.isArray(artist.genres) ? artist.genres : []).map(function (g) {
    return '<span class="genre-tag">' + escHtml(g) + '</span>';
  }).join('');

  rewriter
    .on('span#hero-role', { element: function (el) { el.setInnerContent(artist.role || ''); } })
    .on('p#hero-role2', { element: function (el) { el.setInnerContent(artist.role || ''); } })
    .on('p#hero-bio', { element: function (el) { el.setInnerContent(artist.bio || ''); } })
    .on('h2#about-title', { element: function (el) { el.setInnerContent(artist.name); } })
    .on('p#about-bio', { element: function (el) { el.setInnerContent(artist.full_bio || artist.bio || ''); } })
    .on('h2#music-title', { element: function (el) { el.setInnerContent(artist.name + "'s Music"); } })
    .on('div#genres', { element: function (el) { if (genreTags) el.setInnerContent(genreTags, { html: true }); } })
    .on('div#releases-grid', { element: function (el) { if (releaseRows) el.setInnerContent(releaseRows, { html: true }); } })
    .on('img#hero-img', { element: function (el) { if (heroImg) el.setAttribute('src', heroImg); el.setAttribute('alt', artist.name); } })
    .on('img#about-photo', { element: function (el) { if (aboutPhoto) el.setAttribute('src', aboutPhoto); el.setAttribute('alt', artist.name); } });

  const sameAs = [artist.spotify_url, artist.apple_music_url, artist.youtube_url, artist.instagram]
    .filter(function (u) { return u && /^https?:\/\//.test(u); });
  const ld = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'MusicGroup',
        'name': artist.name,
        'url': pageUrl,
        'description': firstSentences(artist.full_bio || artist.bio || '', 300),
        'image': image || undefined,
        'genre': Array.isArray(artist.genres) ? artist.genres : undefined,
        'sameAs': sameAs.length ? sameAs : undefined,
        'album': artistReleases.slice(0, 20).map(function (r) {
          return { '@type': 'MusicRecording', 'name': r.title, 'url': origin + '/release/' + slugify(r.title) + '/' };
        })
      },
      {
        '@type': 'BreadcrumbList',
        'itemListElement': [
          { '@type': 'ListItem', 'position': 1, 'name': 'Home', 'item': origin + '/' },
          { '@type': 'ListItem', 'position': 2, 'name': 'Artists', 'item': origin + '/artists/' },
          { '@type': 'ListItem', 'position': 3, 'name': artist.name, 'item': pageUrl }
        ]
      }
    ]
  };
  rewriter.on('head', {
    element: function (el) { el.append('<script type="application/ld+json">' + jsonLd(ld) + '</script>', { html: true }); }
  });

  if (image) {
    rewriter
      .on('meta#og-image', { element: function (el) { el.setAttribute('content', image); } })
      .on('meta#twitter-image', { element: function (el) { el.setAttribute('content', image); } });
  }

  return rewriter.transform(assetResponse);
}

// ---------- Server-rendered team-member meta tags ----------
//
// Same pattern as renderArtistMeta above: team-profile/index.html ships with
// empty <title>/meta description/canonical/OG tags and fills them in
// client-side via JS once artists.json loads. This rewrites those tags (and
// the visible <h1> name) server-side first, so link-preview bots and search
// engines see the real name/role/photo immediately.
async function renderTeamMeta(assetResponse, slug, origin, env) {
  let member;
  try {
    const data = await getArtistsData(origin, env);
    member = (data.team || []).find(function (m) { return m.id === slug; });
  } catch (e) {
    console.error('renderTeamMeta: could not load artists.json', e);
    return assetResponse;
  }

  if (!member) return assetResponse; // Unknown slug -- let the client-side "not found" state handle it.

  const pageUrl = origin + '/team/' + member.id + '/';
  const title = member.name + ' — ARTISTTAAN';
  const ogTitle = member.name + ' | ARTISTTAAN';
  const description = member.full_bio || member.bio || '';
  const shortDescription = member.bio || description;
  const imageSrc = member.cover || member.photo;
  const image = imageSrc ? origin + '/' + String(imageSrc).replace(/^\/+/, '') : '';

  const rewriter = new HTMLRewriter()
    .on('title#page-title', { element: function (el) { el.setInnerContent(title); } })
    .on('meta#meta-description', { element: function (el) { el.setAttribute('content', description); } })
    .on('link#canonical-url', { element: function (el) { el.setAttribute('href', pageUrl); } })
    .on('meta#og-url', { element: function (el) { el.setAttribute('content', pageUrl); } })
    .on('meta#og-title', { element: function (el) { el.setAttribute('content', ogTitle); } })
    .on('meta#og-description', { element: function (el) { el.setAttribute('content', shortDescription); } })
    .on('meta#twitter-title', { element: function (el) { el.setAttribute('content', ogTitle); } })
    .on('meta#twitter-description', { element: function (el) { el.setAttribute('content', shortDescription); } })
    .on('h1#hero-name', { element: function (el) { el.setInnerContent(member.name); } });

  if (image) {
    rewriter
      .on('meta#og-image', { element: function (el) { el.setAttribute('content', image); } })
      .on('meta#twitter-image', { element: function (el) { el.setAttribute('content', image); } });
  }

  return rewriter.transform(assetResponse);
}

// ---------- Server-rendered release meta tags ----------
//
// Same pattern as renderArtistMeta above: release/index.html is a single
// dynamic template that fills in title/description/OG tags via client-side
// JS once artists.json loads. This rewrites those tags server-side first,
// matching the release by slugifying each release's title the same way the
// client-side JS and the Releases-grid links already do.
// Extracts the 11-character video ID from any common YouTube URL form
// (watch?v=, youtu.be/, /embed/, /shorts/, /live/). Returns '' if not valid.
function youtubeId(url) {
  if (!url) return '';
  const m = String(url).match(/(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:.*&)?v=|embed\/|shorts\/|live\/))([A-Za-z0-9_-]{11})/);
  return m ? m[1] : '';
}

function slugify(s) {
  if (!s) return '';
  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

async function renderReleaseMeta(assetResponse, slug, origin, env) {
  let release, artist, allData;
  try {
    const data = await getArtistsData(origin, env);
    allData = data;
    release = (data.releases || []).find(function (r) { return slugify(r.title) === slug; });
    if (release) {
      artist = (data.artists || []).find(function (a) { return releaseBelongsTo(release, a); });
    }
  } catch (e) {
    console.error('renderReleaseMeta: could not load artists.json', e);
    return assetResponse;
  }

  if (!release) return notFoundResponse(assetResponse); // Unknown slug -> real 404 (client-side "not found" still shows).

  const pageUrl = SITE_ORIGIN + '/release/' + slug + '/';
  const type = (release.type || 'release').toLowerCase();
  const title = release.title + ' by ' + release.artist + ' | ARTISTTAAN';
  const customMeta = String(release.description || '').trim().replace(/\s+/g, ' ');
  const description = customMeta ? (customMeta.length > 155 ? customMeta.slice(0, 152).replace(/\s+\S*$/, '') + '…' : customMeta) : 'Stream "' + release.title + '" by ' + release.artist + ' (' + (release.year || '') + ') — a ' + type + ' from ARTISTTAAN, India\'s hip-hop & indie music label.';
  const image = release.cover ? origin + '/' + String(release.cover).replace(/^\/+/, '') : origin + '/assets/images/logo/og-image.jpg';

  // ----- Real, page-specific content (so the page isn't a near-empty template) -----
  const allReleases = (allData && allData.releases) || [];
  const seenSlugs = {};
  seenSlugs[slug] = true;
  const sameArtist = [];
  const sameYear = [];
  allReleases.forEach(function (r) {
    const s = slugify(r.title);
    if (!s || seenSlugs[s]) return;
    const isSame = (r.artist_id && release.artist_id && r.artist_id === release.artist_id) ||
      (r.artist && release.artist && r.artist.toLowerCase() === release.artist.toLowerCase());
    if (isSame) { seenSlugs[s] = true; sameArtist.push(r); }
    else if (r.year && r.year === release.year) { sameYear.push(r); }
  });
  const shownSameArtist = sameArtist.slice(0, 6);
  const fillers = [];
  sameYear.forEach(function (r) {
    if (shownSameArtist.length + fillers.length < 6) fillers.push(r);
  });

  const peopleMap = buildPeopleLinkMap(allData);

  const customDesc = String(release.description || '').trim();
  const isExternal = release.external === true || release.external === 1 || release.external === 'true' ||
    (release.label && String(release.label).trim() && String(release.label).trim().toLowerCase() !== 'artisttaan');
  const releaseLabel = String(release.label || (isExternal ? 'another label' : 'ARTISTTAAN')).trim();
  const aboutParts = [
    customDesc || (isExternal
      ? ('"' + release.title + '" features ' + release.artist + (release.year ? ' (' + release.year + ')' : '') +
        ' and was released by ' + releaseLabel + (release.host_artist ? ' / ' + release.host_artist : '') +
        ' — not an ARTISTTAAN label release.')
      : ('"' + release.title + '" is a ' + type + ' by ' + release.artist + (release.year ? ', released in ' + release.year : '') +
        ' via ARTISTTAAN — India\'s hip-hop & indie music label.'))
  ];
  if (isExternal) {
    aboutParts.push('This track is associated with ARTISTTAAN through our artist, but the commercial release is by ' + releaseLabel + '.');
  }
  if (artist && (artist.bio || artist.full_bio)) {
    aboutParts.push(firstSentences(artist.bio || artist.full_bio, 220));
  }
  if (sameArtist.length) {
    aboutParts.push('Other releases from ' + release.artist + ' on ARTISTTAAN include ' +
      joinNames(sameArtist.slice(0, 3).map(function (r) { return '“' + r.title + '”'; })) + '.');
  }
  aboutParts.push('Stream "' + release.title + '" on Spotify, or explore the full ARTISTTAAN discography.');
  // Link roster artist + team names inside the about paragraph
  const aboutText = linkifyPeopleInText(aboutParts.join(' '), peopleMap);

  const artistHtml = artist
    ? '<a href="/artist/' + escHtml(artist.id) + '/">' + escHtml(release.artist) + '</a>'
    : escHtml(release.artist);
  const listenHtml = (release.spotify_url && release.spotify_url !== '#' && /^https?:\/\//.test(release.spotify_url))
    ? '<a class="btn btn-primary" href="' + escHtml(release.spotify_url) + '" target="_blank" rel="noopener noreferrer">' +
      '<svg viewBox="0 0 24 24" fill="currentColor" width="18" height="18"><path d="M12 0C5.4 0 0 5.4 0 12s5.4 12 12 12 12-5.4 12-12S18.66 0 12 0zm5.521 17.34c-.24.359-.66.48-1.021.24-2.82-1.74-6.36-2.101-10.561-1.141-.418.122-.779-.179-.899-.539-.12-.421.18-.78.54-.9 4.56-1.021 8.52-.6 11.64 1.32.42.18.479.659.301 1.02zm1.44-3.3c-.301.42-.841.6-1.262.3-3.239-1.98-8.159-2.58-11.939-1.38-.479.12-1.02-.12-1.14-.6-.12-.48.12-1.021.6-1.141C9.6 9.9 15 10.561 18.72 12.84c.361.181.54.78.241 1.2zm.12-3.36C15.24 8.4 8.82 8.16 5.16 9.301c-.6.179-1.2-.181-1.38-.721-.18-.601.18-1.2.72-1.381 4.26-1.26 11.28-1.02 15.721 1.621.539.3.719 1.02.419 1.56-.299.421-1.02.599-1.559.3z"/></svg>' +
      'Listen on Spotify</a>'
    : '';
  const moreFromHtml = artist
    ? '<a data-more-artist="1" class="more-link" href="/artist/' + escHtml(artist.id) + '/">More from ' + escHtml(release.artist) + ' →</a>'
    : '';
  function relatedList(items, heading) {
    if (!items.length) return '';
    // Side-card friendly markup used by the new release page
    return items.map(function (r) {
      return '<a class="related-item" href="/release/' + slugify(r.title) + '/">' +
        '<img src="' + escHtml(assetUrlPath(r.cover)) + '" alt="' + escHtml(r.title + ' cover art') + '" width="48" height="48" loading="lazy"/>' +
        '<div class="ri-meta">' +
          '<div class="ri-title">' + escHtml(r.title) + '</div>' +
          '<div class="ri-artist">' + escHtml((r.artist || '') + (r.year ? ' · ' + r.year : '')) + '</div>' +
        '</div></a>';
    }).join('');
  }
  // Same-artist releases get their own heading; other releases are labelled
  // separately so "More from <artist>" is never wrong.
  // Prefer same-artist releases; fall back to same-year fillers.
  // New page renders these inside #related-list / #related-card.
  const relatedItems = (shownSameArtist.length ? shownSameArtist : fillers).slice(0, 6);
  const relatedHeading = shownSameArtist.length
    ? ('More from ' + escHtml(release.artist))
    : 'More from ARTISTTAAN';
  const relatedHtml = relatedList(relatedItems, relatedHeading);

  const ytId = youtubeId(release.youtube_url);
  const videoHtml = ytId
    ? '<div class="video-frame"><iframe src="https://www.youtube-nocookie.com/embed/' + ytId +
      '" title="' + escHtml(release.title + ' video') + '" loading="lazy" allow="accelerometer; encrypted-media; gyroscope; picture-in-picture; fullscreen" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"></iframe></div>' +
      '<a class="video-link" href="https://www.youtube.com/watch?v=' + ytId + '" target="_blank" rel="noopener noreferrer">Watch on YouTube →</a>'
    : '';

  // Matches the new Genius-style side-card markup (no <h2>, just rows).
  // Credit names that match roster artists or team members become profile links.
  const creditsHtml = (Array.isArray(release.credits) && release.credits.length)
    ? release.credits.filter(function (c) { return c && c.role && c.name; }).map(function (c) {
        return '<div class="credit-row"><span class="credit-role">' + escHtml(c.role) + '</span><span class="credit-name">' + personNameLink(c.name, peopleMap) + '</span></div>';
      }).join('')
    : '';

  const isAlbum = /^(album|ep)$/i.test(release.type || '');
  const ld = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': isAlbum ? 'MusicAlbum' : 'MusicRecording',
        'name': release.title,
        'url': pageUrl,
        'byArtist': { '@type': 'MusicGroup', 'name': release.artist, 'url': artist ? origin + '/artist/' + artist.id + '/' : undefined },
        'datePublished': release.year || undefined,
        'image': image,
        'description': description,
        'publisher': { '@type': 'Organization', 'name': 'ARTISTTAAN', 'url': origin + '/' },
        'sameAs': [
          (release.spotify_url && /^https?:\/\//.test(release.spotify_url)) ? release.spotify_url : null,
          ytId ? 'https://www.youtube.com/watch?v=' + ytId : null
        ].filter(Boolean)
      },
      ytId ? {
        '@type': 'VideoObject',
        'name': release.title + ' by ' + release.artist,
        'description': description,
        'thumbnailUrl': 'https://i.ytimg.com/vi/' + ytId + '/hqdefault.jpg',
        'uploadDate': /^\d{4}$/.test(String(release.year || '')) ? release.year + '-01-01' : undefined,
        'embedUrl': 'https://www.youtube.com/embed/' + ytId,
        'contentUrl': 'https://www.youtube.com/watch?v=' + ytId
      } : null,
      {
        '@type': 'BreadcrumbList',
        'itemListElement': [
          { '@type': 'ListItem', 'position': 1, 'name': 'Home', 'item': origin + '/' },
          { '@type': 'ListItem', 'position': 2, 'name': 'Releases', 'item': origin + '/releases/' },
          { '@type': 'ListItem', 'position': 3, 'name': release.title, 'item': pageUrl }
        ]
      }
    ].filter(Boolean)
  };

  // Embed the already-fetched release (and matching artist) data directly into
  // the page as inline JSON. Without this, the browser has to fetch and parse
  // the ~40KB artists.json a SECOND time client-side (the Worker just fetched
  // it above) before it can paint the cover image, title, or about text --
  // that duplicate round trip was the main cause of the 3-4s delay before
  // content appeared. release/index.html's script reads window.__RELEASE_DATA__
  // first and only falls back to fetching if it's missing (e.g. local dev).
  // CRITICAL: escape "<" so lyrics/description containing "</script>" can
  // never break out of the tag and produce an empty/broken page body.
  const inlineData = '<script>window.__RELEASE_DATA__=' +
    JSON.stringify({ release: release, artist: artist || null, people: peopleMap }).replace(/</g, '\\u003c') +
    ';</script>';

  const rewriter = new HTMLRewriter()
    .on('title#page-title', { element: function (el) { el.setInnerContent(title); } })
    .on('meta#meta-description', { element: function (el) { el.setAttribute('content', description); } })
    .on('link#canonical-url', { element: function (el) { el.setAttribute('href', pageUrl); } })
    .on('meta#og-url', { element: function (el) { el.setAttribute('content', pageUrl); } })
    .on('meta#og-title', { element: function (el) { el.setAttribute('content', title); } })
    .on('meta#og-description', { element: function (el) { el.setAttribute('content', description); } })
    .on('meta#og-image', { element: function (el) { el.setAttribute('content', image); } })
    .on('meta#twitter-title', { element: function (el) { el.setAttribute('content', title); } })
    .on('meta#twitter-description', { element: function (el) { el.setAttribute('content', description); } })
    .on('meta#twitter-image', { element: function (el) { el.setAttribute('content', image); } })
    .on('h1#rel-title', { element: function (el) { el.setInnerContent(release.title); } })
    .on('img#rel-cover', { element: function (el) {
      if (release.cover) el.setAttribute('src', assetUrlPath(release.cover));
      el.setAttribute('alt', release.title + ' cover art');
    } })
    .on('#rel-type', { element: function (el) { el.setInnerContent(release.type || 'Release'); } })
    .on('#rel-year', { element: function (el) {
      const y = release.year ? String(release.year) + ' · ARTISTTAAN' : 'ARTISTTAAN';
      el.setInnerContent(y);
    } })
    .on('span#rel-artist', { element: function (el) { el.setInnerContent(artistHtml, { html: true }); } })
    .on('div#rel-listen', { element: function (el) { if (listenHtml) el.setInnerContent(listenHtml, { html: true }); } })
    .on('div#rel-credits', { element: function (el) { if (creditsHtml) el.setInnerContent(creditsHtml, { html: true }); } })
    .on('div#rel-video', { element: function (el) { if (videoHtml) el.setInnerContent(videoHtml, { html: true }); } })
    .on('p#rel-about', { element: function (el) { el.setInnerContent(aboutText, { html: true }); } })
    .on('div#rel-more', { element: function (el) {
      if (moreFromHtml) el.setInnerContent(moreFromHtml, { html: true });
    } })
    .on('#related-list', { element: function (el) {
      if (relatedHtml) el.setInnerContent(relatedHtml, { html: true });
    } })
    .on('#related-card', { element: function (el) {
      if (relatedHtml) el.setAttribute('style', 'display:block');
    } })
    .on('#related-heading', { element: function (el) {
      if (relatedHtml) el.setInnerContent(relatedHeading, { html: true });
    } })
    .on('script#ld-json', { element: function (el) { el.setInnerContent(jsonLd(ld), { html: true }); } })
    .on('head', { element: function (el) { el.append(inlineData, { html: true }); } });

  if (release.lyrics && String(release.lyrics).trim()) {
    rewriter
      .on('#lyrics-section', { element: function (el) { el.setAttribute('class', 'section has-content'); } })
      .on('#lyrics-text', { element: function (el) { el.setInnerContent(String(release.lyrics).trim()); } });
  }
  if (creditsHtml) {
    rewriter.on('#credits-section', { element: function (el) { el.setAttribute('class', 'side-card has-content'); } });
  }
  if (videoHtml) {
    rewriter.on('#video-section', { element: function (el) { el.setAttribute('class', 'section has-content'); } });
  }
  if (aboutText) {
    rewriter.on('#about-section', { element: function (el) { el.setAttribute('class', 'section has-content'); } });
  }

  return rewriter.transform(assetResponse);
}

// ---------- Server-rendered culture-article meta tags ----------
//
// culture/index.html used to route articles through a #hash, which the
// server (and search engines, and link-preview bots) never sees, and even
// after switching to real /culture/<slug>/ paths, the raw HTML for that path
// still starts out as the generic "Culture" page until client-side JS loads
// the article and rewrites the tags. This does the same rewrite server-side,
// before the response leaves the Worker, by pulling the post's frontmatter
// straight from GitHub (the same source of truth the CMS commits to, so a
// newly-published post gets correct tags immediately without a redeploy).
const CULTURE_REPO_OWNER = 'aamirkunwar';
const CULTURE_REPO_NAME = 'artisttaan';
const CULTURE_REPO_BRANCH = 'main';

function parseFrontMatter(text) {
  const match = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) return { meta: {}, body: text };
  const meta = {};
  match[1].split('\n').forEach(function (line) {
    const i = line.indexOf(':');
    if (i === -1) return;
    const key = line.slice(0, i).trim();
    const val = line.slice(i + 1).trim().replace(/^['"]|['"]$/g, '');
    meta[key] = val;
  });
  const excerptMatch = match[1].match(/excerpt:\s*>-\n([\s\S]*?)(?=\n\w|$)/);
  if (excerptMatch) meta.excerpt = excerptMatch[1].replace(/^\s{2}/gm, '').replace(/\n/g, ' ').trim();
  return { meta: meta, body: match[2].trim() };
}

async function renderCultureMeta(assetResponse, slug, origin, ctx) {
  // Guard against a malicious/odd slug being used to build the GitHub URL.
  if (!/^[A-Za-z0-9._-]+$/.test(slug)) return assetResponse;

  // This used to hit raw.githubusercontent.com on EVERY request for every
  // culture article -- an uncached external round-trip on the hot path of a
  // page people actually read and share. Cache the parsed frontmatter at
  // Cloudflare's edge (same caches.default + ctx.waitUntil pattern already
  // used for Spotify top tracks below) for 10 minutes. A freshly published
  // post is still live almost immediately, and every request after the
  // first one for a given slug skips GitHub entirely.
  const cache = caches.default;
  const cacheKey = new Request('https://artisttaanmusic.com/__cache/culture-meta/' + slug);

  let meta;
  const cachedHit = await cache.match(cacheKey);
  if (cachedHit) {
    meta = await cachedHit.json();
  } else {
    try {
      const rawUrl =
        'https://raw.githubusercontent.com/' + CULTURE_REPO_OWNER + '/' + CULTURE_REPO_NAME +
        '/' + CULTURE_REPO_BRANCH + '/culture/posts/' + slug + '.md';
      const res = await fetch(rawUrl);
      if (!res.ok) return assetResponse; // Unknown slug -- let the client-side "not found" state handle it.
      const text = await res.text();
      meta = parseFrontMatter(text).meta;

      const cacheResponse = new Response(JSON.stringify(meta), {
        headers: { 'content-type': 'application/json', 'Cache-Control': 'public, max-age=600' },
      });
      if (ctx) ctx.waitUntil(cache.put(cacheKey, cacheResponse));
    } catch (e) {
      console.error('renderCultureMeta: could not load post from GitHub', e);
      return assetResponse;
    }
  }

  if (!meta || !meta.title) return assetResponse;

  const pageUrl = origin + '/culture/' + slug + '/';
  const title = meta.title + ' — ARTISTTAAN';
  const ogTitle = meta.title + ' | ARTISTTAAN';
  const description = meta.excerpt || "Interviews, articles, and hip-hop updates from ARTISTTAAN. The voice of India's underground.";
  const image = meta.cover ? origin + '/' + String(meta.cover).replace(/^\/+/, '') : origin + '/assets/images/logo/og-image.jpg';

  return new HTMLRewriter()
    .on('title#page-title', { element: function (el) { el.setInnerContent(title); } })
    .on('meta#meta-description', { element: function (el) { el.setAttribute('content', description); } })
    .on('link#canonical-url', { element: function (el) { el.setAttribute('href', pageUrl); } })
    .on('meta#og-url', { element: function (el) { el.setAttribute('content', pageUrl); } })
    .on('meta#og-title', { element: function (el) { el.setAttribute('content', ogTitle); } })
    .on('meta#og-description', { element: function (el) { el.setAttribute('content', description); } })
    .on('meta#og-image', { element: function (el) { el.setAttribute('content', image); } })
    .on('meta#twitter-title', { element: function (el) { el.setAttribute('content', ogTitle); } })
    .on('meta#twitter-description', { element: function (el) { el.setAttribute('content', description); } })
    .on('meta#twitter-image', { element: function (el) { el.setAttribute('content', image); } })
    .transform(assetResponse);
}

function jsonResponse(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { 'content-type': 'application/json' },
  });
}

// ---------- Members-only (email-unlocked) files ----------
//
// /subscribe sets an HttpOnly cookie whose value is an HMAC of a fixed string,
// keyed with a server secret (UNLOCK_SECRET, falling back to BREVO_API_KEY).
// It can't be forged without the secret. /assets/protected/* is only served
// when the cookie matches.

const UNLOCK_COOKIE = 'aat_unlock';

async function unlockToken(env) {
  const secret = env.UNLOCK_SECRET || env.BREVO_API_KEY || '';
  if (!secret) return null;
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode('artisttaan-unlock-v1'));
  return Array.from(new Uint8Array(sig)).map(function (b) { return b.toString(16).padStart(2, '0'); }).join('');
}

async function withUnlockCookie(response, env) {
  const token = await unlockToken(env);
  if (token) {
    response.headers.append(
      'Set-Cookie',
      UNLOCK_COOKIE + '=' + token + '; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax'
    );
  }
  return response;
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function handleProtectedAsset(request, env) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method not allowed', { status: 405 });
  }
  const token = await unlockToken(env);
  const cookieHeader = request.headers.get('Cookie') || '';
  const m = cookieHeader.match(new RegExp('(?:^|;\\s*)' + UNLOCK_COOKIE + '=([0-9a-f]+)'));
  if (!token || !m || !timingSafeEqual(m[1], token)) {
    return new Response('Enter your email to unlock this content.', {
      status: 403,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'Cache-Control': 'private, no-store' },
    });
  }
  const assetResponse = await env.ASSETS.fetch(request);
  const out = new Response(assetResponse.body, assetResponse);
  out.headers.set('Cache-Control', 'private, no-store');
  out.headers.set('X-Robots-Tag', 'noindex');
  return out;
}

// ---------- Newsletter signup ----------

async function handleSubscribe(request, env) {
  let data;
  try {
    data = await request.json();
  } catch (e) {
    return jsonResponse({ error: 'Invalid request.' }, 400);
  }

  const email = (data.email || '').trim();
  const botField = data.botField || '';

  if (botField) {
    // Honeypot triggered by a bot -- pretend success, do nothing.
    return jsonResponse({ success: true });
  }

  const isValidEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
  if (!isValidEmail) {
    return jsonResponse({ error: 'Please enter a valid email address.' }, 400);
  }

  if (!env.BREVO_API_KEY) {
    console.error('BREVO_API_KEY is not set.');
    return jsonResponse({ error: 'Server is not configured. Please try again later.' }, 500);
  }

  try {
    const response = await fetch('https://api.brevo.com/v3/contacts', {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'api-key': env.BREVO_API_KEY,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        email: email,
        listIds: [BREVO_LIST_ID],
        updateEnabled: true,
      }),
    });

    if (response.ok) {
      return withUnlockCookie(jsonResponse({ success: true }), env);
    }

    const errorData = await response.json().catch(function () { return {}; });

    if (errorData.code === 'duplicate_parameter') {
      return withUnlockCookie(jsonResponse({ success: true, alreadySubscribed: true }), env);
    }

    console.error('Brevo contacts API error:', response.status, errorData);
    return jsonResponse({ error: 'Could not subscribe right now. Please try again later.' }, 502);
  } catch (err) {
    console.error('Subscribe error:', err);
    return jsonResponse({ error: 'Something went wrong. Please try again later.' }, 500);
  }
}

// ---------- Demo submission ----------

async function handleDemo(request, env, ctx) {
  let form;
  try {
    form = await request.formData();
  } catch (e) {
    return jsonResponse({ error: 'Invalid submission.' }, 400);
  }

  // Honeypot field from the form -- if filled, silently pretend success.
  const botField = (form.get('bot-field') || '').toString();
  if (botField) {
    return jsonResponse({ success: true });
  }

  const artistName = (form.get('artistName') || '').toString().trim();
  const email = (form.get('email') || '').toString().trim();
  const instagram = (form.get('instagram') || '').toString().trim();
  const demoLink = (form.get('demoLink') || '').toString().trim();
  const about = (form.get('about') || '').toString().trim();

  const isValidEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
  if (!artistName || !isValidEmail || !about) {
    return jsonResponse({ error: 'Please fill in the required fields.' }, 400);
  }

  if (!env.BREVO_API_KEY || !env.TEAM_EMAIL || !env.SENDER_EMAIL) {
    console.error('Missing BREVO_API_KEY, TEAM_EMAIL, or SENDER_EMAIL.');
    return jsonResponse({ error: 'Server is not configured. Please try again later.' }, 500);
  }

  const htmlContent =
    '<h2>New Demo Submission</h2>' +
    '<p><strong>Artist Name:</strong> ' + escapeHtml(artistName) + '</p>' +
    '<p><strong>Email:</strong> ' + escapeHtml(email) + '</p>' +
    '<p><strong>Instagram:</strong> @' + escapeHtml(instagram) + '</p>' +
    '<p><strong>Demo Link:</strong> ' + escapeHtml(demoLink) + '</p>' +
    '<p><strong>About:</strong><br>' + escapeHtml(about).replace(/\n/g, '<br>') + '</p>';

  // A plain-text alternative alongside the HTML body. Spam filters commonly
  // score HTML-only emails (no text/plain part) as more suspicious, so this
  // is a small deliverability improvement, not just a fallback for old
  // email clients.
  const textContent =
    'New Demo Submission\n\n' +
    'Artist Name: ' + artistName + '\n' +
    'Email: ' + email + '\n' +
    'Instagram: @' + instagram + '\n' +
    'Demo Link: ' + demoLink + '\n\n' +
    'About:\n' + about;

  const emailPayload = {
    sender: { email: env.SENDER_EMAIL, name: 'ARTISTTAAN Website' },
    to: [{ email: env.TEAM_EMAIL }],
    replyTo: { email: email, name: artistName },
    subject: 'New Demo Submission - ' + artistName,
    htmlContent: htmlContent,
    textContent: textContent,
  };

  // Add the submitter to the Brevo "Demo Submissions" list. The comment here
  // always said this "doesn't block" the team-notification email, but the
  // code used to `await` it right before sending that email anyway -- two
  // sequential external API calls on the response path for no reason, since
  // nothing below depends on this one's result. ctx.waitUntil actually makes
  // it non-blocking: the response goes out as soon as the email send below
  // finishes, and this keeps running in the background. Any failure here is
  // still just logged, never surfaced to the submitter.
  const contactAddPromise = fetch('https://api.brevo.com/v3/contacts', {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'api-key': env.BREVO_API_KEY,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      email: email,
      listIds: [BREVO_LIST_ID],
      updateEnabled: true,
      attributes: {
        ARTIST_NAME: artistName,
        INSTAGRAM: instagram,
        DEMO_LINK: demoLink,
      },
    }),
  })
    .then(async function (contactResponse) {
      if (!contactResponse.ok) {
        const contactError = await contactResponse.json().catch(function () { return {}; });
        if (contactError.code !== 'duplicate_parameter') {
          console.error('Brevo contacts API error (demo):', contactResponse.status, contactError);
        }
      }
    })
    .catch(function (err) {
      console.error('Brevo contacts add error (demo):', err);
    });
  if (ctx) ctx.waitUntil(contactAddPromise);

  // Attach the demo file if one was uploaded, up to ~8MB.
  const file = form.get('attachment');
  if (file && typeof file === 'object' && file.size > 0) {
    const MAX_SIZE = 8 * 1024 * 1024;
    if (file.size > MAX_SIZE) {
      return jsonResponse({ error: 'File is too large. Please keep it under 8MB.' }, 400);
    }
    const buffer = await file.arrayBuffer();
    const base64 = arrayBufferToBase64(buffer);
    emailPayload.attachment = [
      { content: base64, name: file.name || 'demo-file' },
    ];
  }

  try {
    const response = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'api-key': env.BREVO_API_KEY,
        'content-type': 'application/json',
      },
      body: JSON.stringify(emailPayload),
    });

    if (response.ok) {
      return jsonResponse({ success: true });
    }

    const errorData = await response.json().catch(function () { return {}; });
    console.error('Brevo email API error:', response.status, errorData);
    return jsonResponse({ error: 'Could not send your demo right now. Please try again later.' }, 502);
  } catch (err) {
    console.error('Demo submit error:', err);
    return jsonResponse({ error: 'Something went wrong. Please try again later.' }, 500);
  }
}

function escapeHtml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function arrayBufferToBase64(buffer) {
  let binary = '';
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

// ---------- Spotify top tracks ----------
//
// Pulls an artist's top tracks straight from Spotify's own Web API using the
// "Client Credentials" flow -- this is app-to-app authentication, not tied
// to any Spotify user login. Requires SPOTIFY_CLIENT_ID and
// SPOTIFY_CLIENT_SECRET (see the file header above).
//
// CURRENTLY UNREACHABLE: since Nov 27 2024, Spotify gated this exact
// endpoint (GET /artists/{id}/top-tracks) behind "Extended Quota Mode",
// which requires a registered business + 250k/mo active users + a launched
// consumer service. A normal Development-Mode Spotify app gets a 403 here
// no matter how correct the client ID/secret are, which the try/catch below
// turns into the 502 you'll see client-side. There is no code-side fix for
// this -- it's a Spotify access-tier restriction, not a bug. The artist
// page now renders top tracks from the hand-curated "top_tracks" array in
// assets/data/artists.json instead (see readme.md). This endpoint is left
// in place, unused, in case Extended Quota Mode is ever granted later.
//
// Note on "monthly listeners": Spotify's public API does not expose that
// number anywhere -- it only exists on open.spotify.com's own private
// frontend, so it isn't something this endpoint (or any legitimate
// integration) can pull in. Top tracks, however, is a fully supported
// public endpoint and is what this powers.

let cachedSpotifyToken = null; // { token, expiresAt } -- reused across requests within the same Worker isolate

async function getSpotifyToken(env) {
  if (cachedSpotifyToken && cachedSpotifyToken.expiresAt > Date.now()) {
    return cachedSpotifyToken.token;
  }
  if (!env.SPOTIFY_CLIENT_ID || !env.SPOTIFY_CLIENT_SECRET) {
    throw new Error('Spotify credentials are not configured.');
  }
  const basic = btoa(env.SPOTIFY_CLIENT_ID + ':' + env.SPOTIFY_CLIENT_SECRET);
  const res = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + basic,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  });
  if (!res.ok) throw new Error('Could not get a Spotify access token (status ' + res.status + ').');
  const data = await res.json();
  cachedSpotifyToken = {
    token: data.access_token,
    expiresAt: Date.now() + (data.expires_in - 60) * 1000, // refresh a minute early, just in case
  };
  return cachedSpotifyToken.token;
}

// Pulls the Spotify artist ID out of a full profile URL, e.g.
// "https://open.spotify.com/artist/0XHapa0VH6XHwA3wlqextO?si=abc123"
// -> "0XHapa0VH6XHwA3wlqextO". Works with or without a trailing query string.
function extractSpotifyArtistId(spotifyUrl) {
  if (!spotifyUrl) return null;
  const match = String(spotifyUrl).match(/artist\/([A-Za-z0-9]+)/);
  return match ? match[1] : null;
}

function formatDuration(ms) {
  const totalSeconds = Math.round(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes + ':' + String(seconds).padStart(2, '0');
}

async function handleSpotifyTopTracks(request, env, ctx, artistSlug) {
  // Cache the finished JSON response for a few hours -- top tracks don't
  // change often, and this keeps us well within Spotify's rate limits
  // regardless of how much traffic the site gets.
  const cache = caches.default;
  const cacheKey = new Request('https://artisttaanmusic.com/__cache/spotify-top-tracks/' + artistSlug);
  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  let artist;
  try {
    const data = await getArtistsData(request.url, env);
    artist = (data.artists || []).find(function (a) { return a.id === artistSlug; });
  } catch (e) {
    console.error('handleSpotifyTopTracks: could not load artists.json', e);
    return jsonResponse({ error: 'Could not load artist data.' }, 500);
  }

  if (!artist) return jsonResponse({ error: 'Unknown artist.' }, 404);

  const spotifyArtistId = extractSpotifyArtistId(artist.spotify_url);
  if (!spotifyArtistId) return jsonResponse({ error: 'No Spotify link on file for this artist.' }, 404);

  let token;
  try {
    token = await getSpotifyToken(env);
  } catch (e) {
    console.error('handleSpotifyTopTracks: token error', e);
    return jsonResponse({ error: 'Spotify is not configured yet.' }, 500);
  }

  let tracks;
  try {
    const res = await fetch(
      'https://api.spotify.com/v1/artists/' + spotifyArtistId + '/top-tracks?market=IN',
      { headers: { Authorization: 'Bearer ' + token } }
    );
    if (!res.ok) throw new Error('Spotify API returned status ' + res.status);
    const data = await res.json();
    tracks = (data.tracks || []).slice(0, 5).map(function (t) {
      return {
        name: t.name,
        album: t.album ? t.album.name : '',
        image: t.album && t.album.images && t.album.images[0] ? t.album.images[0].url : '',
        url: t.external_urls ? t.external_urls.spotify : '',
        duration: formatDuration(t.duration_ms),
      };
    });
  } catch (e) {
    console.error('handleSpotifyTopTracks: fetch error', e);
    return jsonResponse({ error: 'Could not load top tracks right now.' }, 502);
  }

  const response = new Response(JSON.stringify({ tracks: tracks }), {
    status: 200,
    headers: {
      'content-type': 'application/json',
      'Cache-Control': 'public, max-age=21600', // 6 hours
    },
  });
  ctx.waitUntil(cache.put(cacheKey, response.clone()));
  return response;
}
