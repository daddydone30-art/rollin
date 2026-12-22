import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { PetRarity } from '../src/types.ts';
import type { RegisteredUserSnapshot } from './discordStore.ts';
import {
  appendAutoBotLogServer,
  applyTradeStatusChange,
  findStoredUserByRobloxAccount,
  getAutoBotConfigServer,
  getProcessedBotDepositServer,
  getTradeTicket,
  listAllTicketTrades,
  markProcessedBotDepositServer,
  recordAutoBotHeartbeatServer,
  recordAutoBotTradeEventServer,
  sanitizeStoredPet,
  saveTradeTicket,
  type DiscordTicketTrade,
  type StoredPetItem,
} from './discordStore.ts';
import { loadFallbackPs99Catalog, slugifyPetId, type Ps99RapPet } from './ps99Catalog.ts';
import { classifyUpgraderPetTier } from '../src/lib/upgraderPool.ts';

export interface BotIncomingPetPayload {
  id?: string;
  name: string;
  variant?: string;
  rarity?: string;
  value?: number;
}

export interface AutoDepositBotInput {
  externalId: string;
  robloxId?: number;
  robloxUsername?: string;
  gemAmount?: number;
  pets?: BotIncomingPetPayload[];
  source?: 'trade' | 'mailbox';
  catalog?: readonly Ps99RapPet[];
  nowMs?: number;
}

export type AutoDepositBotResult =
  | {
      ok: true;
      idempotentReplay: boolean;
      trade: DiscordTicketTrade;
      user: RegisteredUserSnapshot;
      creditedGems: number;
      creditedPetsCount: number;
      matchedPendingTrade: boolean;
    }
  | {
      ok: false;
      status: number;
      error: string;
    };

function normalizePetLookupName(name: string, variant?: string): string {
  const cleanName = String(name || '').trim();
  const cleanVar = String(variant || '').trim();
  if (
    cleanVar &&
    cleanVar.toLowerCase() !== 'normal' &&
    !cleanName.toLowerCase().startsWith(cleanVar.toLowerCase())
  ) {
    return `${cleanVar} ${cleanName}`.trim().toLowerCase();
  }
  return cleanName.toLowerCase();
}

function inferPetRarityFromName(name: string, rawRarity?: string): PetRarity {
  if (
    rawRarity === 'Gargantuan' ||
    rawRarity === 'Titanic' ||
    rawRarity === 'Huge' ||
    rawRarity === 'Exclusive'
  ) {
    return rawRarity;
  }
  const lower = name.toLowerCase();
  if (lower.includes('gargantuan ')) return 'Gargantuan';
  if (lower.includes('titanic ')) return 'Titanic';
  if (lower.includes('huge ')) return 'Huge';
  return 'Exclusive';
}

export function resolveBotIncomingPets(
  rawPets: readonly BotIncomingPetPayload[] | undefined,
  catalog: readonly Ps99RapPet[] = loadFallbackPs99Catalog()
): StoredPetItem[] {
  if (!Array.isArray(rawPets) || rawPets.length === 0) return [];
  const byFullName = new Map<string, Ps99RapPet>();
  for (const entry of catalog) {
    byFullName.set(entry.name.toLowerCase(), entry);
  }

  return rawPets.slice(0, 25).map((raw, idx) => {
    const rawName = String(raw?.name || '').trim().slice(0, 80) || 'PS99 Pet';
    const rawVar = String(raw?.variant || '').trim();
    const lookupKey = normalizePetLookupName(rawName, rawVar);
    // Try both "Golden Shiny X" and "Shiny Golden X" orderings since PS99 catalogs vary
    const reversedVar = rawVar.toLowerCase().includes(' ')
      ? rawVar.split(/\s+/).reverse().join(' ')
      : '';
    const altLookupKey = reversedVar ? normalizePetLookupName(rawName, reversedVar) : '';
    const catalogMatch =
      byFullName.get(lookupKey) ||
      (altLookupKey ? byFullName.get(altLookupKey) : undefined) ||
      byFullName.get(rawName.toLowerCase());
    const displayName =
      catalogMatch?.name ||
      (rawVar &&
      rawVar.toLowerCase() !== 'normal' &&
      !rawName.toLowerCase().startsWith(rawVar.toLowerCase())
        ? `${rawVar} ${rawName}`
        : rawName);
    const rarity = catalogMatch?.rarity || inferPetRarityFromName(displayName, raw?.rarity);
    const value =
      catalogMatch && Number.isFinite(catalogMatch.value) && catalogMatch.value > 0
        ? Math.round(catalogMatch.value)
        : Math.max(0, Math.round(Number(raw?.value) || 0));

    return sanitizeStoredPet({
      id: raw?.id || catalogMatch?.id || `${slugifyPetId(displayName)}-${idx}`,
      name: displayName,
      rarity,
      value,
      imageUrl: catalogMatch?.imageUrl,
      accentColor:
        rarity === 'Gargantuan'
          ? '#f43f5e'
          : rarity === 'Titanic'
            ? '#38bdf8'
            : rarity === 'Huge'
              ? '#f59e0b'
              : '#a855f7',
    });
  });
}

export interface ValidateBotOfferResult {
  ok: boolean;
  accepted: boolean;
  reason?: string;
  acceptedGems: number;
  acceptedPets: Array<{ name: string; rarity: PetRarity; value: number }>;
  rejectedPets: Array<{ name: string; rarity: PetRarity; reason: string }>;
  totalValue: number;
}

export function validateBotOfferServer(input: {
  gemAmount?: number;
  pets?: readonly BotIncomingPetPayload[];
  catalog?: readonly Ps99RapPet[];
}): ValidateBotOfferResult {
  const rawGems = Number(input.gemAmount ?? 0);
  const MAX_SINGLE_DEPOSIT_GEMS = 10_000_000_000_000;
  if (!Number.isFinite(rawGems) || rawGems < 0 || rawGems > MAX_SINGLE_DEPOSIT_GEMS) {
    return {
      ok: true,
      accepted: false,
      reason: 'Invalid gem amount.',
      acceptedGems: 0,
      acceptedPets: [],
      rejectedPets: [],
      totalValue: 0,
    };
  }
  const acceptedGems = Math.round(rawGems);
  const resolved = resolveBotIncomingPets(input.pets, input.catalog);
  const acceptedPets: Array<{ name: string; rarity: PetRarity; value: number }> = [];
  const rejectedPets: Array<{ name: string; rarity: PetRarity; reason: string }> = [];

  for (const pet of resolved) {
    const tier = classifyUpgraderPetTier(pet.name, pet.rarity);
    if (!tier) {
      rejectedPets.push({
        name: pet.name,
        rarity: pet.rarity,
        reason: 'Below Huge tier (only Huge, Titanic, and Gargantuan accepted).',
      });
      continue;
    }
    if (!Number.isFinite(pet.value) || pet.value <= 0) {
      rejectedPets.push({
        name: pet.name,
        rarity: pet.rarity,
        reason: 'Pet value could not be verified in the live catalog.',
      });
      continue;
    }
    acceptedPets.push({ name: pet.name, rarity: pet.rarity, value: pet.value });
  }

  if (rejectedPets.length > 0) {
    return {
      ok: true,
      accepted: false,
      reason: rejectedPets[0].reason,
      acceptedGems,
      acceptedPets,
      rejectedPets,
      totalValue: acceptedGems + acceptedPets.reduce((sum, p) => sum + p.value, 0),
    };
  }

  const totalValue = acceptedGems + acceptedPets.reduce((sum, p) => sum + p.value, 0);
  if (acceptedGems <= 0 && acceptedPets.length === 0) {
    return {
      ok: true,
      accepted: false,
      reason: 'Offer is empty (send Gems or Huge+ pets).',
      acceptedGems: 0,
      acceptedPets: [],
      rejectedPets: [],
      totalValue: 0,
    };
  }

  return {
    ok: true,
    accepted: true,
    acceptedGems,
    acceptedPets,
    rejectedPets: [],
    totalValue,
  };
}

export function processBotTradeEventServer(input: {
  stage: string;
  robloxId?: number;
  robloxUsername?: string;
  tradeId?: string;
  reason?: string;
  nowMs?: number;
}): { ok: boolean; error?: string } {
  const nowMs = Math.max(0, Math.round(input.nowMs ?? Date.now()));
  const stage = input.stage;
  if (
    stage !== 'accepted' &&
    stage !== 'validating' &&
    stage !== 'confirming' &&
    stage !== 'declined' &&
    stage !== 'timeout'
  ) {
    return { ok: false, error: 'Unsupported trade event stage.' };
  }
  const cleanUser = String(input.robloxUsername || '').trim().replace(/^@+/, '').slice(0, 32);
  if (!cleanUser && !(input.robloxId && input.robloxId > 0)) {
    return { ok: false, error: 'robloxUsername or robloxId is required.' };
  }

  recordAutoBotHeartbeatServer(nowMs);
  recordAutoBotTradeEventServer({
    stage,
    robloxId: input.robloxId,
    robloxUsername: cleanUser || `User${input.robloxId}`,
    tradeId: input.tradeId,
    reason: input.reason,
    nowMs,
  });

  if (stage === 'accepted') {
    appendAutoBotLogServer({
      action: 'trade_accepted',
      robloxUsername: cleanUser || `User${input.robloxId}`,
      summary: `Accepted trade with @${cleanUser || input.robloxId}`,
      tradeId: input.tradeId,
      createdAtMs: nowMs,
    });
  } else if (stage === 'declined' || stage === 'timeout') {
    appendAutoBotLogServer({
      action: stage === 'timeout' ? 'trade_timeout' : 'trade_declined',
      robloxUsername: cleanUser || `User${input.robloxId}`,
      summary: `${stage === 'timeout' ? 'Timed out' : 'Declined'} @${cleanUser || input.robloxId}: ${String(input.reason || 'Trade canceled').slice(0, 110)}`,
      tradeId: input.tradeId,
      createdAtMs: nowMs,
    });
  }

  return { ok: true };
}

export function processAutoDepositFromBotServer(input: AutoDepositBotInput): AutoDepositBotResult {
  const nowMs = Math.max(0, Math.round(input.nowMs ?? Date.now()));
  recordAutoBotHeartbeatServer(nowMs);
  const config = getAutoBotConfigServer(nowMs);
  if (!config.enabled || !config.autoApproveDeposits) {
    return {
      ok: false,
      status: 409,
      error: 'Auto-Deposit Bot is currently paused in the Owner Panel.',
    };
  }

  const externalId = String(input.externalId || '').trim().slice(0, 128);
  if (!externalId || externalId.length < 3) {
    return {
      ok: false,
      status: 400,
      error: 'externalId (unique PS99 trade ID) is required for idempotency.',
    };
  }

  const existingProcessed = getProcessedBotDepositServer(externalId);
  if (existingProcessed) {
    const existingTrade = getTradeTicket(existingProcessed.tradeId);
    const existingUser = findStoredUserByRobloxAccount(
      input.robloxId,
      input.robloxUsername
    );
    if (existingTrade && existingUser) {
      return {
        ok: true,
        idempotentReplay: true,
        trade: existingTrade,
        user: existingUser,
        creditedGems: 0,
        creditedPetsCount: 0,
        matchedPendingTrade: false,
      };
    }
  }

  const user = findStoredUserByRobloxAccount(input.robloxId, input.robloxUsername);
  if (!user) {
    return {
      ok: false,
      status: 404,
      error: `Player "${input.robloxUsername || input.robloxId || 'Unknown'}" must sign in to 99flip with Roblox first.`,
    };
  }

  const addedGems = Math.max(0, Math.round(Number(input.gemAmount) || 0));
  const resolvedPets = resolveBotIncomingPets(input.pets, input.catalog);
  if (addedGems <= 0 && resolvedPets.length === 0) {
    return {
      ok: false,
      status: 400,
      error: 'Deposit payload must contain Gems or at least 1 Pet.',
    };
  }

  const allTrades = listAllTicketTrades();
  const matchingPending = allTrades.find(
    (t) =>
      t.type === 'deposit' &&
      (t.status === 'pending' || t.status === 'in_trade') &&
      (t.uid === user.uid ||
        (user.robloxId > 0 && t.robloxId === user.robloxId) ||
        t.robloxUsername.trim().toLowerCase() === user.robloxUsername.trim().toLowerCase())
  );

  let trade: DiscordTicketTrade;
  let matchedPendingTrade = false;
  if (matchingPending) {
    matchedPendingTrade = true;
    matchingPending.items = resolvedPets;
    matchingPending.gemAmount = addedGems;
    matchingPending.note = `${matchingPending.note ? `${matchingPending.note} · ` : ''}Auto-Bot (trade:${externalId})`;
    matchingPending.updatedAtMs = nowMs;
    saveTradeTicket(matchingPending);
    trade = applyTradeStatusChange(matchingPending.id, 'completed', 'AutoBot', 'onsite') || matchingPending;
  } else {
    const newId = `tr-bot-${nowMs}-${crypto.randomBytes(3).toString('hex')}`;
    const created: DiscordTicketTrade = {
      id: newId,
      uid: user.uid,
      discordId: user.discordId || '',
      discordUsername: user.discordUsername || user.robloxUsername,
      robloxId: user.robloxId || Math.max(0, Math.round(Number(input.robloxId) || 0)),
      robloxUsername: user.robloxUsername || String(input.robloxUsername || 'Player'),
      type: 'deposit',
      note: `Auto-Bot Direct (trade:${externalId})`,
      items: resolvedPets,
      gemAmount: addedGems,
      status: 'pending',
      settledInFirebase: true,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    saveTradeTicket(created);
    trade = applyTradeStatusChange(newId, 'completed', 'AutoBot', 'onsite') || created;
  }

  markProcessedBotDepositServer({
    externalId,
    tradeId: trade.id,
    uid: user.uid,
    processedAtMs: nowMs,
  });

  const refreshedUser = findStoredUserByRobloxAccount(user.robloxId, user.robloxUsername) || user;
  const parts: string[] = [];
  if (resolvedPets.length > 0) parts.push(`${resolvedPets.length} pet(s)`);
  if (addedGems > 0) parts.push(`${addedGems.toLocaleString()} Gems`);

  recordAutoBotTradeEventServer({
    stage: 'credited',
    robloxId: refreshedUser.robloxId || input.robloxId,
    robloxUsername: refreshedUser.robloxUsername || String(input.robloxUsername || 'Player'),
    tradeId: trade.id,
    gemAmount: addedGems,
    petsCount: resolvedPets.length,
    newBalanceGems: refreshedUser.gems,
    reason: `Credited ${parts.join(' + ')} to your vault!`,
    nowMs,
  });

  appendAutoBotLogServer({
    action: 'auto_deposit',
    robloxUsername: refreshedUser.robloxUsername,
    summary: `Credited ${parts.join(' + ')} from @${refreshedUser.robloxUsername} (trade)`,
    tradeId: trade.id,
    externalId,
    createdAtMs: nowMs,
  });

  return {
    ok: true,
    idempotentReplay: false,
    trade,
    user: refreshedUser,
    creditedGems: addedGems,
    creditedPetsCount: resolvedPets.length,
    matchedPendingTrade,
  };
}

let cachedLuaTemplate: string | null = null;

function loadLuaBotTemplate(): string {
  if (cachedLuaTemplate) return cachedLuaTemplate;
  const candidates = [
    path.resolve(process.cwd(), 'scripts/ps99-auto-trade-bot.lua'),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        const content = fs.readFileSync(candidate, 'utf8');
        if (content.includes('API_BASE') && content.includes('BOT_SECRET')) {
          cachedLuaTemplate = content;
          return content;
        }
      }
    } catch {
      // ignore and fall through
    }
  }
  throw new Error('Could not load scripts/ps99-auto-trade-bot.lua template.');
}

export function buildPs99LuauAutoBotScript(params: {
  apiBaseUrl: string;
  botSecret: string;
  holderRobloxUsername: string;
  idleOfferTimeoutSec?: number;
  confirmTimeoutSec?: number;
  maxTradeDurationSec?: number;
}): string {
  const cleanBase = String(params.apiBaseUrl || 'https://your-site-url.com').replace(/\/+$/, '');
  const cleanSecret = String(params.botSecret || 'PASTE_YOUR_BOT_SECRET_HERE').replace(/"/g, '\\"');
  const cleanHolder = String(params.holderRobloxUsername || 'littlechimp_og').replace(/"/g, '\\"');
  const idleSec = Math.min(180, Math.max(15, Math.round(Number(params.idleOfferTimeoutSec) || 45)));
  const confirmSec = Math.min(120, Math.max(15, Math.round(Number(params.confirmTimeoutSec) || 30)));
  const maxSec = Math.min(300, Math.max(45, Math.round(Number(params.maxTradeDurationSec) || 120)));

  return loadLuaBotTemplate()
    .replace('API_BASE = "https://YOUR_99FLIP_SITE_URL"', `API_BASE = "${cleanBase}"`)
    .replace('BOT_SECRET = "PASTE_YOUR_BOT_SECRET_FROM_OWNER_PANEL"', `BOT_SECRET = "${cleanSecret}"`)
    .replace('HOLDER_USERNAME = "littlechimp_og"', `HOLDER_USERNAME = "${cleanHolder}"`)
    .replace('IDLE_OFFER_TIMEOUT_SECONDS = 45', `IDLE_OFFER_TIMEOUT_SECONDS = ${idleSec}`)
    .replace('CONFIRM_TIMEOUT_SECONDS = 30', `CONFIRM_TIMEOUT_SECONDS = ${confirmSec}`)
    .replace('MAX_TRADE_DURATION_SECONDS = 120', `MAX_TRADE_DURATION_SECONDS = ${maxSec}`);
}
