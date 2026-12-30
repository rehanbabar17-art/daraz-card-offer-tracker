import fs from 'fs';
import path from 'path';

export interface SourceStat {
  name: string;
  url: string;
  status: 'ok' | 'partial' | 'failed';
  via: string;
  offersFound: number;
  note?: string;
}

export interface CardOffer {
  id: string;
  category?: string;
  title?: string;
  bankName: string;
  discountDisplay?: string;
  discountPercent: number;
  flatDiscountPkr?: number;
  minSpendPkr: number;
  maxCapPkr: number;
  validDays: string[];
  validityDates: string;
  eligibleCards?: string[];
  terms?: string[];
  status?: string;
  sourceUrl: string;
  sourceName?: string;
  verifiedSources?: string[];
  scrapedAt: string;
}

export interface StateData {
  lastDigestDatePKT: string;
  source?: string;
  sources?: string[];
  sourceStats?: SourceStat[];
  categories?: string[];
  offers: CardOffer[];
  scrapedAt: string;
}

const DISCO_ORIGIN = 'https://www.disco.pk';
const DISCO_SEARCH_URL = 'https://www.disco.pk/search?q=daraz';
const DISCO_MERCHANT_URL = 'https://www.disco.pk/merchant/daraz';
const DISCO_SUPER_SUNDAY_URL = 'https://www.disco.pk/merchant/daraz-super-sunday';
const DISCO_SITEMAP_URL = 'https://www.disco.pk/sitemap.xml';
const KONSACARD_DARAZ_URL = 'https://konsacard.pk/deals/e-stores/daraz/';

const MAX_TRUSTED_PERCENT = 90;

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const KNOWN_BANK_ALIASES: Array<[string, string[]]> = [
  ['Standard Chartered', ['standard chartered', 'scb']],
  ['Bank AL Habib', ['bank al habib', 'al habib', 'alhabib', 'bahl']],
  ['Bank of Punjab', ['bank of punjab', 'bop']],
  ['Bank Alfalah', ['bank alfalah', 'alfalah', 'bafl']],
  ['Allied Bank', ['allied bank', 'abl']],
  ['Meezan Bank', ['meezan bank', 'meezan']],
  ['Askari Bank', ['askari bank', 'askari']],
  ['HBL Islamic', ['hbl islamic bank', 'hbl islamic']],
  ['HBL', ['habib bank', 'hbl bank', 'hbl']],
  ['MCB Islamic', ['mcb islamic bank', 'mcb islamic']],
  ['MCB', ['mcb bank', 'mcb']],
  ['Faysal Bank', ['faysal bank', 'faysal', 'fbl']],
  ['Habib Metro Bank', ['habib metropolitan', 'habibmetro', 'habib metro']],
  ['Dubai Islamic Bank', ['dubai islamic', 'dib']],
  ['Al Baraka Bank', ['al baraka', 'albaraka']],
  ['BankIslami', ['bankislami', 'bank islami']],
  ['Soneri Bank', ['soneri bank', 'soneri']],
  ['JS Bank', ['js bank']],
  ['UBL', ['united bank', 'ubl']],
  ['Easypaisa', ['easypaisa', 'telenor microfinance']],
  ['JazzCash', ['jazzcash', 'jazz cash', 'mobilink microfinance']],
  ['SadaPay', ['sadapay', 'sada pay']],
  ['NayaPay', ['nayapay', 'naya pay']],
];

function getCurrentPktDate(): { pktDateStr: string; dmyStr: string } {
  const now = new Date();
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Karachi',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);

  const year = parts.find((p) => p.type === 'year')?.value || '2026';
  const month = parts.find((p) => p.type === 'month')?.value || '12';
  const day = parts.find((p) => p.type === 'day')?.value || '20';

  return {
    pktDateStr: `${year}-${month}-${day}`,
    dmyStr: `${day}/${month}/${year}`,
  };
}

function isoToDmy(iso: string): string {
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : iso;
}

function matchBankName(text: string): string | null {
  if (!text) return null;
  const low = text.toLowerCase();
  for (const [canonical, aliases] of KNOWN_BANK_ALIASES) {
    const sorted = [...aliases].sort((a, b) => b.length - a.length);
    for (const alias of sorted) {
      const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, 'i');
      if (regex.test(low)) return canonical;
    }
  }
  return null;
}

function stripHtmlEntities(raw: string): string {
  return raw
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#39;|&apos;|&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&ndash;|&mdash;/g, '–')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseDaysList(raw: string): string[] {
  const low = raw.toLowerCase();
  if (low.includes('all days') || low.includes('everyday') || low.includes('daily')) return ['Everyday'];
  const ordered = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
  const found = ordered.filter((d) => new RegExp(`\\b${d.toLowerCase()}(?:s)?\\b`, 'i').test(low));
  return found.length > 0 ? found : ['Everyday'];
}

function normalizeDaysKey(days: string[]): string {
  const norm = Array.from(
    new Set(
      days
        .map((d) => d.trim().toLowerCase())
        .filter(Boolean)
        .map((d) => (d === 'all days' || d === 'everyday' || d === 'daily' ? 'everyday' : d))
    )
  ).sort();
  return norm.join(',') || 'everyday';
}

function classifyOfferCategory(title: string, detailUrl: string, descText: string): string {
  const combined = `${title} ${detailUrl} ${descText}`.toLowerCase();
  if (/super[-\s]*sunday/.test(combined)) return 'Daraz Super Sunday';
  if (/new\s*user/.test(combined)) return 'Daraz New User Offers';
  if (/12\.12|11\.11|mega\s*campaign|campaign\s*tenure/.test(combined)) return 'Daraz Mega Campaigns';
  return 'Daraz Card Discounts';
}

function deriveScopeKey(title: string, category: string): string {
  const low = `${title} ${category}`.toLowerCase();
  if (low.includes('new user')) return 'newuser';
  if (low.includes('super sunday')) return 'supersunday';
  if (low.includes('12.12')) return '1212';
  if (low.includes('11.11')) return '1111';
  if (low.includes('mega campaign')) return 'mega';
  if (low.includes('collectible')) return 'collectible';
  return 'weekly';
}

function toTranslateRelayUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  const relayHost = parsed.hostname.replace(/\./g, '-') + '.translate.goog';
  const sep = parsed.search ? '&' : '?';
  return `https://${relayHost}${parsed.pathname}${parsed.search}${sep}_x_tr_sl=es&_x_tr_tl=en&_x_tr_hl=en&_x_tr_pto=wapp`;
}

function isValidPayload(html: string, kind: 'disco-search' | 'disco-detail' | 'disco-sitemap' | 'konsacard'): boolean {
  if (!html || html.length < 1000) return false;
  if (/just a moment|cf-browser-verification|attention required! \| cloudflare/i.test(html)) {
    return false;
  }
  switch (kind) {
    case 'disco-search':
      return /\/discount\/[a-zA-Z0-9_-]+/i.test(html);
    case 'disco-detail':
      return html.includes('offer-block-details') || html.includes('application/ld+json');
    case 'disco-sitemap':
      return html.includes('<urlset') || html.includes('<loc>');
    case 'konsacard':
      return html.includes('oc-bank') || (html.includes('<table') && /daraz/i.test(html));
  }
}

async function fetchTextRaw(url: string, referer: string): Promise<{ status: number; body: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 18000);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': BROWSER_UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        Referer: referer,
        'Upgrade-Insecure-Requests': '1',
      },
    });
    const body = await res.text();
    return { status: res.status, body };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchWithRelayFallback(
  url: string,
  kind: 'disco-search' | 'disco-detail' | 'disco-sitemap' | 'konsacard'
): Promise<{ status: number; body: string; via: string }> {
  const parsed = new URL(url);
  const referer = `${parsed.origin}/`;
  let lastStatus = 0;

  try {
    const direct = await fetchTextRaw(url, referer);
    lastStatus = direct.status;
    if (direct.status >= 200 && direct.status < 400 && isValidPayload(direct.body, kind)) {
      return { ...direct, via: 'direct' };
    }
  } catch {
    // fall through to relay
  }

  // Sitemap XML is large and doesn't need translate.goog unless blocked
  try {
    const relayUrl = toTranslateRelayUrl(url);
    const relayed = await fetchTextRaw(relayUrl, referer);
    lastStatus = relayed.status || lastStatus;
    if (relayed.status >= 200 && relayed.status < 400 && isValidPayload(relayed.body, kind)) {
      return { ...relayed, via: 'relay' };
    }
  } catch {
    // fall through
  }

  return { status: lastStatus, body: '', via: 'failed' };
}

export function extractDiscoDetailUrls(htmlOrXml: string): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();

  for (const m of htmlOrXml.matchAll(/(\/discount\/[a-zA-Z0-9_-]+)/gi)) {
    const slug = m[1];
    if (!slug.toLowerCase().includes('daraz')) continue;
    const fullUrl = `${DISCO_ORIGIN}${slug}`;
    if (!seen.has(fullUrl)) {
      seen.add(fullUrl);
      urls.push(fullUrl);
    }
  }
  return urls;
}

export function parseDiscoDetailPage(
  html: string,
  detailUrl: string,
  todayPkt: string,
  scrapedAt: string
): CardOffer[] {
  let sellerBank = '';
  let validThrough = '';

  for (const jm of html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const obj = JSON.parse(jm[1]) as Record<string, unknown>;
      if (obj['@type'] === 'Offer') {
        const seller = obj.seller as Record<string, unknown> | undefined;
        if (seller?.name) sellerBank = String(seller.name).trim();
        if (obj.validThrough) validThrough = String(obj.validThrough).trim();
      }
    } catch {
      // ignore malformed JSON-LD block
    }
  }

  if (validThrough && /^\d{4}-\d{2}-\d{2}/.test(validThrough) && validThrough.slice(0, 10) < todayPkt) {
    return [];
  }

  const canonicalBank =
    matchBankName(sellerBank) || matchBankName(detailUrl.replace(/-/g, ' ')) || sellerBank || 'Bank Partner';

  const offers: CardOffer[] = [];
  const blocks = html.split('class="offer-block-details"').slice(1);

  for (const block of blocks) {
    const titleM = block.match(/class="offer-block-title"[^>]*>([\s\S]*?)<\/div>/i);
    const offerTitle = titleM ? stripHtmlEntities(titleM[1]) : '';
    const pctM = offerTitle.match(/(\d{1,2})\s*%/);
    const discountPercent = pctM ? parseInt(pctM[1], 10) : 0;
    if (discountPercent <= 0 || discountPercent > MAX_TRUSTED_PERCENT) continue;

    const cards = [...block.matchAll(/class="card-pill"[^>]*>([\s\S]*?)<\/div>/gi)]
      .map((c) => stripHtmlEntities(c[1]))
      .filter(Boolean);

    const descLines = [...block.matchAll(/class="desc-line"[^>]*>([\s\S]*?)<\/div>/gi)]
      .map((d) => stripHtmlEntities(d[1]).replace(/^[•\-*]\s*/, '').trim())
      .filter(Boolean);

    const descJoined = `${offerTitle} ${descLines.join(' ')}`;

    const minM =
      descJoined.match(/minimum\s+(?:order\s+value|spend)[^0-9]{0,25}(?:PKR|Rs\.?)\s*([0-9,]+)/i) ||
      descJoined.match(/min(?:imum)?\s*order\s*value\s*[:\-]?\s*\(?MOV\)?\s*(?:PKR|Rs\.?)?\s*([0-9,]+)/i) ||
      descJoined.match(/\(MOV\)\s*(?:PKR|Rs\.?)?\s*([0-9,]+)/i);
    const minSpendPkr = minM ? parseInt(minM[1].replace(/,/g, ''), 10) : 0;

    const capM =
      descJoined.match(/(?:capping|capped\s+(?:to|at)|maximum[^.]{0,35}?(?:discount|cap))[^0-9]{0,25}(?:PKR|Rs\.?)\s*([0-9,]+)/i) ||
      descJoined.match(/maximum\s+(?:PKR|Rs\.?)\s*([0-9,]+)/i);
    const maxCapPkr = capM ? parseInt(capM[1].replace(/,/g, ''), 10) : 0;

    const validDays = parseDaysList(descJoined);
    const category = classifyOfferCategory(offerTitle, detailUrl, descJoined);
    const scopeKey = deriveScopeKey(offerTitle, category);

    const cardSummary =
      cards.length > 3 ? `${cards.slice(0, 3).join(', ')} +${cards.length - 3} more` : cards.join(', ');
    const discountDisplay = `${discountPercent}% OFF${maxCapPkr > 0 ? ` (Cap PKR ${maxCapPkr.toLocaleString()})` : ''}`;
    const validityDates =
      validThrough && validThrough.length >= 10
        ? `Valid until ${isoToDmy(validThrough.slice(0, 10))}`
        : `Active (${isoToDmy(todayPkt)})`;

    offers.push({
      id: `disco-${canonicalBank.toLowerCase().replace(/[^a-z0-9]/g, '')}-${discountPercent}pct-${normalizeDaysKey(validDays)}-${scopeKey}`,
      category,
      title: `${offerTitle}${cardSummary ? ` — ${cardSummary}` : ''}`,
      bankName: canonicalBank,
      discountDisplay,
      discountPercent,
      minSpendPkr,
      maxCapPkr,
      validDays,
      validityDates,
      eligibleCards: cards,
      terms: descLines,
      status: 'Active',
      sourceUrl: detailUrl,
      sourceName: 'Disco.pk',
      verifiedSources: ['Disco.pk'],
      scrapedAt,
    });
  }

  return offers;
}

export function parseKonsaCardDarazPage(
  html: string,
  pageUrl: string,
  todayPkt: string,
  scrapedAt: string
): { offers: CardOffer[]; dateModified: string } {
  let dateModified = '';
  for (const jm of html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)) {
    const dm = jm[1].match(/"dateModified"\s*:\s*"(\d{4}-\d{2}-\d{2})"/);
    if (dm) {
      dateModified = dm[1];
      break;
    }
  }

  const rows = [...html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)].slice(1);
  interface GroupedEntry {
    bankName: string;
    offerTitle: string;
    discountPercent: number;
    maxCapPkr: number;
    validDays: string[];
    cards: string[];
    types: Set<string>;
  }

  const groups = new Map<string, GroupedEntry>();

  for (const r of rows) {
    const cells = [...r[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((c) => stripHtmlEntities(c[1]));
    if (cells.length < 7) continue;
    const [rawBank, rawCard, rawType, rawDetails, rawDiscount, rawCap, rawDays] = cells;

    const bankName = matchBankName(rawBank) || rawBank.replace(/\s+(Limited|Ltd\.?|Bank Limited)$/i, '').trim();
    const pctM = rawDiscount.match(/(\d{1,2})\s*%/) || rawDetails.match(/(\d{1,2})\s*%/);
    const discountPercent = pctM ? parseInt(pctM[1], 10) : 0;
    if (!bankName || discountPercent <= 0 || discountPercent > MAX_TRUSTED_PERCENT) continue;

    const capM = rawCap.match(/(?:PKR|Rs\.?)\s*([0-9,]+)/i);
    const maxCapPkr = capM ? parseInt(capM[1].replace(/,/g, ''), 10) : 0;
    const validDays = parseDaysList(rawDays || rawDetails);

    const key = `${bankName.toLowerCase()}|${discountPercent}|${maxCapPkr}|${normalizeDaysKey(validDays)}|${rawDetails.toLowerCase().trim()}`;
    const existing = groups.get(key);
    if (existing) {
      if (rawCard && !existing.cards.includes(rawCard)) existing.cards.push(rawCard);
      if (rawType) existing.types.add(rawType);
    } else {
      groups.set(key, {
        bankName,
        offerTitle: rawDetails || `${discountPercent}% off`,
        discountPercent,
        maxCapPkr,
        validDays,
        cards: rawCard ? [rawCard] : [],
        types: rawType ? new Set([rawType]) : new Set(),
      });
    }
  }

  const offers: CardOffer[] = [];
  const validityDates = dateModified ? `Updated ${isoToDmy(dateModified)}` : `Active (${isoToDmy(todayPkt)})`;

  for (const entry of groups.values()) {
    const category = classifyOfferCategory(entry.offerTitle, pageUrl, entry.offerTitle);
    const scopeKey = deriveScopeKey(entry.offerTitle, category);
    const cardSummary =
      entry.cards.length > 3
        ? `${entry.cards.slice(0, 3).join(', ')} +${entry.cards.length - 3} more`
        : entry.cards.join(', ');
    const typesText = Array.from(entry.types).join(' & ');
    const discountDisplay = `${entry.discountPercent}% OFF${entry.maxCapPkr > 0 ? ` (Cap PKR ${entry.maxCapPkr.toLocaleString()})` : ''}`;

    const terms: string[] = [];
    if (typesText) terms.push(`Eligible card types: ${typesText}.`);
    if (entry.maxCapPkr > 0) terms.push(`Maximum discount cap: PKR ${entry.maxCapPkr.toLocaleString()}.`);
    terms.push(`Active on: ${entry.validDays.join(', ')}.`);
    terms.push('Collect the eligible bank voucher inside the Daraz app Voucher Center before checkout.');

    offers.push({
      id: `kc-${entry.bankName.toLowerCase().replace(/[^a-z0-9]/g, '')}-${entry.discountPercent}pct-${normalizeDaysKey(entry.validDays)}-${scopeKey}`,
      category,
      title: `${entry.offerTitle}${cardSummary ? ` — ${cardSummary}` : ''}`,
      bankName: entry.bankName,
      discountDisplay,
      discountPercent: entry.discountPercent,
      minSpendPkr: 0,
      maxCapPkr: entry.maxCapPkr,
      validDays: entry.validDays,
      validityDates,
      eligibleCards: entry.cards,
      terms,
      status: 'Active',
      sourceUrl: pageUrl,
      sourceName: 'KonsaCard',
      verifiedSources: ['KonsaCard'],
      scrapedAt,
    });
  }

  return { offers, dateModified };
}

function mergeAndDeduplicateOffers(offers: CardOffer[]): CardOffer[] {
  // Collapse exact duplicate offers across pages (e.g., 7 identical MCB slugs on Disco.pk)
  // AND merge matching deals discovered on both Disco.pk and KonsaCard.
  const merged = new Map<string, CardOffer>();

  for (const offer of offers) {
    const scopeKey = deriveScopeKey(offer.title || '', offer.category || '');
    const mergeKey = `${offer.bankName.toLowerCase()}|${offer.discountPercent}|${normalizeDaysKey(offer.validDays)}|${scopeKey}`;
    const existing = merged.get(mergeKey);

    if (!existing) {
      merged.set(mergeKey, {
        ...offer,
        eligibleCards: Array.from(new Set(offer.eligibleCards || [])),
        terms: Array.from(new Set(offer.terms || [])),
        verifiedSources: Array.from(new Set(offer.verifiedSources || (offer.sourceName ? [offer.sourceName] : []))),
      });
      continue;
    }

    const existingSources = new Set(existing.verifiedSources || []);
    for (const s of offer.verifiedSources || (offer.sourceName ? [offer.sourceName] : [])) {
      existingSources.add(s);
    }
    const mergedCards = Array.from(new Set([...(existing.eligibleCards || []), ...(offer.eligibleCards || [])]));
    const minSpendPkr = Math.max(existing.minSpendPkr || 0, offer.minSpendPkr || 0);
    const maxCapPkr = Math.max(existing.maxCapPkr || 0, offer.maxCapPkr || 0);

    // Prefer Disco.pk's richer T&Cs and explicit valid-until date when available
    const incomingIsDisco = offer.sourceName === 'Disco.pk';
    const existingIsDisco = existing.sourceName === 'Disco.pk';
    const baseTitle = incomingIsDisco && !existingIsDisco ? offer.title : existing.title;
    const rawOfferPart = (baseTitle || '').split(' — ')[0].trim();
    const cardSummary =
      mergedCards.length > 3 ? `${mergedCards.slice(0, 3).join(', ')} +${mergedCards.length - 3} more` : mergedCards.join(', ');

    const validityDates =
      existing.validityDates.startsWith('Valid until')
        ? existing.validityDates
        : offer.validityDates.startsWith('Valid until')
        ? offer.validityDates
        : existing.validityDates;

    const terms =
      (incomingIsDisco && !existingIsDisco) || (offer.terms?.length || 0) > (existing.terms?.length || 0)
        ? offer.terms || existing.terms
        : existing.terms || offer.terms;

    const discountDisplay = `${existing.discountPercent}% OFF${maxCapPkr > 0 ? ` (Cap PKR ${maxCapPkr.toLocaleString()})` : ''}`;

    merged.set(mergeKey, {
      ...existing,
      id: existing.id.startsWith('disco-') ? existing.id : incomingIsDisco ? offer.id : existing.id,
      title: `${rawOfferPart}${cardSummary ? ` — ${cardSummary}` : ''}`,
      discountDisplay,
      minSpendPkr,
      maxCapPkr,
      validityDates,
      eligibleCards: mergedCards,
      terms,
      sourceUrl: existingIsDisco ? existing.sourceUrl : incomingIsDisco ? offer.sourceUrl : existing.sourceUrl,
      sourceName: Array.from(existingSources).join(' + '),
      verifiedSources: Array.from(existingSources).sort(),
    });
  }

  return Array.from(merged.values()).sort((a, b) => {
    const pctDiff = b.discountPercent - a.discountPercent;
    if (pctDiff !== 0) return pctDiff;
    const capDiff = (b.maxCapPkr || 0) - (a.maxCapPkr || 0);
    if (capDiff !== 0) return capDiff;
    return a.bankName.localeCompare(b.bankName);
  });
}

async function scrapeDiscoSources(todayPkt: string, scrapedAt: string): Promise<{ offers: CardOffer[]; stat: SourceStat }> {
  const discoveredUrls = new Set<string>();
  const discoveryVias = new Set<string>();

  const hubUrls: Array<{ url: string; kind: 'disco-search' | 'disco-sitemap' }> = [
    { url: DISCO_SEARCH_URL, kind: 'disco-search' },
    { url: DISCO_MERCHANT_URL, kind: 'disco-search' },
    { url: DISCO_SUPER_SUNDAY_URL, kind: 'disco-search' },
    { url: DISCO_SITEMAP_URL, kind: 'disco-sitemap' },
  ];

  for (const hub of hubUrls) {
    const { status, body, via } = await fetchWithRelayFallback(hub.url, hub.kind);
    if (body) {
      discoveryVias.add(via);
      const found = extractDiscoDetailUrls(body);
      for (const u of found) discoveredUrls.add(u);
      console.log(`[DISCO HUB] ${found.length} link(s) via ${via} | ${hub.url}`);
    } else {
      console.warn(`[DISCO HUB] Failed (HTTP ${status}) | ${hub.url}`);
    }
  }

  if (discoveredUrls.size === 0) {
    return {
      offers: [],
      stat: {
        name: 'Disco.pk',
        url: DISCO_MERCHANT_URL,
        status: 'failed',
        via: 'failed',
        offersFound: 0,
        note: 'No Daraz discount URLs discovered',
      },
    };
  }

  const allOffers: CardOffer[] = [];
  const seenContentHashes = new Set<string>();
  let okPages = 0;

  for (const detailUrl of discoveredUrls) {
    const { status, body, via } = await fetchWithRelayFallback(detailUrl, 'disco-detail');
    if (!body) {
      console.warn(`  [DISCO ${status}] Failed detail page | ${detailUrl}`);
      continue;
    }
    okPages++;
    discoveryVias.add(via);
    const parsed = parseDiscoDetailPage(body, detailUrl, todayPkt, scrapedAt);
    const signature = parsed.map((p) => `${p.bankName}|${p.discountPercent}|${p.maxCapPkr}|${p.validDays.join(',')}|${p.category}`).join(';');
    if (signature && seenContentHashes.has(signature)) {
      console.log(`  [DISCO ${status}] duplicate campaign skipped (${via}) | ${detailUrl}`);
      continue;
    }
    if (signature) seenContentHashes.add(signature);
    allOffers.push(...parsed);
    console.log(`  [DISCO ${status}] ${parsed.length} offer tier(s) (${via}) | ${detailUrl}`);
  }

  const deduped = mergeAndDeduplicateOffers(allOffers);
  return {
    offers: allOffers,
    stat: {
      name: 'Disco.pk',
      url: DISCO_MERCHANT_URL,
      status: okPages === discoveredUrls.size ? 'ok' : okPages > 0 ? 'partial' : 'failed',
      via: Array.from(discoveryVias).join('/') || 'failed',
      offersFound: deduped.length,
      note: `${okPages}/${discoveredUrls.size} pages scanned`,
    },
  };
}

async function scrapeKonsaCardSource(todayPkt: string, scrapedAt: string): Promise<{ offers: CardOffer[]; stat: SourceStat }> {
  const { status, body, via } = await fetchWithRelayFallback(KONSACARD_DARAZ_URL, 'konsacard');
  if (!body) {
    console.warn(`[KONSACARD] Failed (HTTP ${status}) | ${KONSACARD_DARAZ_URL}`);
    return {
      offers: [],
      stat: {
        name: 'KonsaCard',
        url: KONSACARD_DARAZ_URL,
        status: 'failed',
        via: 'failed',
        offersFound: 0,
        note: `HTTP ${status}`,
      },
    };
  }

  const { offers, dateModified } = parseKonsaCardDarazPage(body, KONSACARD_DARAZ_URL, todayPkt, scrapedAt);
  console.log(`[KONSACARD ${status}] ${offers.length} grouped offer tier(s) via ${via} (updated ${dateModified || 'today'})`);

  return {
    offers,
    stat: {
      name: 'KonsaCard',
      url: KONSACARD_DARAZ_URL,
      status: offers.length > 0 ? 'ok' : 'failed',
      via,
      offersFound: offers.length,
      note: dateModified ? `Updated ${isoToDmy(dateModified)}` : undefined,
    },
  };
}

export async function runTracker(): Promise<void> {
  console.log('=== MULTI-SOURCE DARAZ BANK & CARD DISCOUNT TRACKER STARTED ===');

  const { pktDateStr } = getCurrentPktDate();
  const scrapedAt = new Date().toISOString();

  const stateDir = path.join(process.cwd(), 'data');
  fs.mkdirSync(stateDir, { recursive: true });
  const stateFilePath = path.join(stateDir, 'state.json');

  const [discoResult, konsaResult] = await Promise.all([
    scrapeDiscoSources(pktDateStr, scrapedAt),
    scrapeKonsaCardSource(pktDateStr, scrapedAt),
  ]);

  const rawCombined = [...discoResult.offers, ...konsaResult.offers];
  const finalOffers = mergeAndDeduplicateOffers(rawCombined);

  if (finalOffers.length === 0) {
    console.error('CRITICAL: All sources failed to return valid Daraz offers. Preserving prior state.');
    process.exitCode = 1;
    return;
  }

  const uniqueBanks = Array.from(new Set(finalOffers.map((o) => o.bankName))).sort();
  const categories = Array.from(new Set(finalOffers.map((o) => o.category || 'Daraz Card Discounts')));
  const sources = [
    DISCO_SEARCH_URL,
    DISCO_MERCHANT_URL,
    DISCO_SUPER_SUNDAY_URL,
    DISCO_SITEMAP_URL,
    KONSACARD_DARAZ_URL,
  ];

  const newState: StateData = {
    lastDigestDatePKT: pktDateStr,
    source: 'Multi-Source (Disco.pk + KonsaCard)',
    sources,
    sourceStats: [discoResult.stat, konsaResult.stat],
    categories,
    offers: finalOffers,
    scrapedAt,
  };

  fs.writeFileSync(stateFilePath, JSON.stringify(newState, null, 2) + '\n');
  console.log(
    `\n=== COMPLETE: ${finalOffers.length} UNIQUE OFFER TIER(S) ACROSS ${uniqueBanks.length} BANK(S): ${uniqueBanks.join(', ')} ===`
  );
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('tracker.ts')) {
  runTracker().catch((err) => {
    console.error('Fatal error in tracker execution:', err);
    process.exit(1);
  });
}
