/** Public client-facing preview hosted on asoldi.com (Hostinger). */
export const PUBLIC_SALES_ORIGIN = 'https://asoldi.com';
export const LAN_MAKER_ORIGIN = 'http://192.168.68.92:3000';
export const LAN_ASOLDI_ORIGIN = 'http://192.168.68.92:3200';

function sanitizeText(value = '') {
  return String(value ?? '').trim();
}

export function isLoopbackHostname(hostname = '') {
  return /^(localhost|127\.0\.0\.1|0\.0\.0\.0)$/i.test(sanitizeText(hostname));
}

export function isPrivateLanHostname(hostname = '') {
  return /^(192\.168\.|10\.\d+\.|172\.(1[6-9]|2\d|3[0-1])\.)/.test(sanitizeText(hostname));
}

export function isPublicInternetHostname(hostname = '') {
  return /(^|\.)asoldi\.com$/i.test(sanitizeText(hostname));
}

function originFromCandidate(value = '') {
  const raw = sanitizeText(value);
  if (!raw) return '';
  const hasProtocol = /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(raw);
  const withProtocol = hasProtocol ? raw : `http://${raw}`;
  try {
    const parsed = new URL(withProtocol);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return '';
  }
}

export function buildSalesPreviewPath(clientId = '') {
  const id = sanitizeText(clientId);
  if (!id) return '';
  return `/sales-preview/${encodeURIComponent(id)}/`;
}

export function buildSalesPreviewContractPath(clientId = '') {
  const path = buildSalesPreviewPath(clientId);
  return path ? `${path.replace(/\/+$/, '')}/kontrakt` : '';
}

export function buildPublicSalesPreviewUrl(clientId = '') {
  const path = buildSalesPreviewPath(clientId);
  return path ? `${PUBLIC_SALES_ORIGIN}${path}` : '';
}

export function buildPublicSalesPreviewContractUrl(clientId = '') {
  const path = buildSalesPreviewContractPath(clientId);
  return path ? `${PUBLIC_SALES_ORIGIN}${path}` : '';
}

export function toPublicSalesPreviewUrl(value = '', clientId = '') {
  const raw = sanitizeText(value);
  if (/^https:\/\/asoldi\.com\/sales-preview\//i.test(raw)) return raw;
  const id = sanitizeText(clientId);
  if (id) return buildPublicSalesPreviewUrl(id);
  if (!raw) return '';
  if (raw.startsWith('/sales-preview/')) {
    return `${PUBLIC_SALES_ORIGIN}${raw.startsWith('/') ? raw : `/${raw}`}`;
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (isLoopbackHostname(parsed.hostname) || isPrivateLanHostname(parsed.hostname)) return '';
    if (/\/sales-preview\//i.test(parsed.pathname)) {
      return `${PUBLIC_SALES_ORIGIN}${parsed.pathname}${parsed.search || ''}${parsed.hash || ''}`;
    }
    return parsed.toString();
  } catch {
    return '';
  }
}

export function clientHasSalesPreviewSnapshot(client = {}) {
  return Boolean(
    sanitizeText(client?.websiteImport?.previewUrl) ||
      sanitizeText(client?.websiteImport?.importRoot) ||
      sanitizeText(client?.websiteImport?.importedAt)
  );
}

export function buildLaptopPreviewEntry(client = {}) {
  const id = sanitizeText(client?.id);
  if (!id || !clientHasSalesPreviewSnapshot(client)) return null;
  const publicPreviewUrl = buildPublicSalesPreviewUrl(id);
  return {
    id,
    businessName: sanitizeText(client?.businessName) || 'Unnamed business',
    status: sanitizeText(client?.status) || 'active',
    runId: sanitizeText(client?.makerRun?.runId),
    importedAt: sanitizeText(client?.websiteImport?.importedAt),
    publicPreviewPublishedAt: sanitizeText(client?.websiteImport?.publicPreviewPublishedAt),
    publicPreviewUrl,
    laptopUrl: publicPreviewUrl,
    livePreviewPath: buildSalesPreviewPath(id),
    makerPreviewUrl: publicPreviewUrl,
  };
}

function pickPrivateLanOrigin(candidates = [], fallback = '') {
  for (const candidate of candidates) {
    const origin = originFromCandidate(candidate);
    if (!origin) continue;
    let hostname = '';
    try {
      hostname = new URL(origin).hostname;
    } catch {
      continue;
    }
    if (isLoopbackHostname(hostname)) continue;
    if (isPublicInternetHostname(hostname)) continue;
    if (isPrivateLanHostname(hostname)) return origin;
  }
  return fallback;
}

export function pickLanMakerOrigin(candidates = []) {
  return pickPrivateLanOrigin(candidates, LAN_MAKER_ORIGIN);
}

export function pickLanAsoldiOrigin(candidates = []) {
  return pickPrivateLanOrigin(candidates, LAN_ASOLDI_ORIGIN);
}

export function isPrivateMakerUrl(value = '') {
  const raw = sanitizeText(value);
  if (!raw) return false;
  try {
    const hostname = new URL(originFromCandidate(raw) || raw).hostname;
    return isLoopbackHostname(hostname) || isPrivateLanHostname(hostname);
  } catch {
    return /localhost|127\.0\.0\.1|0\.0\.0\.0|192\.168\.|10\.\d+\.|172\.(1[6-9]|2\d|3[0-1])\./i.test(raw);
  }
}

export function lanAsoldiOriginFromMakerUrl(makerUrl = '', fallback = LAN_ASOLDI_ORIGIN) {
  try {
    const parsed = new URL(originFromCandidate(makerUrl) || makerUrl);
    if (isLoopbackHostname(parsed.hostname) || isPrivateLanHostname(parsed.hostname)) {
      return `http://${parsed.hostname}:3200`;
    }
  } catch {
    // Keep the office default when the Maker URL is missing or public.
  }
  return fallback;
}

export function buildMakerExportUrl({
  makerBaseUrl = '',
  runId = '',
  step = 'latest',
  siteFolder = 'site',
  clientId = '',
  persist = false,
} = {}) {
  const origin = originFromCandidate(makerBaseUrl);
  const id = sanitizeText(runId);
  if (!origin || !id) return '';
  const folder = sanitizeText(siteFolder) || 'site';
  const exportStep = sanitizeText(step) || 'latest';
  const baseUrl = sanitizeText(clientId)
    ? buildPublicSalesPreviewUrl(clientId)
    : `${PUBLIC_SALES_ORIGIN}/${encodeURIComponent(folder)}`;
  const url = new URL(`${origin}/api/runs/${encodeURIComponent(id)}/export`);
  url.searchParams.set('step', exportStep);
  url.searchParams.set('baseUrl', baseUrl);
  url.searchParams.set('siteFolder', folder);
  if (persist) url.searchParams.set('persist', '1');
  return url.toString();
}

export function buildPreviewBundleUploadUrl(clientId = '', origin = PUBLIC_SALES_ORIGIN) {
  const id = sanitizeText(clientId);
  if (!id) return '';
  const base = originFromCandidate(origin) || PUBLIC_SALES_ORIGIN;
  return `${base}/api/admin/sales/${encodeURIComponent(id)}/receive-preview-bundle`;
}

export function clientNeedsPublicPreviewSnapshot(client = {}) {
  if (String(client?.product || '').trim().toLowerCase() === 'ssu') return false;
  if (!sanitizeText(client?.id) || !sanitizeText(client?.makerRun?.runId)) return false;
  return !sanitizeText(client?.websiteImport?.importRoot);
}

export const PREVIEW_ROBOTS_TAG = 'noindex, nofollow, noarchive, nosnippet, noimageindex';

const PREVIEW_CRAWLER_RE = /googlebot|google-inspectiontool|adsbot-google|bingbot|slurp|duckduckbot|baiduspider|yandex(?:bot|images)|facebookexternalhit|twitterbot|linkedinbot|applebot|gptbot|chatgpt-user|ccbot|anthropic-ai|claudebot|bytespider|petalbot|semrushbot|ahrefsbot|mj12bot|dotbot|ia_archiver|amazonbot|meta-externalagent/i;

export function isPreviewCrawler(userAgent = '') {
  return PREVIEW_CRAWLER_RE.test(String(userAgent || ''));
}

export function isPreviewProtectedPath(pathname = '') {
  const p = String(pathname || '').split('?')[0];
  return (
    p.startsWith('/sales-preview') ||
    p.startsWith('/live-preview') ||
    p === '/previews' ||
    p.startsWith('/previews/') ||
    p.startsWith('/api/public/previews') ||
    p.startsWith('/api/public/sales-preview')
  );
}

export function applySalesPreviewSecurityHeaders(res) {
  if (!res || typeof res.setHeader !== 'function') return;
  res.setHeader('X-Robots-Tag', PREVIEW_ROBOTS_TAG);
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Cache-Control', 'no-store');
}

export function injectPreviewRobotsMeta(html = '') {
  let source = String(html ?? '');
  source = source.replace(/<meta\b[^>]*name=["'](?:robots|googlebot|referrer)["'][^>]*>/gi, '');
  const tags = '<meta name="robots" content="noindex,nofollow,noarchive,nosnippet,noimageindex"><meta name="googlebot" content="noindex,nofollow,noarchive,nosnippet,noimageindex"><meta name="referrer" content="no-referrer">';
  if (/<head\b[^>]*>/i.test(source)) {
    return source.replace(/<head\b[^>]*>/i, (open) => `${open}${tags}`);
  }
  if (/<html\b[^>]*>/i.test(source)) {
    return source.replace(/<html\b[^>]*>/i, (open) => `${open}<head>${tags}</head>`);
  }
  return `${tags}${source}`;
}

export function injectPreviewBaseHref(html = '', clientId = '') {
  const href = buildSalesPreviewPath(clientId);
  const source = String(html ?? '');
  if (!href) return source;
  const tag = `<base href="${href}">`;
  if (/<base\b[^>]*>/i.test(source)) {
    return source.replace(/<base\b[^>]*>/i, tag);
  }
  if (/<head\b[^>]*>/i.test(source)) {
    return source.replace(/<head\b[^>]*>/i, (open) => `${open}${tag}`);
  }
  if (/<html\b[^>]*>/i.test(source)) {
    return source.replace(/<html\b[^>]*>/i, (open) => `${open}<head>${tag}</head>`);
  }
  return `${tag}${source}`;
}

function escapeHtmlAttr(value = '') {
  return sanitizeText(value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;');
}

const REVSLIDER_FREEZE_STYLE_ID = 'asoldi-revslider-freeze';

function attrValue(attrs = '', name = '') {
  const match = new RegExp(`\\b${name}\\s*=\\s*(["'])([\\s\\S]*?)\\1`, 'i').exec(String(attrs || ''));
  return match ? String(match[2] || '').trim() : '';
}

function pickRevSliderBgUrl(attrs = '') {
  const candidates = ['src', 'data-lazyload', 'data-src', 'data-bg'].map((name) => attrValue(attrs, name));
  const usable = (url) => Boolean(url) && !/dummy\.png(?:\?|$)/i.test(url);
  const local = (url) => usable(url) && !/^(?:https?:)?\/\//i.test(url);
  return candidates.find(local) || candidates.find(usable) || '';
}

function escapeCssUrl(url = '') {
  return String(url || '')
    .replace(/\\/g, '/')
    .replace(/"/g, '%22')
    .replace(/[()]/g, (ch) => (ch === '(' ? '%28' : '%29'));
}

function looksLikeFrozenRevSlider(html = '') {
  return /revslider-initialised|<rs-sbg\b|Runtime Modification - Img tag/i.test(String(html || ''));
}

/**
 * Clones captured after Slider Revolution has already run store empty canvases
 * (the bitmap does not serialize) and an init script that crashes on replay,
 * wiping the hero. Paint the local slide image and do not re-run the engine.
 */
export function freezeRevolutionSliderHtml(html = '') {
  const source = String(html || '');
  if (!source || !looksLikeFrozenRevSlider(source)) return source;
  let out = source;

  out = out.replace(/<rs-sbg\b([^>]*)>/gi, (full, attrs) => {
    if (/\bdata-asoldi-rs-bg\b/i.test(attrs)) return full;
    const url = pickRevSliderBgUrl(attrs);
    if (!url) return full;
    const cssUrl = escapeCssUrl(url);
    const attrUrl = escapeHtmlAttr(url);
    let next = `${attrs} data-asoldi-rs-bg="1"`;
    const bg = `background-image:url("${cssUrl}")!important`;
    if (/\sstyle\s*=\s*(["'])/i.test(next)) {
      next = next.replace(/\sstyle\s*=\s*(["'])([\s\S]*?)\1/i, (_, quote, style) => {
        const trimmed = String(style || '').trim().replace(/;?\s*$/, '');
        return ` style=${quote}${trimmed}${trimmed ? ';' : ''}${bg}${quote}`;
      });
    } else {
      next += ` style="${bg}"`;
    }
    return `<rs-sbg${next}><img src="${attrUrl}" alt="" style="width:100%;height:100%;object-fit:cover;position:absolute;inset:0;display:block">`;
  });

  out = out.replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (full, attrs, body) => {
    const src = attrValue(attrs, 'src');
    if (/revslider\/public\/assets\/js\/|(?:^|[\\/])rs6(?:\.min)?\.js|(?:^|[\\/])rbtools(?:\.min)?\.js/i.test(src)) {
      return '';
    }
    if (/function\s+setREVStartSize\s*\(/.test(body) && !/RS_MODULES\.modules\s*\[/.test(body)) return full;
    if (/RS_MODULES|revapi\d+|once\s*=\s*false|revslider_showDoubleJqueryError/i.test(body)) {
      if (/setREVStartSize\s*\(/.test(body) && !/function\s+setREVStartSize/.test(body)) {
        const call = body.match(/setREVStartSize\s*\([^;]*\)\s*;/);
        return call ? `<script${attrs}>${call[0]}</script>` : '';
      }
      return '';
    }
    return full;
  });

  if (!new RegExp(`id=["']${REVSLIDER_FREEZE_STYLE_ID}["']`).test(out)) {
    const css = `<style id="${REVSLIDER_FREEZE_STYLE_ID}">rs-sbg canvas{display:none!important}rs-sbg{background-size:cover!important;background-position:center!important;background-repeat:no-repeat!important}rs-module-wrap{left:0!important;width:100%!important;max-width:100%!important}rs-module.revslider-initialised rs-slide:not([data-isactiveslide="true"]){visibility:hidden!important;pointer-events:none!important}</style>`;
    if (/<head\b[^>]*>/i.test(out)) out = out.replace(/<head\b[^>]*>/i, (open) => `${open}${css}`);
    else out = `${css}${out}`;
  }
  return out;
}

export function injectSalesPreviewContractWidget(html = '', clientId = '') {
  const id = sanitizeText(clientId);
  const source = String(html ?? '');
  if (!id) return source;
  const src = '/sales-preview-contract.js?v=kontrakt-8';
  if (/\bsales-preview-contract\.js\b/i.test(source)) {
    return source.replace(
      /src=(["'])[^"']*sales-preview-contract\.js[^"']*\1/i,
      `src="${src}"`
    );
  }
  const tag = `<script src="${src}" data-sales-client-id="${escapeHtmlAttr(id)}" charset="utf-8" defer></script>`;
  if (/<\/body>/i.test(source)) return source.replace(/<\/body>/i, `${tag}</body>`);
  return `${source}${tag}`;
}

export function renderSalesPreviewSigningEmbed({ title = 'Kontrakt', clientId = '' } = {}) {
  const html = `<!DOCTYPE html>
<html lang="no">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex,nofollow,noarchive,nosnippet,noimageindex">
<meta name="googlebot" content="noindex,nofollow,noarchive,nosnippet,noimageindex">
<title>${escapeHtmlAttr(title) || 'Kontrakt'}</title>
<style>html,body{margin:0;min-height:100%;background:#111}</style>
</head>
<body></body>
</html>`;
  return injectSalesPreviewContractWidget(html, clientId);
}

function decodePreviewRouteParam(raw = '') {
  let decoded = String(raw || '/').replace(/&amp;/g, '&');
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // Keep the raw route if it is not URI-encoded.
  }
  decoded = decoded.trim() || '/';
  const hashIndex = decoded.indexOf('#');
  const hash = hashIndex >= 0 ? decoded.slice(hashIndex) : '';
  let route = (hashIndex >= 0 ? decoded.slice(0, hashIndex) : decoded).trim() || '/';
  if (!route.startsWith('/')) route = `/${route}`;
  return { route, hash };
}

function makerPreviewAssetRe() {
  return /(?:https?:\/\/[^"'()\s<>]+)?(?:\/sales-preview\/[^/]+)?(?:\.\.\/|\.\/)?\/?preview\/[^"'/?#\s<>]+\/(?:custom|step\/[^/"'?<>]+)\/asset\?id=([a-zA-Z0-9._-]+)(?:&amp;|&[a-zA-Z0-9._=-]*)*/gi;
}

function makerPreviewPageRe() {
  return /(?:https?:\/\/[^"'()\s<>]+)?(?:\/sales-preview\/[^/]+)?(?:\.\.\/|\.\/)?\/?preview\/[^"'/?#\s<>]+\/(?:custom(?:\/view)?|step\/[^/"'?<>]+)(?!\/asset)(?:\?route=([^"'\s<>]*))?/gi;
}

/**
 * Custom-site HTML often bakes in Website Maker preview URLs
 * (`/preview/<run>/custom/asset?id=webflow.js`). Those only work on the
 * operator PC. Rewrite them to files inside the static snapshot.
 */
/**
 * Sibling routes resolved against a file URL become
 * `…/home_v2.html/html/freshfood/demo/assets/x.css`. Collapse the duplicated
 * `file.html/dir/` prefix so the live template path works.
 */
export function repairHtmlFileUsedAsDirectoryUrl(value = '') {
  const raw = String(value || '').trim();
  if (!/^https?:\/\//i.test(raw)) return raw;
  try {
    const url = new URL(raw);
    const match = url.pathname.match(/^(.*\/)([^/]+\.html?)\/(.+)$/i);
    if (!match) return raw;
    const dir = match[1];
    const rest = match[3].replace(/^\/+/, '');
    const dirPrefix = dir.replace(/^\/+|\/+$/g, '');
    if (!dirPrefix || !rest.startsWith(`${dirPrefix}/`)) return raw;
    url.pathname = `${dir}${rest.slice(dirPrefix.length + 1)}`;
    return url.toString();
  } catch {
    return raw;
  }
}

export function repairHtmlFileUsedAsDirectoryUrls(text = '') {
  return String(text || '').replace(/https?:\/\/[^"'()\s<>]+/gi, (url) =>
    repairHtmlFileUsedAsDirectoryUrl(url)
  );
}

export function rewriteMakerPreviewRefs(text = '', { rootAbsolute = false } = {}) {
  const assetHref = (id) => (rootAbsolute ? `/assets/${id}` : `assets/${id}`);
  const pageHref = (route, hash) => {
    if (route === '/') return `${rootAbsolute ? '/' : './'}${hash}`;
    return `${rootAbsolute ? route : `.${route}`}${hash}`;
  };
  let out = String(text || '');
  out = out.replace(makerPreviewAssetRe(), (_m, id) => assetHref(id));
  out = out.replace(makerPreviewPageRe(), (_m, routeRaw) => {
    const { route, hash } = decodePreviewRouteParam(routeRaw || '/');
    return pageHref(route, hash);
  });
  return out;
}

/**
 * Exported sites often reference assets with root-absolute paths (/css/x.css).
 * Those escape /sales-preview/<id>/ and hit the main asoldi.com site, so the
 * preview loses its styling. Rewrite them back into the preview folder.
 */
export function rewritePreviewAssetPaths(text = '', clientId = '') {
  const prefix = buildSalesPreviewPath(clientId);
  let out = repairHtmlFileUsedAsDirectoryUrls(String(text ?? ''));
  if (!prefix) return out;
  out = rewriteMakerPreviewRefs(out, { rootAbsolute: true });
  out = out.replace(/localasset:\/\/([a-zA-Z0-9._-]+)/gi, (_m, id) => `assets/${id}`);
  const fix = (url = '') => {
    const raw = String(url || '');
    if (!raw.startsWith('/') || raw.startsWith('//') || raw.startsWith(prefix)) return raw;
    if (raw.startsWith('/sales-preview/')) return raw;
    return `${prefix}${raw.replace(/^\/+/, '')}`;
  };
  out = out.replace(
    /\b(href|src|action|poster|data-src|data-href|data-background)=(["'])(\/[^"']*)\2/gi,
    (match, attr, quote, url) => `${attr}=${quote}${fix(url)}${quote}`
  );
  out = out.replace(/\b(srcset|data-srcset)=(["'])([^"']*)\2/gi, (match, attr, quote, value) => {
    const rewritten = String(value)
      .split(',')
      .map((part) => {
        const trimmed = part.trim();
        if (!trimmed) return trimmed;
        const [url, ...descriptors] = trimmed.split(/\s+/);
        return [fix(url), ...descriptors].join(' ');
      })
      .join(', ');
    return `${attr}=${quote}${rewritten}${quote}`;
  });
  out = out.replace(
    /url\(\s*(["']?)(\/[^)"']*)\1\s*\)/gi,
    (match, quote, url) => `url(${quote}${fix(url)}${quote})`
  );
  return out;
}

export function isAllowedPreviewBridgeExportUrl(value = '') {
  try {
    const parsed = new URL(sanitizeText(value));
    if (parsed.protocol !== 'http:') return false;
    if (!isLoopbackHostname(parsed.hostname) && !isPrivateLanHostname(parsed.hostname)) return false;
    return /^\/api\/runs\/[^/]+\/export\/?$/.test(parsed.pathname);
  } catch {
    return false;
  }
}

export function isAllowedPreviewBundleUploadUrl(value = '') {
  try {
    const parsed = new URL(sanitizeText(value));
    if (!/^\/api\/admin\/sales\/[^/]+\/receive-preview-bundle\/?$/.test(parsed.pathname)) return false;
    if (parsed.protocol === 'https:' && isPublicInternetHostname(parsed.hostname)) return true;
    if (
      parsed.protocol === 'http:' &&
      (isPrivateLanHostname(parsed.hostname) || isLoopbackHostname(parsed.hostname))
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}
