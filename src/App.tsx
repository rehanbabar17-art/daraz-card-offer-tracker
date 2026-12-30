import React, { useState, useEffect, useMemo } from 'react';
import {
  CreditCard,
  Tag,
  ExternalLink,
  Check,
  RefreshCw,
  Calendar,
  Clock,
  ShieldCheck,
  Globe,
  ChevronDown,
  ChevronUp,
  BadgeCheck,
} from 'lucide-react';
import bundledStateRaw from '../data/state.json';
import bundledSourcesRaw from '../sources.json';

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

const parsedBundledState = bundledStateRaw as Partial<StateData>;
const INITIAL_SOURCES: string[] = Array.isArray(bundledSourcesRaw) ? bundledSourcesRaw : [];

const INITIAL_STATE_DATA: StateData = {
  lastDigestDatePKT: parsedBundledState.lastDigestDatePKT || '',
  source: parsedBundledState.source || 'Multi-Source (Disco.pk + KonsaCard)',
  sources: Array.isArray(parsedBundledState.sources) ? parsedBundledState.sources : INITIAL_SOURCES,
  sourceStats: Array.isArray(parsedBundledState.sourceStats)
    ? (parsedBundledState.sourceStats as SourceStat[])
    : [],
  categories: Array.isArray(parsedBundledState.categories)
    ? parsedBundledState.categories
    : ['Daraz Card Discounts', 'Daraz Mega Campaigns', 'Daraz Super Sunday', 'Daraz New User Offers'],
  offers: Array.isArray(parsedBundledState.offers) ? (parsedBundledState.offers as CardOffer[]) : [],
  scrapedAt: parsedBundledState.scrapedAt || new Date().toISOString(),
};

const GITHUB_RAW_STATE_URL =
  'https://raw.githubusercontent.com/rehanbabar17-art/daraz-card-offer-tracker/main/data/state.json';

const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function getCurrentPktInfo() {
  const now = new Date();
  const pktDateStr = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Karachi',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);

  const pktWeekday = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Karachi',
    weekday: 'long',
  }).format(now);

  const dayMap: Record<string, number> = {
    Sunday: 0,
    Monday: 1,
    Tuesday: 2,
    Wednesday: 3,
    Thursday: 4,
    Friday: 5,
    Saturday: 6,
  };

  return { pktDateStr, pktWeekday, dayIndex: dayMap[pktWeekday] ?? 0 };
}

function getNextOccurrenceInfo(validDays: string[], pktDateStr: string, todayIndex: number) {
  if (!Array.isArray(validDays) || validDays.length === 0 || validDays.some((d) => d.toLowerCase() === 'everyday')) {
    return { isToday: true, daysUntil: 0, label: `Active Daily (${pktDateStr.split('-').reverse().join('/')})` };
  }
  const dayIndices = validDays
    .map((d) => WEEKDAY_NAMES.findIndex((w) => w.toLowerCase() === d.toLowerCase()))
    .filter((i) => i !== -1);
  if (dayIndices.length === 0) {
    return { isToday: true, daysUntil: 0, label: 'Active Campaign' };
  }
  if (dayIndices.includes(todayIndex)) {
    const [y, m, d] = pktDateStr.split('-');
    return { isToday: true, daysUntil: 0, label: `Active Today · ${WEEKDAY_NAMES[todayIndex].slice(0, 3)} ${d}/${m}/${y}` };
  }
  let bestDelta = 8;
  let bestIdx = dayIndices[0];
  for (const idx of dayIndices) {
    const delta = (idx - todayIndex + 7) % 7 || 7;
    if (delta < bestDelta) {
      bestDelta = delta;
      bestIdx = idx;
    }
  }
  const [y, m, d] = pktDateStr.split('-').map((n) => parseInt(n, 10));
  const baseUtc = new Date(Date.UTC(y, m - 1, d + bestDelta));
  const dd = String(baseUtc.getUTCDate()).padStart(2, '0');
  const mm = String(baseUtc.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = baseUtc.getUTCFullYear();
  return {
    isToday: false,
    daysUntil: bestDelta,
    label: `Next: ${WEEKDAY_NAMES[bestIdx]} (${dd}/${mm}/${yyyy})`,
  };
}

function getOfferSources(offer: CardOffer): string[] {
  if (Array.isArray(offer.verifiedSources) && offer.verifiedSources.length > 0) {
    return offer.verifiedSources;
  }
  if (offer.sourceUrl.includes('konsacard.pk')) return ['KonsaCard'];
  return ['Disco.pk'];
}

function getPrimarySourceLabel(offer: CardOffer): string {
  if (offer.sourceUrl.includes('konsacard.pk')) return 'KonsaCard';
  if (offer.sourceUrl.includes('disco.pk')) return 'Disco.pk';
  return 'Source';
}

export function App() {
  const pktInfo = getCurrentPktInfo();
  const [stateData, setStateData] = useState<StateData>(INITIAL_STATE_DATA);
  const [runningSync, setRunningSync] = useState<boolean>(false);
  const [selectedCategory, setSelectedCategory] = useState<string>('ALL');
  const [filterBank, setFilterBank] = useState<string>('ALL');
  const [filterSource, setFilterSource] = useState<string>('ALL');
  const [selectedDayFilter, setSelectedDayFilter] = useState<number>(-1);
  const [expandedTerms, setExpandedTerms] = useState<Record<string, boolean>>({});
  const [expandedCards, setExpandedCards] = useState<Record<string, boolean>>({});
  const [feedback, setFeedback] = useState<string | null>(null);

  useEffect(() => {
    void syncRemoteIfNewer(false);
  }, []);

  const syncRemoteIfNewer = async (manual: boolean) => {
    if (manual) {
      setRunningSync(true);
      setFeedback(null);
    }
    try {
      const res = await fetch(`${GITHUB_RAW_STATE_URL}?t=${Date.now()}`);
      if (res.ok) {
        const remote = (await res.json()) as Partial<StateData>;
        const remoteTs = remote.scrapedAt ? Date.parse(remote.scrapedAt) : 0;
        const localTs = stateData.scrapedAt ? Date.parse(stateData.scrapedAt) : 0;
        const remoteHasOffers = Array.isArray(remote.offers) && remote.offers.length > 0;
        const remoteIsNewer = remoteTs > localTs && (remote.offers?.length || 0) > 0;

        if (remoteHasOffers && remoteIsNewer) {
          setStateData({
            lastDigestDatePKT: remote.lastDigestDatePKT || INITIAL_STATE_DATA.lastDigestDatePKT,
            source: remote.source || INITIAL_STATE_DATA.source,
            sources: Array.isArray(remote.sources) && remote.sources.length > 0 ? remote.sources : INITIAL_SOURCES,
            sourceStats: Array.isArray(remote.sourceStats) ? remote.sourceStats : INITIAL_STATE_DATA.sourceStats,
            categories: Array.isArray(remote.categories) ? remote.categories : INITIAL_STATE_DATA.categories,
            offers: remote.offers as CardOffer[],
            scrapedAt: remote.scrapedAt || new Date().toISOString(),
          });
          if (manual) {
            setFeedback(`Synced ${remote.offers!.length} live offer tier(s) from GitHub multi-source feed.`);
          }
          return;
        }
      }
      if (manual) {
        setFeedback(`Showing latest verified multi-source snapshot (${stateData.offers.length} offer tiers).`);
      }
    } catch {
      if (manual) {
        setFeedback(`Using verified local snapshot (${stateData.offers.length} offer tiers).`);
      }
    } finally {
      if (manual) {
        setRunningSync(false);
        setTimeout(() => setFeedback(null), 6000);
      }
    }
  };

  const offersList = useMemo(() => {
    return Array.isArray(stateData?.offers) ? stateData.offers : [];
  }, [stateData?.offers]);

  const uniqueBanks = useMemo(() => {
    const banks = new Set<string>();
    offersList.forEach((o) => {
      if (o.bankName) banks.add(o.bankName);
    });
    return Array.from(banks).sort();
  }, [offersList]);

  const bestDiscount = useMemo(() => {
    return offersList.reduce((max, o) => Math.max(max, o.discountPercent || 0), 0);
  }, [offersList]);

  const crossVerifiedCount = useMemo(() => {
    return offersList.filter((o) => getOfferSources(o).length > 1).length;
  }, [offersList]);

  const sourceNames = useMemo(() => {
    const names = new Set<string>();
    offersList.forEach((o) => getOfferSources(o).forEach((s) => names.add(s)));
    return Array.from(names).sort();
  }, [offersList]);

  const categoriesList = useMemo(() => {
    const set = new Set<string>();
    offersList.forEach((o) => {
      if (o.category) set.add(o.category);
    });
    return Array.from(set);
  }, [offersList]);

  const filteredOffers = useMemo(() => {
    return offersList.filter((offer) => {
      if (selectedCategory !== 'ALL' && offer.category !== selectedCategory) return false;
      if (filterBank !== 'ALL' && offer.bankName !== filterBank) return false;
      if (filterSource !== 'ALL') {
        const srcs = getOfferSources(offer);
        if (filterSource === 'CROSS' && srcs.length < 2) return false;
        if (filterSource !== 'CROSS' && !srcs.includes(filterSource)) return false;
      }
      if (selectedDayFilter !== -1) {
        const targetDayName = WEEKDAY_NAMES[selectedDayFilter];
        const validDays = Array.isArray(offer.validDays) ? offer.validDays : [];
        const isMatch = validDays.some(
          (d) => d.toLowerCase() === targetDayName.toLowerCase() || d.toLowerCase() === 'everyday'
        );
        if (!isMatch) return false;
      }
      return true;
    });
  }, [offersList, selectedCategory, filterBank, filterSource, selectedDayFilter]);

  const activeTodayOffers = useMemo(() => {
    const todayName = pktInfo.pktWeekday;
    return offersList.filter((o) => {
      const validDays = Array.isArray(o.validDays) ? o.validDays : [];
      return validDays.some((d) => d.toLowerCase() === todayName.toLowerCase() || d.toLowerCase() === 'everyday');
    });
  }, [offersList, pktInfo.pktWeekday]);

  const upcomingWeeklySchedule = useMemo(() => {
    return offersList
      .map((o) => ({
        offer: o,
        next: getNextOccurrenceInfo(o.validDays, pktInfo.pktDateStr, pktInfo.dayIndex),
      }))
      .filter((item) => !item.next.isToday)
      .sort((a, b) => a.next.daysUntil - b.next.daysUntil);
  }, [offersList, pktInfo.pktDateStr, pktInfo.dayIndex]);

  const sourcesToList = stateData.sources && stateData.sources.length > 0 ? stateData.sources : INITIAL_SOURCES;

  return (
    <div className="min-h-screen bg-[#F6F6F6] text-slate-800 pb-16 font-sans antialiased">
      {/* App Header */}
      <header className="bg-[#FF6000] text-white shadow-sm sticky top-0 z-30">
        <div className="mx-auto max-w-xl px-4 py-3 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <CreditCard className="h-5 w-5 text-orange-200 shrink-0" />
            <div className="min-w-0">
              <h1 className="text-base font-bold tracking-tight truncate">DarazCardPulse</h1>
              <p className="text-[10px] text-orange-100 font-medium truncate">
                Multi-Source ({sourceNames.join(' + ') || 'Disco.pk + KonsaCard'}) · {pktInfo.pktWeekday} ({pktInfo.pktDateStr} PKT)
              </p>
            </div>
          </div>

          <button
            onClick={() => void syncRemoteIfNewer(true)}
            disabled={runningSync}
            className="flex items-center gap-1.5 text-xs bg-black/20 hover:bg-black/30 text-white px-3 py-1.5 rounded-full font-semibold transition-colors disabled:opacity-50 shrink-0"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${runningSync ? 'animate-spin' : ''}`} />
            <span>{runningSync ? 'Syncing...' : 'Sync Feed'}</span>
          </button>
        </div>
      </header>

      {/* Info Status Banner */}
      <div className="bg-slate-900 text-slate-200 text-xs py-2 px-4 shadow-inner border-b border-slate-800">
        <div className="mx-auto max-w-xl flex items-center justify-between flex-wrap gap-2">
          <div className="flex items-center gap-2">
            <span className="relative flex h-2 w-2">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
              <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500"></span>
            </span>
            <span className="text-emerald-400 font-semibold">
              {sourceNames.length} Live Sources · {uniqueBanks.length} Banks
            </span>
          </div>
          <div className="text-[11px] text-slate-400">
            Updated: {stateData.scrapedAt ? new Date(stateData.scrapedAt).toLocaleDateString() : '—'}
          </div>
        </div>
      </div>

      {feedback && (
        <div className="mx-auto max-w-xl px-4 pt-3">
          <div className="bg-emerald-50 border border-emerald-300 text-emerald-900 rounded-xl p-3 text-xs font-medium flex items-center justify-between shadow-2xs">
            <span>{feedback}</span>
            <Check className="h-4 w-4 text-emerald-600 shrink-0 ml-2" />
          </div>
        </div>
      )}

      {/* Main Container */}
      <main className="mx-auto max-w-xl px-4 pt-4 space-y-4">
        {/* KPI Stats Grid */}
        <div className="grid grid-cols-4 gap-2 text-center">
          <div className="bg-white rounded-xl p-2.5 border border-slate-200 shadow-2xs">
            <span className="text-[10px] uppercase font-bold text-slate-400 block">Deals</span>
            <span className="text-lg font-extrabold text-slate-900">{offersList.length}</span>
          </div>
          <div className="bg-emerald-50/80 rounded-xl p-2.5 border border-emerald-200 shadow-2xs">
            <span className="text-[10px] uppercase font-bold text-emerald-700 block">Today</span>
            <span className="text-lg font-extrabold text-emerald-700">{activeTodayOffers.length}</span>
          </div>
          <div className="bg-blue-50/80 rounded-xl p-2.5 border border-blue-200 shadow-2xs">
            <span className="text-[10px] uppercase font-bold text-blue-700 block">Banks</span>
            <span className="text-lg font-extrabold text-blue-700">{uniqueBanks.length}</span>
          </div>
          <div className="bg-orange-50/90 rounded-xl p-2.5 border border-orange-200 shadow-2xs">
            <span className="text-[10px] uppercase font-bold text-orange-700 block">Top Off</span>
            <span className="text-lg font-extrabold text-[#FF6000]">{bestDiscount}%</span>
          </div>
        </div>

        {/* Live Source Breakdown */}
        {Array.isArray(stateData.sourceStats) && stateData.sourceStats.length > 0 && (
          <div className="grid grid-cols-2 gap-2">
            {stateData.sourceStats.map((stat) => (
              <a
                key={stat.name}
                href={stat.url}
                target="_blank"
                rel="noreferrer"
                className="bg-white rounded-xl px-3 py-2.5 border border-slate-200 hover:border-[#FF6000]/50 transition-colors flex items-center justify-between gap-2 shadow-2xs"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span
                      className={`h-2 w-2 rounded-full shrink-0 ${
                        stat.status === 'ok'
                          ? 'bg-emerald-500'
                          : stat.status === 'partial'
                          ? 'bg-amber-500'
                          : 'bg-rose-500'
                      }`}
                    />
                    <span className="text-xs font-extrabold text-slate-900 truncate">{stat.name}</span>
                  </div>
                  <p className="text-[10px] text-slate-500 truncate mt-0.5">
                    {stat.offersFound} tier(s){stat.note ? ` · ${stat.note}` : ''}
                  </p>
                </div>
                <ExternalLink className="h-3.5 w-3.5 text-slate-400 shrink-0" />
              </a>
            ))}
          </div>
        )}

        {/* Filters */}
        <div className="space-y-2">
          {/* Category Row */}
          <div className="flex items-center gap-1.5 overflow-x-auto pb-1 no-scrollbar text-xs">
            <button
              onClick={() => setSelectedCategory('ALL')}
              className={`shrink-0 rounded-xl px-3 py-1.5 font-bold transition-all ${
                selectedCategory === 'ALL'
                  ? 'bg-slate-900 text-white shadow-2xs'
                  : 'bg-white text-slate-600 border border-slate-200 hover:border-slate-300'
              }`}
            >
              All ({offersList.length})
            </button>
            {categoriesList.map((cat) => (
              <button
                key={cat}
                onClick={() => setSelectedCategory(cat)}
                className={`shrink-0 rounded-xl px-3 py-1.5 font-bold transition-all ${
                  selectedCategory === cat
                    ? 'bg-[#FF6000] text-white shadow-2xs'
                    : 'bg-white text-slate-600 border border-slate-200 hover:border-slate-300'
                }`}
              >
                {cat.replace('Daraz ', '')}
              </button>
            ))}
          </div>

          {/* Source Filter Row */}
          <div className="flex items-center gap-1.5 overflow-x-auto pb-1 no-scrollbar text-xs">
            <button
              onClick={() => setFilterSource('ALL')}
              className={`shrink-0 rounded-lg px-2.5 py-1 font-semibold text-[11px] transition-all ${
                filterSource === 'ALL'
                  ? 'bg-indigo-600 text-white'
                  : 'bg-white text-slate-600 border border-slate-200'
              }`}
            >
              All Sources
            </button>
            {crossVerifiedCount > 0 && (
              <button
                onClick={() => setFilterSource('CROSS')}
                className={`shrink-0 rounded-lg px-2.5 py-1 font-semibold text-[11px] transition-all flex items-center gap-1 ${
                  filterSource === 'CROSS'
                    ? 'bg-emerald-600 text-white'
                    : 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                }`}
              >
                <BadgeCheck className="h-3 w-3" />
                <span>Cross-Verified ({crossVerifiedCount})</span>
              </button>
            )}
            {sourceNames.map((name) => (
              <button
                key={name}
                onClick={() => setFilterSource(name)}
                className={`shrink-0 rounded-lg px-2.5 py-1 font-semibold text-[11px] transition-all ${
                  filterSource === name
                    ? 'bg-indigo-600 text-white'
                    : 'bg-white text-slate-600 border border-slate-200'
                }`}
              >
                {name}
              </button>
            ))}
          </div>

          {/* Bank Filter Row */}
          <div className="flex items-center gap-1.5 overflow-x-auto pb-1 no-scrollbar text-xs">
            <button
              onClick={() => setFilterBank('ALL')}
              className={`shrink-0 rounded-lg px-2.5 py-0.5 font-semibold text-[11px] transition-all ${
                filterBank === 'ALL'
                  ? 'bg-slate-700 text-white'
                  : 'bg-white text-slate-600 border border-slate-200'
              }`}
            >
              All Banks ({uniqueBanks.length})
            </button>
            {uniqueBanks.map((bank) => (
              <button
                key={bank}
                onClick={() => setFilterBank(bank)}
                className={`shrink-0 rounded-lg px-2.5 py-0.5 font-semibold text-[11px] transition-all ${
                  filterBank === bank
                    ? 'bg-slate-700 text-white'
                    : 'bg-white text-slate-600 border border-slate-200'
                }`}
              >
                {bank}
              </button>
            ))}
          </div>

          {/* Day Filter Bar */}
          <div className="bg-white rounded-xl p-2 border border-slate-200 shadow-2xs flex items-center justify-between gap-1 overflow-x-auto no-scrollbar">
            <button
              onClick={() => setSelectedDayFilter(-1)}
              className={`px-2.5 py-1 rounded-lg text-xs font-bold transition-all shrink-0 ${
                selectedDayFilter === -1 ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-100'
              }`}
            >
              All Days
            </button>
            {WEEKDAY_NAMES.map((d, idx) => {
              const isToday = idx === pktInfo.dayIndex;
              const isSelected = selectedDayFilter === idx;
              return (
                <button
                  key={d}
                  onClick={() => setSelectedDayFilter(idx)}
                  className={`px-2 py-1 rounded-lg text-[11px] font-bold transition-all shrink-0 flex items-center gap-1 ${
                    isSelected
                      ? 'bg-blue-600 text-white'
                      : isToday
                      ? 'bg-emerald-100 text-emerald-800 border border-emerald-300'
                      : 'text-slate-600 hover:bg-slate-100'
                  }`}
                >
                  <span>{d.slice(0, 3)}</span>
                  {isToday && <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" title="Today PKT" />}
                </button>
              );
            })}
          </div>
        </div>

        {/* Upcoming Weekly Card Days */}
        {upcomingWeeklySchedule.length > 0 && (
          <div className="bg-amber-50/90 border border-amber-200 rounded-2xl p-3.5 space-y-2 shadow-2xs">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-amber-900">
                <Clock className="h-4 w-4 text-amber-600" />
                <h2 className="text-xs font-extrabold uppercase tracking-wide">Upcoming Card Days (PKT)</h2>
              </div>
              <span className="text-[10px] font-semibold text-amber-700">Replenish 00:00 PKT</span>
            </div>
            <div className="grid gap-1.5">
              {upcomingWeeklySchedule.slice(0, 6).map(({ offer, next }) => (
                <div
                  key={`upcoming-${offer.id}`}
                  className="bg-white/90 border border-amber-200/70 rounded-xl px-3 py-2 flex items-center justify-between gap-2 text-xs"
                >
                  <div className="min-w-0 truncate">
                    <span className="font-bold text-slate-900">{offer.bankName}</span>
                    <span className="text-amber-800 font-semibold ml-1.5">
                      {offer.discountPercent}% OFF
                    </span>
                    {offer.maxCapPkr > 0 && (
                      <span className="text-[11px] text-slate-500 ml-1">
                        (Cap Rs. {offer.maxCapPkr.toLocaleString()})
                      </span>
                    )}
                  </div>
                  <span className="text-[11px] font-bold text-amber-800 bg-amber-100 px-2 py-0.5 rounded-md shrink-0">
                    {next.label.replace('Next: ', '')}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* List of Verified Offers */}
        <div className="space-y-3">
          {filteredOffers.length === 0 && (
            <div className="bg-white rounded-2xl p-6 border border-slate-200 text-center space-y-1.5 shadow-2xs">
              <ShieldCheck className="h-6 w-6 text-slate-400 mx-auto" />
              <p className="text-sm font-bold text-slate-700">No offers match your current filters</p>
              <p className="text-xs text-slate-500">
                Try clearing a bank, source, or day filter to view all verified multi-source Daraz offers.
              </p>
            </div>
          )}

          {filteredOffers.map((offer) => {
            const validDays = Array.isArray(offer.validDays) ? offer.validDays : [];
            const nextInfo = getNextOccurrenceInfo(validDays, pktInfo.pktDateStr, pktInfo.dayIndex);
            const isToday = nextInfo.isToday;
            const offerSources = getOfferSources(offer);
            const isCrossVerified = offerSources.length > 1;
            const cards = Array.isArray(offer.eligibleCards) ? offer.eligibleCards : [];
            const showAllCards = Boolean(expandedCards[offer.id]);
            const visibleCards = showAllCards ? cards : cards.slice(0, 4);
            const hasTerms = Array.isArray(offer.terms) && offer.terms.length > 0;
            const showTerms = Boolean(expandedTerms[offer.id]);

            return (
              <div
                key={offer.id}
                className={`bg-white rounded-2xl p-4 border shadow-2xs transition-all space-y-2.5 ${
                  isToday ? 'border-emerald-300 ring-1 ring-emerald-300/40' : 'border-slate-200'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="space-y-1 min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="text-sm font-extrabold text-slate-900">{offer.bankName}</span>
                      <span className="text-[10px] font-bold uppercase px-1.5 py-0.5 rounded bg-slate-100 text-slate-600">
                        {(offer.category || 'Card Discount').replace('Daraz ', '')}
                      </span>
                      {isCrossVerified ? (
                        <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 inline-flex items-center gap-0.5">
                          <BadgeCheck className="h-3 w-3" />
                          <span>{offerSources.join(' + ')}</span>
                        </span>
                      ) : (
                        <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700">
                          {offerSources[0]}
                        </span>
                      )}
                    </div>

                    <div className="text-sm font-extrabold text-[#FF6000] flex items-center gap-1">
                      <Tag className="h-4 w-4 shrink-0" />
                      <span>
                        {offer.discountDisplay || `${offer.discountPercent}% OFF`}
                      </span>
                    </div>

                    {offer.title && (
                      <p className="text-xs font-medium text-slate-700 leading-snug">
                        {offer.title.split(' — ')[0]}
                      </p>
                    )}
                  </div>

                  <a
                    href={offer.sourceUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="text-[11px] font-semibold bg-slate-100 hover:bg-slate-200 text-slate-700 px-2.5 py-1.5 rounded-lg flex items-center gap-1 shrink-0"
                  >
                    <span>{getPrimarySourceLabel(offer)}</span>
                    <ExternalLink className="h-3 w-3" />
                  </a>
                </div>

                {/* Eligible Cards */}
                {cards.length > 0 && (
                  <div className="flex flex-wrap gap-1 items-center">
                    {visibleCards.map((card) => (
                      <span
                        key={card}
                        className="text-[10px] font-semibold bg-orange-50 text-orange-900 border border-orange-200 px-2 py-0.5 rounded-md"
                      >
                        {card}
                      </span>
                    ))}
                    {cards.length > 4 && (
                      <button
                        onClick={() =>
                          setExpandedCards((prev) => ({ ...prev, [offer.id]: !prev[offer.id] }))
                        }
                        className="text-[10px] font-bold text-slate-600 hover:text-slate-900 underline px-1"
                      >
                        {showAllCards ? 'Show less' : `+${cards.length - 4} more`}
                      </button>
                    )}
                  </div>
                )}

                {/* Spend / Cap / Validity */}
                <div className="grid grid-cols-2 gap-2 text-xs bg-slate-50 p-2.5 rounded-xl">
                  <div>
                    <span className="text-[10px] text-slate-400 font-medium block">Min Spend / Cap</span>
                    <span className="font-bold text-slate-800">
                      {offer.minSpendPkr > 0 ? `Min PKR ${offer.minSpendPkr.toLocaleString()}` : 'Check App MOV'}
                      {offer.maxCapPkr > 0 ? ` · Cap PKR ${offer.maxCapPkr.toLocaleString()}` : ''}
                    </span>
                  </div>
                  <div>
                    <span className="text-[10px] text-slate-400 font-medium block">Validity / Updated</span>
                    <span className="font-bold text-slate-800">{offer.validityDates}</span>
                  </div>
                </div>

                {/* Footer row + Terms toggle */}
                <div className="flex items-center justify-between text-[11px] text-slate-500 pt-0.5 gap-2">
                  <div className="flex items-center gap-1 min-w-0">
                    <Calendar className="h-3 w-3 text-slate-400 shrink-0" />
                    <span className={`truncate ${isToday ? 'text-emerald-700 font-semibold' : 'text-amber-700 font-semibold'}`}>
                      {nextInfo.label}
                    </span>
                  </div>
                  {hasTerms && (
                    <button
                      onClick={() =>
                        setExpandedTerms((prev) => ({ ...prev, [offer.id]: !prev[offer.id] }))
                      }
                      className="text-[11px] font-semibold text-slate-600 hover:text-[#FF6000] inline-flex items-center gap-0.5 shrink-0"
                    >
                      <span>Terms</span>
                      {showTerms ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                    </button>
                  )}
                </div>

                {showTerms && hasTerms && (
                  <ul className="bg-slate-50 border border-slate-200 rounded-xl p-3 space-y-1 text-[11px] text-slate-600 list-disc pl-6">
                    {offer.terms!.slice(0, 8).map((term, idx) => (
                      <li key={idx}>{term}</li>
                    ))}
                  </ul>
                )}
              </div>
            );
          })}
        </div>

        {/* Discovery Sources Card */}
        <div className="bg-white rounded-2xl p-4 border border-slate-200 space-y-2">
          <div className="flex items-center gap-1.5">
            <Globe className="h-4 w-4 text-[#FF6000]" />
            <h3 className="text-xs font-bold text-slate-900">Verified Discovery Sources</h3>
          </div>
          <div className="space-y-1 text-xs">
            {sourcesToList.map((src) => (
              <a
                key={src}
                href={src}
                target="_blank"
                rel="noreferrer"
                className="block text-[11px] font-mono text-blue-600 hover:underline truncate"
              >
                {src}
              </a>
            ))}
          </div>
        </div>
      </main>
    </div>
  );
}
