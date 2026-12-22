import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  ExternalLink,
  Gamepad2,
  Loader2,
  MessageSquare,
  Search,
  Server,
  ShieldCheck,
  Users,
  XCircle,
} from 'lucide-react';
import type {
  LiveBotTradeState,
  PetItem,
  PublicAutoBotStatus,
  SiteConfig,
  TradeRequest,
} from '../../types';
import { DISCORD_INVITE_URL, formatGems } from '../../data/mockData';
import type { DiscordSessionPayload } from '../../lib/discordOAuth';
import { filterAndSortRapPets } from '../../lib/arenaMath';
import { lookupRobloxAccount } from '../../lib/robloxAuth';
import { AvatarImage, GemIcon, PetThumbnail } from '../Icons';
import { ModalShell } from './ModalShell';

interface DepositModalProps {
  open: boolean;
  onClose: () => void;
  siteConfig: SiteConfig;
  robloxUsername: string;
  discordId?: string;
  discordUsername?: string;
  discordGuildJoined?: boolean;
  discordGuildJoinError?: string | null;
  liveRapPets: PetItem[];
  userTrades: TradeRequest[];
  onOpenAuth?: () => void;
  onVerifyDiscord?: () => Promise<void>;
  onDiscordSessionConnected?: (payload: DiscordSessionPayload) => Promise<void> | void;
  onRetryGuildJoin?: () => Promise<void>;
  onCreateDepositRequest: (
    items: PetItem[],
    gemAmount: number,
    note: string
  ) => Promise<{ tradeId?: string | null; ticketUrl?: string | null; ticketError?: string | null } | void>;
  onAutoDepositConfirmed?: () => Promise<void> | void;
  onCancelTrade: (tradeId: string) => Promise<void>;
}

const GEM_PRESETS = [
  { label: '10M', value: 10_000_000 },
  { label: '50M', value: 50_000_000 },
  { label: '100M', value: 100_000_000 },
  { label: '500M', value: 500_000_000 },
  { label: '1B', value: 1_000_000_000 },
];

export function DepositModal({
  open,
  onClose,
  siteConfig,
  robloxUsername,
  discordId,
  discordUsername,
  liveRapPets,
  userTrades,
  onOpenAuth,
  onCreateDepositRequest,
  onAutoDepositConfirmed,
  onCancelTrade,
}: DepositModalProps) {
  const [search, setSearch] = useState('');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [gemInput, setGemInput] = useState('0');
  const [note, setNote] = useState('');
  const [discordContact, setDiscordContact] = useState(discordUsername || '');
  const [submitting, setSubmitting] = useState(false);
  const [manualResult, setManualResult] = useState<{
    tradeId?: string | null;
    ticketUrl?: string | null;
    ticketError?: string | null;
  } | null>(null);
  const [copiedUser, setCopiedUser] = useState(false);
  const [copiedServerLink, setCopiedServerLink] = useState(false);
  const [holderAvatarUrl, setHolderAvatarUrl] = useState<string>('');
  const [botStatus, setBotStatus] = useState<PublicAutoBotStatus | null>(null);
  const [liveEvent, setLiveEvent] = useState<LiveBotTradeState | null>(null);
  const [dismissedEventTs, setDismissedEventTs] = useState<number>(0);
  const [nowTick, setNowTick] = useState<number>(Date.now());
  const modalOpenedAtRef = useRef<number>(Date.now());
  const creditedEventTsRef = useRef<number>(0);

  const holderUsername = siteConfig.holderRobloxUsername?.trim() || 'littlechimp_og';
  const autoBotMode: 'auto' | 'manual' = botStatus?.mode === 'auto' ? 'auto' : 'manual';
  const liveServerJoinUrl =
    botStatus?.joinUrl || botStatus?.tradeServerUrl || siteConfig.tradeServerUrl || '';
  const hasVerifiedLiveServer = Boolean(botStatus?.joinUrl && botStatus?.activeJobId);
  const liveServerDeepLink = hasVerifiedLiveServer ? botStatus?.deepLinkUrl || null : null;
  const isSignedIn = Boolean(robloxUsername?.trim() || discordId || discordUsername);

  useEffect(() => {
    if (!open) return;
    modalOpenedAtRef.current = Date.now();
    creditedEventTsRef.current = 0;
    setManualResult(null);
    let active = true;
    if (discordUsername && !discordContact) {
      setDiscordContact(discordUsername);
    }

    const pollLiveDeposit = async () => {
      try {
        const res = await fetch('/api/bot/my-live-deposit', {
          cache: 'no-store',
          credentials: 'include',
        });
        if (!res.ok || !active) return;
        const data = await res.json().catch(() => null);
        if (!active || !data) return;

        if (data.botStatus) {
          const d = data.botStatus;
          setBotStatus({
            isOnline: Boolean(d.isOnline),
            mode: d.mode === 'auto' ? 'auto' : 'manual',
            autoApproveDeposits: Boolean(d.autoApproveDeposits),
            idleOfferTimeoutSec: Number(d.idleOfferTimeoutSec) || 45,
            confirmTimeoutSec: Number(d.confirmTimeoutSec) || 30,
            maxTradeDurationSec: Number(d.maxTradeDurationSec) || 120,
            holderRobloxUsername: String(d.holderRobloxUsername || holderUsername),
            activePlaceId: typeof d.activePlaceId === 'number' ? d.activePlaceId : null,
            activeJobId: typeof d.activeJobId === 'string' ? d.activeJobId : null,
            activeZoneName: typeof d.activeZoneName === 'string' ? d.activeZoneName : null,
            activePlayerCount:
              typeof d.activePlayerCount === 'number' ? d.activePlayerCount : null,
            activeMaxPlayers: typeof d.activeMaxPlayers === 'number' ? d.activeMaxPlayers : null,
            activeServerUpdatedAtMs:
              typeof d.activeServerUpdatedAtMs === 'number' ? d.activeServerUpdatedAtMs : null,
            joinUrl: typeof d.joinUrl === 'string' ? d.joinUrl : null,
            deepLinkUrl: typeof d.deepLinkUrl === 'string' ? d.deepLinkUrl : null,
            tradeServerUrl: typeof d.tradeServerUrl === 'string' ? d.tradeServerUrl : '',
            activeTradeWith: typeof d.activeTradeWith === 'string' ? d.activeTradeWith : null,
            activeTradeStage:
              d.activeTradeStage === 'negotiating' ||
              d.activeTradeStage === 'validating' ||
              d.activeTradeStage === 'confirming'
                ? d.activeTradeStage
                : 'idle',
            tradeQueueCount: Number(d.tradeQueueCount) || 0,
            lastSeenAtMs: typeof d.lastSeenAtMs === 'number' ? d.lastSeenAtMs : null,
          });
        }

        if (data.liveEvent && typeof data.liveEvent === 'object') {
          const ev = data.liveEvent as LiveBotTradeState;
          if (ev.updatedAtMs >= modalOpenedAtRef.current - 60_000) {
            setLiveEvent(ev);
            if (
              ev.stage === 'credited' &&
              ev.updatedAtMs > creditedEventTsRef.current
            ) {
              creditedEventTsRef.current = ev.updatedAtMs;
              void onAutoDepositConfirmed?.();
            }
          }
        }
      } catch {
        // ignore transient poll error
      }
    };

    void pollLiveDeposit();
    const poll = window.setInterval(() => void pollLiveDeposit(), 2_500);
    const tick = window.setInterval(() => setNowTick(Date.now()), 1_000);

    if (siteConfig.holderRobloxUsername) {
      lookupRobloxAccount(siteConfig.holderRobloxUsername)
        .then((result) => {
          if (active && result.ok && typeof result.data.user.avatarUrl === 'string') {
            setHolderAvatarUrl(result.data.user.avatarUrl);
          }
        })
        .catch(() => {});
    }

    return () => {
      active = false;
      window.clearInterval(poll);
      window.clearInterval(tick);
    };
  }, [open, discordUsername, siteConfig.holderRobloxUsername, holderUsername, onAutoDepositConfirmed]);

  const filteredCatalog = useMemo(
    () => filterAndSortRapPets(liveRapPets, search, 'All').slice(0, 60),
    [liveRapPets, search]
  );

  const selectedPets = useMemo(
    () => liveRapPets.filter((p) => selectedIds.includes(p.id)),
    [liveRapPets, selectedIds]
  );

  const selectedTotalRap = selectedPets.reduce((acc, p) => acc + p.value, 0);
  const parsedGems = Math.max(0, Math.round(Number(gemInput) || 0));
  const totalDepositValue = selectedTotalRap + parsedGems;
  const depositTrades = userTrades.filter((t) => t.type === 'deposit');

  const visibleLiveEvent =
    liveEvent && liveEvent.updatedAtMs > dismissedEventTs ? liveEvent : null;

  const isBotBusyWithSomeoneElse = Boolean(
    autoBotMode === 'auto' &&
      botStatus?.activeTradeWith &&
      robloxUsername &&
      botStatus.activeTradeWith.toLowerCase() !== robloxUsername.trim().toLowerCase()
  );

  const heartbeatAgeSec =
    botStatus?.lastSeenAtMs && nowTick >= botStatus.lastSeenAtMs
      ? Math.max(0, Math.round((nowTick - botStatus.lastSeenAtMs) / 1000))
      : null;

  const togglePet = (id: string) => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : prev.length < 15 ? [...prev, id] : prev
    );
  };

  const handleManualDepositSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isSignedIn || !siteConfig.queueOpen || submitting) return;
    if (selectedPets.length === 0 && parsedGems <= 0 && !note.trim()) return;
    setSubmitting(true);
    setManualResult(null);

    const itemsToSubmit = [...selectedPets];
    const gemsToSubmit = parsedGems;
    const cleanContact = discordContact.trim().replace(/^@+/, '');
    const noteToSubmit = [
      note.trim(),
      'In-Game Trade',
      cleanContact ? `Discord: @${cleanContact}` : '',
    ]
      .filter(Boolean)
      .join(' · ')
      .slice(0, 200);

    try {
      const result = await onCreateDepositRequest(itemsToSubmit, gemsToSubmit, noteToSubmit);
      setManualResult({
        tradeId: result?.tradeId || null,
        ticketUrl: result?.ticketUrl || null,
        ticketError: result?.ticketError || null,
      });
      setSelectedIds([]);
      setGemInput('0');
      setNote('');
    } catch (err) {
      setManualResult({
        ticketError: err instanceof Error ? err.message : 'Could not open deposit ticket.',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const resetAndClose = () => {
    setCopiedUser(false);
    setCopiedServerLink(false);
    setManualResult(null);
    onClose();
  };

  const copyHolderUsername = () => {
    navigator.clipboard?.writeText(holderUsername).catch(() => {});
    setCopiedUser(true);
    setTimeout(() => setCopiedUser(false), 2000);
  };

  const copyServerJoinLink = () => {
    if (!liveServerJoinUrl) return;
    navigator.clipboard?.writeText(liveServerJoinUrl).catch(() => {});
    setCopiedServerLink(true);
    setTimeout(() => setCopiedServerLink(false), 2000);
  };

  const currentStageIndex =
    visibleLiveEvent?.stage === 'credited'
      ? 4
      : visibleLiveEvent?.stage === 'confirming' || visibleLiveEvent?.stage === 'validating'
        ? 3
        : visibleLiveEvent?.stage === 'accepted'
          ? 2
          : 1;

  return (
    <ModalShell
      open={open}
      onClose={resetAndClose}
      title="Deposit PS99 Pets or Gems"
      subtitle="In-Game Trade Auto-Deposit — join the live server, trade @holder, and get credited onsite."
      maxWidthClass="max-w-2xl"
    >
      <div className="p-4 sm:p-6 space-y-5">
        {!isSignedIn ? (
          <div className="rounded-2xl bg-[#0f1619] border border-emerald-500/35 p-5 sm:p-6 text-center space-y-4">
            <div className="w-12 h-12 rounded-2xl bg-[#5865F2]/15 border border-[#5865F2]/35 flex items-center justify-center mx-auto">
              <MessageSquare className="w-6 h-6 text-[#8c97ff]" />
            </div>
            <div>
              <h3 className="font-display text-lg font-bold text-white">
                Sign In First to Deposit
              </h3>
              <p className="text-xs text-slate-400 mt-1.5 max-w-md mx-auto leading-relaxed">
                Sign in with your Roblox account so the Auto-Deposit Trade Bot can instantly recognize your username and credit Huge+ pets and Gems straight to your onsite balance.
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2.5">
              {onOpenAuth && (
                <button
                  type="button"
                  onClick={() => {
                    resetAndClose();
                    onOpenAuth();
                  }}
                  className="btn-discord text-white text-sm font-extrabold px-6 py-3 rounded-xl inline-flex items-center gap-2 cursor-pointer"
                >
                  <MessageSquare className="w-4 h-4" />
                  <span>Sign In</span>
                </button>
              )}
              <a
                href={DISCORD_INVITE_URL}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1.5 bg-[#101724] hover:bg-[#172133] border border-slate-700 text-slate-200 text-xs font-semibold px-4 py-3 rounded-xl"
              >
                <span>Discord Server</span>
                <ExternalLink className="w-3.5 h-3.5" />
              </a>
            </div>
          </div>
        ) : autoBotMode === 'auto' ? (
          <div className="space-y-4">
            {/* Live Auto-Deposit Bot Header */}
            <div className="rounded-xl bg-emerald-500/10 border border-emerald-500/35 px-4 py-3 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-bold text-emerald-300">
                <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
                <span>Auto-Deposit Trade Bot LIVE — Credits Onsite Instantly</span>
              </div>
              <span className="text-[11px] font-mono-num text-emerald-200">
                @{holderUsername}
                {heartbeatAgeSec !== null ? ` · ${heartbeatAgeSec}s ago` : ''}
              </span>
            </div>

            {/* Live Trade Steps */}
            <div className="grid grid-cols-4 gap-2 text-center">
              {[
                { n: 1, label: 'Join Server' },
                { n: 2, label: 'Send Trade' },
                { n: 3, label: 'Verify Offer' },
                { n: 4, label: 'Credited' },
              ].map((s) => {
                const done =
                  visibleLiveEvent?.stage === 'credited' || currentStageIndex > s.n;
                const active =
                  visibleLiveEvent?.stage !== 'credited' && currentStageIndex === s.n;
                return (
                  <div
                    key={s.n}
                    className={`rounded-xl border px-2 py-2 transition-colors ${
                      done
                        ? 'bg-emerald-500/15 border-emerald-400/40 text-emerald-300'
                        : active
                          ? 'bg-sky-500/15 border-sky-400/45 text-sky-200'
                          : 'bg-[#080c14] border-white/[0.06] text-slate-500'
                    }`}
                  >
                    <p className="text-[10px] font-extrabold uppercase tracking-wider">
                      Step {s.n}
                    </p>
                    <p className="text-[11px] font-bold mt-0.5 truncate">{s.label}</p>
                  </div>
                );
              })}
            </div>

            {/* Live Player Trade Event Card */}
            {visibleLiveEvent?.stage === 'credited' && (
              <div
                data-testid="deposit-confirmed-panel"
                className="rounded-2xl bg-[#080c14] border border-emerald-500/45 p-5 text-center space-y-3"
              >
                <div className="w-12 h-12 rounded-2xl bg-emerald-500/15 border border-emerald-500/35 flex items-center justify-center mx-auto">
                  <CheckCircle2 className="w-6 h-6 text-emerald-400" />
                </div>
                <div>
                  <p className="text-[11px] font-bold uppercase tracking-wider text-emerald-400">
                    Verified · Credited Onsite
                  </p>
                  <h3 className="font-display text-lg font-bold text-white mt-1">
                    Deposit Credited Automatically!
                  </h3>
                  <p className="text-xs text-slate-300 mt-1">
                    {visibleLiveEvent.reason ||
                      `+${formatGems(visibleLiveEvent.gemAmount || 0)} Gems & ${visibleLiveEvent.petsCount || 0} pet(s) added to your vault.`}
                  </p>
                  {typeof visibleLiveEvent.newBalanceGems === 'number' && (
                    <p className="text-xs font-mono-num font-bold text-emerald-300 mt-1">
                      New Gem Balance: {formatGems(visibleLiveEvent.newBalanceGems)}
                    </p>
                  )}
                </div>
                <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={resetAndClose}
                    className="btn-emerald text-slate-950 text-xs font-extrabold px-5 py-2.5 rounded-xl cursor-pointer"
                  >
                    Done &amp; Play
                  </button>
                  <button
                    type="button"
                    onClick={() => setDismissedEventTs(visibleLiveEvent.updatedAtMs)}
                    className="bg-[#101724] hover:bg-[#172133] border border-slate-700 text-slate-200 text-xs font-semibold px-4 py-2.5 rounded-xl cursor-pointer"
                  >
                    Deposit More
                  </button>
                </div>
              </div>
            )}

            {(visibleLiveEvent?.stage === 'declined' || visibleLiveEvent?.stage === 'timeout') && (
              <div
                data-testid="deposit-declined-panel"
                className="rounded-2xl bg-[#080c14] border border-rose-500/45 p-5 text-center space-y-3"
              >
                <div className="w-11 h-11 rounded-2xl bg-rose-500/15 border border-rose-500/35 flex items-center justify-center mx-auto">
                  <XCircle className="w-5 h-5 text-rose-400" />
                </div>
                <div>
                  <p className="text-[11px] font-bold uppercase tracking-wider text-rose-400">
                    {visibleLiveEvent.stage === 'timeout'
                      ? 'Trade Timed Out — Auto-Declined'
                      : 'Trade Declined'}
                  </p>
                  <p className="text-xs text-slate-200 mt-1 max-w-md mx-auto leading-relaxed">
                    {visibleLiveEvent.reason ||
                      'The trade was declined. Send a new trade when you are ready!'}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setDismissedEventTs(visibleLiveEvent.updatedAtMs)}
                  className="bg-[#172133] hover:bg-[#1f2d45] border border-slate-700 text-white text-xs font-bold px-4 py-2 rounded-xl cursor-pointer"
                >
                  Dismiss &amp; Try Again
                </button>
              </div>
            )}

            {(visibleLiveEvent?.stage === 'accepted' ||
              visibleLiveEvent?.stage === 'validating' ||
              visibleLiveEvent?.stage === 'confirming') && (
              <div className="rounded-2xl bg-[#080c14] border border-sky-500/45 p-4 flex items-center gap-3.5">
                <Loader2 className="w-6 h-6 text-sky-400 animate-spin shrink-0" />
                <div className="min-w-0">
                  <p className="text-xs font-bold text-sky-300 uppercase tracking-wider">
                    {visibleLiveEvent.stage === 'accepted'
                      ? 'Trade Accepted in Roblox!'
                      : visibleLiveEvent.stage === 'validating'
                        ? 'Checking Offer Value...'
                        : 'Bot Ready — Confirm in Roblox!'}
                  </p>
                  <p className="text-xs text-slate-300 mt-0.5">
                    {visibleLiveEvent.reason ||
                      'Add your Huge+ pets or Gems and click Ready in Pet Simulator 99.'}
                  </p>
                </div>
              </div>
            )}

            {isBotBusyWithSomeoneElse && (
              <div className="rounded-xl bg-amber-500/10 border border-amber-500/35 px-4 py-2.5 flex items-center gap-2 text-xs text-amber-200">
                <Clock className="w-4 h-4 text-amber-400 shrink-0" />
                <span>
                  Bot is currently completing another trade
                  {botStatus && botStatus.tradeQueueCount > 0
                    ? ` (${botStatus.tradeQueueCount} in queue)`
                    : ''}
                  . Your trade request will be queued and auto-accepted right after!
                </span>
              </div>
            )}

            {/* Verified True Live Server Card */}
            <div className="rounded-2xl bg-[#080c14] border border-sky-500/35 p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-3">
                  <AvatarImage
                    src={holderAvatarUrl}
                    username={holderUsername}
                    sizeClass="w-12 h-12"
                  />
                  <div>
                    <p className="text-[11px] font-bold uppercase tracking-wider text-sky-300">
                      {hasVerifiedLiveServer ? 'Verified Live Bot Server' : 'Holder Server'}
                    </p>
                    <h3 className="font-display text-base font-bold text-white">
                      Trade @{holderUsername} in PS99
                    </h3>
                    <p className="text-[11px] text-slate-400">
                      Depositing as{' '}
                      <strong className="text-emerald-300">
                        @{robloxUsername || discordUsername}
                      </strong>
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={copyHolderUsername}
                  className="inline-flex items-center gap-1.5 bg-[#101724] hover:bg-[#172133] border border-slate-700 text-slate-200 text-xs font-semibold px-3 py-2 rounded-xl cursor-pointer"
                >
                  <Copy className="w-3.5 h-3.5 text-amber-300" />
                  <span>{copiedUser ? 'Copied!' : `Copy @${holderUsername}`}</span>
                </button>
              </div>

              {/* Server Details Strip */}
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                <div className="rounded-xl bg-[#0f1619] border border-[#24343c] px-3 py-2">
                  <p className="text-[10px] font-bold uppercase text-slate-400 flex items-center gap-1">
                    <Server className="w-3 h-3 text-sky-400" />
                    <span>World</span>
                  </p>
                  <p className="text-xs font-bold text-white mt-0.5 truncate">
                    {botStatus?.activeZoneName || 'Waiting for heartbeat'}
                  </p>
                </div>

                <div className="rounded-xl bg-[#0f1619] border border-[#24343c] px-3 py-2">
                  <p className="text-[10px] font-bold uppercase text-slate-400 flex items-center gap-1">
                    <Users className="w-3 h-3 text-emerald-400" />
                    <span>Players</span>
                  </p>
                  <p className="text-xs font-mono-num font-bold text-white mt-0.5">
                    {botStatus?.activePlayerCount !== null &&
                    botStatus?.activePlayerCount !== undefined
                      ? `${botStatus.activePlayerCount}${
                          botStatus.activeMaxPlayers ? ` / ${botStatus.activeMaxPlayers}` : ''
                        }`
                      : '—'}
                  </p>
                </div>

                <div className="rounded-xl bg-[#0f1619] border border-[#24343c] px-3 py-2 col-span-2 sm:col-span-1">
                  <p className="text-[10px] font-bold uppercase text-slate-400 flex items-center gap-1">
                    <Clock className="w-3 h-3 text-amber-400" />
                    <span>Trade Timer</span>
                  </p>
                  <p className="text-xs font-mono-num font-bold text-white mt-0.5">
                    {botStatus?.idleOfferTimeoutSec || 45}s / {botStatus?.confirmTimeoutSec || 30}s
                  </p>
                </div>
              </div>

              {liveServerJoinUrl ? (
                <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                  <a
                    href={liveServerJoinUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-2 bg-sky-500 hover:bg-sky-400 text-slate-950 font-extrabold text-xs px-5 py-2.5 rounded-xl"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>
                      {hasVerifiedLiveServer ? 'Join Exact Bot Server' : 'Join Trade Server'}
                    </span>
                  </a>
                  {liveServerDeepLink && (
                    <a
                      href={liveServerDeepLink}
                      className="inline-flex items-center gap-1.5 bg-[#101724] hover:bg-[#172133] border border-sky-500/40 text-sky-300 text-xs font-semibold px-4 py-2.5 rounded-xl"
                    >
                      <Gamepad2 className="w-3.5 h-3.5" />
                      <span>Launch Roblox App</span>
                    </a>
                  )}
                  <button
                    type="button"
                    onClick={copyServerJoinLink}
                    className="inline-flex items-center gap-1.5 bg-[#101724] hover:bg-[#172133] border border-slate-700 text-slate-200 text-xs font-semibold px-4 py-2.5 rounded-xl cursor-pointer"
                  >
                    <Copy className="w-3.5 h-3.5" />
                    <span>{copiedServerLink ? 'Link Copied!' : 'Copy Server Link'}</span>
                  </button>
                </div>
              ) : (
                <div className="rounded-xl bg-amber-500/10 border border-amber-500/35 px-4 py-2.5 text-xs text-amber-200 text-center">
                  Waiting for the bot&apos;s server link (~10s). You can also join{' '}
                  <strong className="text-white">@{holderUsername}</strong> directly on Roblox.
                </div>
              )}

              {hasVerifiedLiveServer && botStatus?.activeJobId && (
                <p className="text-[10px] font-mono-num text-center text-slate-500">
                  Server Instance ID: {botStatus.activeJobId}
                </p>
              )}

              <div className="rounded-xl bg-[#0f1619] border border-white/[0.06] px-3.5 py-2.5 text-[11px] text-slate-300 leading-relaxed text-center">
                Only <strong className="text-white">Huge, Titanic, and Gargantuan</strong> pets +{' '}
                <strong className="text-white">Gems</strong> are accepted. The bot auto-accepts your trade and auto-declines if you take longer than{' '}
                <strong className="text-amber-300">{botStatus?.idleOfferTimeoutSec || 45}s</strong> to Ready up or{' '}
                <strong className="text-amber-300">{botStatus?.confirmTimeoutSec || 30}s</strong> to Confirm.
              </div>
            </div>
          </div>
        ) : (
          /* Manual Fallback Mode (when Auto-Deposit Bot is Offline) */
          <div className="space-y-4">
            <div className="rounded-xl bg-[#0f1619] border border-[#24343c] p-4 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <AvatarImage
                  src={holderAvatarUrl}
                  username={holderUsername}
                  sizeClass="w-11 h-11"
                />
                <div>
                  <p className="text-xs font-bold text-white">
                    Official Holder:{' '}
                    <span className="text-amber-300 font-mono-num">@{holderUsername}</span>
                  </p>
                  <p className="text-[11px] text-slate-400 mt-0.5">
                    Auto-Bot is offline — submitting opens a manual in-game trade ticket.
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2 flex-wrap">
                <span className="inline-flex items-center gap-1.5 text-[11px] font-bold px-2.5 py-1 rounded-lg border bg-amber-500/12 border-amber-500/35 text-amber-300">
                  <span className="w-1.5 h-1.5 rounded-full bg-amber-400" />
                  Manual Trade Mode
                </span>
                {siteConfig.tradeServerUrl && (
                  <a
                    href={siteConfig.tradeServerUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold px-3 py-1.5 rounded-lg"
                  >
                    <span>Join Server</span>
                    <ExternalLink className="w-3 h-3" />
                  </a>
                )}
              </div>
            </div>

            {manualResult ? (
              <div className="rounded-2xl bg-[#080c14] border border-emerald-500/35 p-5 text-center space-y-3">
                <CheckCircle2 className="w-10 h-10 text-emerald-400 mx-auto" />
                <h3 className="font-display text-base font-bold text-white">
                  In-Game Trade Ticket Created
                </h3>
                <p className="text-xs text-slate-300 max-w-md mx-auto">
                  Join @{holderUsername} in PS99 when staff pings your ticket to complete your trade deposit.
                </p>
                {manualResult.ticketError && (
                  <p className="text-[11px] text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2 flex items-center justify-center gap-1.5">
                    <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                    <span>{manualResult.ticketError}</span>
                  </p>
                )}
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <a
                    href={manualResult.ticketUrl || DISCORD_INVITE_URL}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-2 bg-[#5865F2] hover:bg-[#6975ff] text-white text-xs font-semibold px-4 py-2.5 rounded-xl"
                  >
                    <MessageSquare className="w-3.5 h-3.5" />
                    <span>{manualResult.ticketUrl ? 'Open Discord Ticket' : 'Open Discord Server'}</span>
                  </a>
                  <button
                    type="button"
                    onClick={() => setManualResult(null)}
                    className="bg-[#172133] hover:bg-[#1f2d45] border border-slate-700 text-slate-200 text-xs font-semibold px-4 py-2.5 rounded-xl cursor-pointer"
                  >
                    New Request
                  </button>
                </div>
              </div>
            ) : (
              <form onSubmit={handleManualDepositSubmit} className="space-y-4">
                <div className="rounded-xl bg-[#0f1619] border border-[#24343c] p-4 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <label className="text-xs font-bold text-white flex items-center gap-1.5">
                      <GemIcon className="w-3.5 h-3.5" />
                      <span>Deposit PS99 Gems (Diamonds)</span>
                    </label>
                    {parsedGems > 0 && (
                      <span className="font-mono-num text-xs font-bold text-sky-400">
                        +{formatGems(parsedGems)} Gems
                      </span>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="number"
                      min={0}
                      value={gemInput}
                      onChange={(e) => setGemInput(e.target.value)}
                      placeholder="Enter Gem amount..."
                      className="flex-1 min-w-[160px] bg-[#101724] border border-slate-700 rounded-xl px-3.5 py-2 text-xs font-mono-num text-white focus:outline-none focus:border-sky-500"
                    />
                    {GEM_PRESETS.map((preset) => (
                      <button
                        key={preset.label}
                        type="button"
                        onClick={() => setGemInput(String(preset.value))}
                        className="px-2.5 py-2 rounded-lg bg-[#101724] border border-slate-700 hover:border-sky-500 text-xs font-mono-num font-bold text-slate-300 hover:text-white cursor-pointer"
                      >
                        {preset.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex items-center justify-between gap-3">
                  <label className="text-xs font-bold text-white">
                    Or Select Huge+ Pets to Trade (Optional)
                  </label>
                  {totalDepositValue > 0 && (
                    <span className="inline-flex items-center gap-1 text-xs font-mono-num font-bold text-sky-400">
                      <GemIcon className="w-3.5 h-3.5" />
                      Total: {formatGems(totalDepositValue)}
                    </span>
                  )}
                </div>

                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder={`Search ${liveRapPets.length.toLocaleString()} PS99 pets...`}
                    className="w-full bg-[#0f1619] border border-[#24343c] rounded-xl pl-8 pr-3 py-2 text-xs text-white focus:outline-none focus:border-sky-500"
                  />
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 max-h-44 overflow-y-auto pr-1">
                  {filteredCatalog.map((pet) => {
                    const selected = selectedIds.includes(pet.id);
                    return (
                      <button
                        key={pet.id}
                        type="button"
                        onClick={() => togglePet(pet.id)}
                        className={`p-2.5 rounded-xl border text-left flex items-center gap-2.5 cursor-pointer transition-colors ${
                          selected
                            ? 'bg-rose-500/15 border-rose-500'
                            : 'bg-[#080c14] border-slate-800 hover:border-slate-700'
                        }`}
                      >
                        <PetThumbnail pet={pet} sizeClass="w-9 h-9" />
                        <div className="min-w-0 flex-1">
                          <p className="text-xs font-semibold text-white truncate">{pet.name}</p>
                          <p className="font-mono-num text-[11px] text-amber-300">
                            {formatGems(pet.value)}
                          </p>
                        </div>
                        {selected && <Check className="w-3.5 h-3.5 text-rose-400 shrink-0" />}
                      </button>
                    );
                  })}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <input
                    type="text"
                    value={discordContact}
                    onChange={(e) => setDiscordContact(e.target.value)}
                    maxLength={40}
                    placeholder="Your Discord @username (Optional)"
                    className="w-full bg-[#0f1619] border border-[#24343c] rounded-xl px-3.5 py-2.5 text-xs text-white focus:outline-none focus:border-sky-500"
                  />
                  <input
                    type="text"
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    maxLength={140}
                    placeholder="Note (Optional)..."
                    className="w-full bg-[#0f1619] border border-[#24343c] rounded-xl px-3.5 py-2.5 text-xs text-white focus:outline-none focus:border-sky-500"
                  />
                </div>

                <button
                  type="submit"
                  disabled={
                    submitting ||
                    !siteConfig.queueOpen ||
                    (selectedPets.length === 0 && parsedGems <= 0 && note.trim().length === 0)
                  }
                  className="w-full btn-crimson disabled:opacity-40 text-white font-extrabold text-sm py-3 rounded-xl flex items-center justify-center gap-2 transition-colors cursor-pointer"
                >
                  {submitting && <Loader2 className="w-4 h-4 animate-spin" />}
                  <span>
                    {siteConfig.queueOpen
                      ? 'Open In-Game Trade Ticket'
                      : 'Trade Queue Currently Paused'}
                  </span>
                </button>
              </form>
            )}
          </div>
        )}

        {/* Recent Deposit History */}
        {depositTrades.length > 0 && (
          <div className="pt-3 border-t border-slate-800 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-bold text-slate-300">Your Deposit Requests</h3>
              <a
                href={DISCORD_INVITE_URL}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-[11px] font-semibold text-sky-400 hover:text-sky-300"
              >
                <ShieldCheck className="w-3 h-3" />
                <span>Discord Support</span>
              </a>
            </div>
            <div className="space-y-2 max-h-40 overflow-y-auto">
              {depositTrades.map((t) => {
                const petVal = t.items.reduce((a, p) => a + p.value, 0);
                const summaryParts: string[] = [];
                if (t.items.length > 0)
                  summaryParts.push(`${t.items.length} pet(s) (${formatGems(petVal)} RAP)`);
                if (t.gemAmount > 0) summaryParts.push(`${formatGems(t.gemAmount)} Gems`);
                const summary =
                  summaryParts.length > 0
                    ? summaryParts.join(' + ')
                    : t.note || 'Custom Deposit Request';
                return (
                  <div
                    key={t.id}
                    className="rounded-xl bg-[#0f1619] border border-[#24343c] px-3.5 py-2.5 flex items-center justify-between gap-3 text-xs"
                  >
                    <div className="min-w-0">
                      <p className="font-semibold text-white truncate">{summary}</p>
                      <p className="text-[11px] text-slate-400">
                        {t.createdAtText} · Holder @{holderUsername}
                        {t.handledBy === 'AutoBot' ? ' · Auto-Credited' : ''}
                      </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span
                        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-bold uppercase ${
                          t.status === 'completed'
                            ? 'bg-emerald-500/15 text-emerald-400'
                            : t.status === 'in_trade'
                              ? 'bg-sky-500/15 text-sky-400'
                              : t.status === 'declined'
                                ? 'bg-rose-500/15 text-rose-400'
                                : 'bg-amber-500/15 text-amber-400'
                        }`}
                      >
                        {t.status === 'pending' && <Clock className="w-3 h-3" />}
                        {t.status === 'declined' && <XCircle className="w-3 h-3" />}
                        {t.status.replace('_', ' ')}
                      </span>
                      {t.status === 'pending' && (
                        <button
                          type="button"
                          onClick={() => onCancelTrade(t.id)}
                          className="text-[11px] text-slate-400 hover:text-rose-400 cursor-pointer"
                        >
                          Cancel
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </ModalShell>
  );
}
