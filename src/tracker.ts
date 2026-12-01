import fs from 'fs';
import path from 'path';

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
  scrapedAt: string;
}

export interface StateData {
  lastDigestDatePKT: string;
  source?: string;
  categories?: string[];
  offers: CardOffer[];
  scrapedAt: string;
}

const DISCO_SEARCH_URL = 'https://www.disco.pk/search?q=daraz';
const DISCO_ORIGIN = 'https://www.disco.pk';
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
  const month = parts.find((p) => p.type === 'month')?.value || '11';
  const day = parts.find((p) => p.type === 'day')?.value || '01';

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
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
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

function toDiscoRelayUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  const sep = parsed.search ? '&' : '?';
  return `https://www-disco-pk.translate.goog${parsed.pathname}${parsed.search}${sep}_x_tr_sl=es&_x_tr_tl=en&_x_tr_hl=en&_x_tr_pto=wapp`;
}

function isValidDiscoPayload(html: string, kind: 'search' | 'detail'): boolean {
  if (!html || html.length < 1500) return false;
  if (/just a moment|cf-browser-verification|attention required! \| cloudflare/i.test(html)) {
    return false;
  }
  return kind === 'search'
    ? /\/discount\/[a-zA-Z0-9_-]+/i.test(html)
    : html.includes('offer-block-details') || html.includes('application/ld+json');
}

async function fetchHtmlRaw(url: string): Promise<{ status: number; html: string }> {
  const res = await fetch(url, {
    headers: {
      'User-Agent': BROWSER_UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
      Referer: 'https://www.disco.pk/',
      'Upgrade-Insecure-Requests': '1',
    },
  });
  const html = await res.text();
  return { status: res.status, html };
}

async function fetchDiscoHtml(
  url: string,
  kind: 'search' | 'detail'
): Promise<{ status: number; html: string; via: string }> {
  let lastStatus = 0;
  try {
    const direct = await fetchHtmlRaw(url);
    lastStatus = direct.status;
    if (direct.status >= 200 && direct.status < 400 && isValidDiscoPayload(direct.html, kind)) {
      return { ...direct, via: 'direct' };
    }
  } catch {
    // fall through to relay
  }

  try {
    const relayUrl = toDiscoRelayUrl(url);
    const relayed = await fetchHtmlRaw(relayUrl);
    lastStatus = relayed.status || lastStatus;
    if (relayed.status >= 200 && relayed.status < 400 && isValidDiscoPayload(relayed.html, kind)) {
      return { ...relayed, via: 'relay' };
    }
  } catch {
    // fall through
  }

  return { status: lastStatus, html: '', via: 'failed' };
}

export function extractDiscoDetailUrlsFromSearch(searchHtml: string): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();
  for (const m of searchHtml.matchAll(/(\/discount\/[a-zA-Z0-9_-]+)/gi)) {
    const fullUrl = `${DISCO_ORIGIN}${m[1]}`;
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
      // ignore invalid JSON-LD block
    }
  }

  if (validThrough && /^\d{4}-\d{2}-\d{2}/.test(validThrough) && validThrough.slice(0, 10) < todayPkt) {
    return [];
  }

  const canonicalBank =
    matchBankName(sellerBank) || matchBankName(detailUrl.replace(/-/g, ' ')) || sellerBank || 'Bank Partner';
  const isSuperSunday = /super[-\s]*sunday/i.test(detailUrl) || /super[-\s]*sunday/i.test(html);
  const category = isSuperSunday ? 'Daraz Super Sunday' : 'Daraz Card Discounts';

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

    const minM = descJoined.match(/minimum\s+(?:order\s+value|spend)[^0-9]{0,25}(?:PKR|Rs\.?)\s*([0-9,]+)/i);
    const minSpendPkr = minM ? parseInt(minM[1].replace(/,/g, ''), 10) : 0;

    const capM =
      descJoined.match(/(?:capping|maximum[^.]{0,35}?(?:discount|cap))[^0-9]{0,25}(?:PKR|Rs\.?)\s*([0-9,]+)/i) ||
      descJoined.match(/maximum\s+(?:PKR|Rs\.?)\s*([0-9,]+)/i);
    const maxCapPkr = capM ? parseInt(capM[1].replace(/,/g, ''), 10) : 0;

    const validDays = parseDaysList(descJoined);
    const cardSummary =
      cards.length > 3 ? `${cards.slice(0, 3).join(', ')} +${cards.length - 3} more` : cards.join(', ');
    const discountDisplay = `${discountPercent}% OFF${maxCapPkr > 0 ? ` (Cap PKR ${maxCapPkr.toLocaleString()})` : ''}`;
    const validityDates =
      validThrough && validThrough.length >= 10
        ? `Valid until ${isoToDmy(validThrough.slice(0, 10))}`
        : `Active (${isoToDmy(todayPkt)})`;

    offers.push({
      id: `disco-${canonicalBank.toLowerCase().replace(/[^a-z0-9]/g, '')}-${discountPercent}pct-${normalizeDaysKey(validDays)}`,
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
      status: 'Active on Disco.pk',
      sourceUrl: detailUrl,
      scrapedAt,
    });
  }

  return offers;
}

function deduplicateOffers(offers: CardOffer[]): CardOffer[] {
  const map = new Map<string, CardOffer>();
  for (const offer of offers) {
    if (!map.has(offer.id)) {
      map.set(offer.id, offer);
    }
  }
  return Array.from(map.values()).sort((a, b) => {
    const diff = b.discountPercent - a.discountPercent;
    return diff !== 0 ? diff : a.bankName.localeCompare(b.bankName);
  });
}

export async function runTracker(): Promise<void> {
  console.log(`=== DISCO.PK DARAZ DISCOUNT TRACKER STARTED (${DISCO_SEARCH_URL}) ===`);

  const { pktDateStr } = getCurrentPktDate();
  const scrapedAt = new Date().toISOString();

  const stateDir = path.join(process.cwd(), 'data');
  fs.mkdirSync(stateDir, { recursive: true });
  const stateFilePath = path.join(stateDir, 'state.json');

  const { status: searchStatus, html: searchHtml, via: searchVia } = await fetchDiscoHtml(DISCO_SEARCH_URL, 'search');
  if (!searchHtml) {
    console.error(`CRITICAL: Failed to fetch ${DISCO_SEARCH_URL} (HTTP ${searchStatus}). Preserving prior state.`);
    process.exitCode = 1;
    return;
  }

  const detailUrls = extractDiscoDetailUrlsFromSearch(searchHtml);
  console.log(`[DISCO SEARCH] Found ${detailUrls.length} Daraz discount page(s) via ${searchVia} on ${DISCO_SEARCH_URL}`);

  const allExtractedOffers: CardOffer[] = [];
  for (const detailUrl of detailUrls) {
    try {
      const { status, html, via } = await fetchDiscoHtml(detailUrl, 'detail');
      if (html) {
        const pageOffers = parseDiscoDetailPage(html, detailUrl, pktDateStr, scrapedAt);
        allExtractedOffers.push(...pageOffers);
        console.log(`  [${status}] ${pageOffers.length} offer tier(s) (${via}) | ${detailUrl}`);
      } else {
        console.warn(`  [${status}] Failed detail page | ${detailUrl}`);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`  [ERR] ${detailUrl}: ${msg}`);
    }
  }

  const finalOffers = deduplicateOffers(allExtractedOffers);
  if (detailUrls.length > 0 && finalOffers.length === 0) {
    console.error('CRITICAL: Found Disco.pk links but extracted 0 valid offers (possible block). Preserving prior state.');
    process.exitCode = 1;
    return;
  }
  console.log(`\n=== SCRAPE COMPLETE: ${finalOffers.length} OFFER TIER(S) FROM DISCO.PK ===`);

  const categories = Array.from(new Set(finalOffers.map((o) => o.category || 'Daraz Card Discounts')));
  const newState: StateData = {
    lastDigestDatePKT: pktDateStr,
    source: DISCO_SEARCH_URL,
    categories: categories.length > 0 ? categories : ['Daraz Card Discounts', 'Daraz Super Sunday'],
    offers: finalOffers,
    scrapedAt,
  };

  fs.writeFileSync(stateFilePath, JSON.stringify(newState, null, 2) + '\n');
  console.log(`Saved fresh Disco.pk state to data/state.json (${finalOffers.length} offer(s))`);
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('tracker.ts')) {
  runTracker().catch((err) => {
    console.error('Fatal error in tracker execution:', err);
    process.exit(1);
  });
}
