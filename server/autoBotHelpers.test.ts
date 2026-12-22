import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, it } from 'node:test';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), '99flip-autobot-test-'));
process.env['PS99_DATA_DIR'] = tempDir;

import {
  buildPs99LuauAutoBotScript,
  processAutoDepositFromBotServer,
  processBotTradeEventServer,
  resolveBotIncomingPets,
  validateBotOfferServer,
} from './autoBotHelpers.ts';
import {
  consumeAutoBotPresenceTransitionServer,
  consumePendingAutoBotCommandServer,
  findStoredUserByRobloxAccount,
  findStoredUserByUid,
  getAutoBotConfigServer,
  getEffectiveAutoBotSecretServer,
  getLatestBotTradeEventForUserServer,
  getPublicAutoBotStatusServer,
  listAutoBotLogsServer,
  queueAutoBotCommandServer,
  recordAutoBotHeartbeatServer,
  resetDiscordStoreForTests,
  rotateAutoBotSecretServer,
  saveTradeTicket,
  setAutoBotOfflineServer,
  updateAutoBotConfigServer,
  upsertRobloxProfile,
  verifyAutoBotSecretServer,
} from './discordStore.ts';
import type { Ps99RapPet } from './ps99Catalog.ts';

describe('autoBotHelpers & Trade-Only Auto-Deposit Bot', () => {
  beforeEach(() => {
    resetDiscordStoreForTests();
  });

  it('auto-credits gems and Huge+ pets onsite idempotently and sets live credited event', () => {
    const player = upsertRobloxProfile(123456, {
      robloxUsername: 'AutoDepPlayer',
      gems: 500_000,
      isVerified: true,
    });
    const uid = player.canonicalUid!;

    saveTradeTicket({
      id: 'tr-pending-1',
      uid,
      discordId: '',
      discordUsername: 'AutoDepPlayer',
      robloxId: 123456,
      robloxUsername: 'AutoDepPlayer',
      type: 'deposit',
      items: [],
      gemAmount: 1_000_000,
      status: 'pending',
      settledInFirebase: true,
      createdAtMs: 1_750_000_000_000,
      updatedAtMs: 1_750_000_000_000,
    });

    const catalog: Ps99RapPet[] = [
      {
        id: 'huge-happy-rock',
        name: 'Huge Happy Rock',
        rarity: 'Huge',
        value: 80_000_000,
        variant: 'Normal',
        imageUrl: '/api/ps99/image/123',
      },
    ];

    const first = processAutoDepositFromBotServer({
      externalId: 'trade_abc_1',
      robloxId: 123456,
      robloxUsername: 'AutoDepPlayer',
      gemAmount: 25_000_000,
      pets: [{ name: 'Huge Happy Rock', variant: 'Normal' }],
      source: 'trade',
      catalog,
      nowMs: 1_750_000_001_000,
    });
    assert.equal(first.ok, true);
    if (!first.ok) return;
    assert.equal(first.idempotentReplay, false);
    assert.equal(first.creditedGems, 25_000_000);
    assert.equal(first.creditedPetsCount, 1);
    assert.equal(first.matchedPendingTrade, true);
    assert.equal(first.user.gems, 25_500_000);
    assert.equal(first.user.inventory.length, 1);

    const liveEvent = getLatestBotTradeEventForUserServer(
      123456,
      'AutoDepPlayer',
      60_000,
      1_750_000_002_000
    );
    assert.equal(liveEvent?.stage, 'credited');
    assert.equal(liveEvent?.newBalanceGems, 25_500_000);

    // Replay with same externalId must NOT double-credit
    const replay = processAutoDepositFromBotServer({
      externalId: 'trade_abc_1',
      robloxId: 123456,
      robloxUsername: 'AutoDepPlayer',
      gemAmount: 25_000_000,
      pets: [{ name: 'Huge Happy Rock', variant: 'Normal' }],
      source: 'trade',
      catalog,
      nowMs: 1_750_000_003_000,
    });
    assert.equal(replay.ok, true);
    if (!replay.ok) return;
    assert.equal(replay.idempotentReplay, true);
    const finalUser = findStoredUserByUid(uid)!;
    assert.equal(finalUser.gems, 25_500_000);
    assert.equal(finalUser.inventory.length, 1);
  });

  it('tracks live trade events (accept, validating, timeout, decline) and clears busy state', () => {
    const now = 1_750_000_100_000;
    recordAutoBotHeartbeatServer(now, {
      placeId: 15502339080,
      jobId: '11111111-2222-3333-4444-555555555555',
      playerCount: 14,
      maxPlayers: 20,
    });

    const acc = processBotTradeEventServer({
      stage: 'accepted',
      robloxId: 777111,
      robloxUsername: 'SlowTrader',
      tradeId: 'tr-slow-1',
      reason: 'Add Huge+ pets or Gems and click Ready.',
      nowMs: now + 1000,
    });
    assert.equal(acc.ok, true);
    assert.equal(getAutoBotConfigServer(now + 1000).activeTradeWith, 'SlowTrader');
    assert.equal(getAutoBotConfigServer(now + 1000).activeTradeStage, 'negotiating');

    const to = processBotTradeEventServer({
      stage: 'timeout',
      robloxId: 777111,
      robloxUsername: 'SlowTrader',
      tradeId: 'tr-slow-1',
      reason: 'Declined: no offer readied within 45s.',
      nowMs: now + 46_000,
    });
    assert.equal(to.ok, true);
    const ev = getLatestBotTradeEventForUserServer(777111, 'SlowTrader', 60_000, now + 47_000);
    assert.equal(ev?.stage, 'timeout');
    assert.match(ev?.reason || '', /45s/);
    assert.equal(getAutoBotConfigServer(now + 47_000).activeTradeWith, null);
    assert.equal(getAutoBotConfigServer(now + 47_000).activeTradeStage, 'idle');
    assert.ok(listAutoBotLogsServer().some((l) => l.action === 'trade_timeout'));
  });

  it('generates clean v3.0 Trade-Only Solara script without Mailbox, Auto-Withdraw, or Library requires', () => {
    const initialSecret = getEffectiveAutoBotSecretServer();
    assert.ok(initialSecret.startsWith('99flip_bot_'));
    assert.equal(verifyAutoBotSecretServer(initialSecret), true);
    assert.equal(verifyAutoBotSecretServer('wrong-secret'), false);

    const rotated = rotateAutoBotSecretServer();
    assert.notEqual(rotated.secret, initialSecret);
    assert.equal(verifyAutoBotSecretServer(rotated.secret), true);

    const updated = updateAutoBotConfigServer({
      idleOfferTimeoutSec: 55,
      confirmTimeoutSec: 25,
      maxTradeDurationSec: 150,
    });
    assert.equal(updated.idleOfferTimeoutSec, 55);
    assert.equal(updated.confirmTimeoutSec, 25);
    assert.equal(updated.maxTradeDurationSec, 150);

    // Clamp bounds
    const clamped = updateAutoBotConfigServer({
      idleOfferTimeoutSec: 2,
      confirmTimeoutSec: 999,
      maxTradeDurationSec: 10,
    });
    assert.equal(clamped.idleOfferTimeoutSec, 15);
    assert.equal(clamped.confirmTimeoutSec, 120);
    assert.equal(clamped.maxTradeDurationSec, 45);

    const script = buildPs99LuauAutoBotScript({
      apiBaseUrl: 'https://99flip.gg/',
      botSecret: rotated.secret,
      holderRobloxUsername: 'littlechimp_og',
      idleOfferTimeoutSec: 55,
      confirmTimeoutSec: 25,
      maxTradeDurationSec: 150,
    });

    assert.ok(script.includes('API_BASE = "https://99flip.gg"'));
    assert.ok(script.includes(`BOT_SECRET = "${rotated.secret}"`));
    assert.ok(script.includes('IDLE_OFFER_TIMEOUT_SECONDS = 55'));
    assert.ok(script.includes('CONFIRM_TIMEOUT_SECONDS = 25'));
    assert.ok(script.includes('MAX_TRADE_DURATION_SECONDS = 150'));
    assert.ok(script.includes('ALLOW_OPTIONAL_MODULE_REQUIRES = false'));
    assert.ok(script.includes('ALLOW_SET_THREAD_IDENTITY = false'));
    assert.ok(script.includes('ALLOW_GUI_FALLBACK_SCAN = false'));
    assert.ok(script.includes('ULTRA_POTATO_MODE = false'));
    assert.ok(script.includes('DISABLE_3D_RENDERING = false'));
    assert.ok(script.includes('TARGET_FPS_CAP = 0'));
    assert.ok(script.includes('LocalPlayer.OnTeleport'));
    assert.ok(script.includes('game:IsLoaded()'));
    assert.ok(script.includes('AUTO_REJOIN_ON_DISCONNECT = true'));
    assert.ok(script.includes('AUTO_REEXECUTE_ON_TELEPORT = true'));
    assert.ok(script.includes('queue_on_teleport'));
    assert.ok(script.includes('/api/bot/script-raw'));
    assert.ok(script.includes('games.roblox.com/v1/games/'));
    assert.ok(script.includes('GuiService.ErrorMessageChanged'));
    assert.ok(script.includes('TeleportService:TeleportToPlaceInstance'));
    assert.ok(script.includes('_G.__99flipRejoin'));
    assert.ok(script.includes('_G.__99flipServerHop'));
    assert.ok(script.includes('_G.__99flipMoveToTradingPlaza'));

    // Exact PS99 spaced remote names MUST be prioritized
    assert.ok(script.includes('"Trading: Set Item"'));
    assert.ok(script.includes('"Trading: Set Ready"'));
    assert.ok(script.includes('"Trading: Set Confirmed"'));
    assert.ok(script.includes('"Trading: Executing"'));
    assert.ok(script.includes('"Trading: Destroyed"'));
    assert.ok(script.includes('"Trading: Request"'));
    assert.ok(script.includes('/api/bot/trade-event'));
    assert.ok(script.includes('/api/bot/auto-deposit'));
    assert.ok(script.includes('/api/bot/validate-offer'));
    assert.ok(script.includes('/api/bot/offline'));

    // Removed legacy mailbox & auto-withdrawal calls MUST be gone (prevents "Bad mail man!!")
    assert.ok(!script.includes('Mailbox: Send'));
    assert.ok(!script.includes('Mailbox: Claim'));
    assert.ok(!script.includes('Mailbox: Get'));
    assert.ok(!script.includes('/api/bot/withdrawals'));
    assert.ok(!script.includes('AUTO_WITHDRAW_ENABLED'));
    assert.ok(!script.includes('discord.com/api/webhooks'));
  });

  it('tracks live server links, zone names, population, server hops, and blocks displayName spoofing', () => {
    assert.equal(getAutoBotConfigServer().effectiveMode, 'manual');

    upsertRobloxProfile(888888, {
      robloxUsername: 'RealUsername88',
      displayName: 'SpoofedTarget',
      gems: 0,
      isVerified: true,
    });
    assert.equal(findStoredUserByRobloxAccount(0, 'SpoofedTarget'), null);
    assert.equal(findStoredUserByRobloxAccount(0, 'realusername88')?.robloxId, 888888);

    const now = Date.now();
    const online = recordAutoBotHeartbeatServer(now, {
      placeId: 8737899170,
      jobId: 'abc12345-6789-0000-1111-222233334444',
      playerCount: 12,
      maxPlayers: 20,
      tradeQueueCount: 2,
    });
    assert.equal(online.isOnline, true);
    assert.equal(online.effectiveMode, 'auto');
    assert.equal(online.activeZoneName, 'Spawn World');
    assert.equal(online.activePlayerCount, 12);
    assert.equal(online.activeMaxPlayers, 20);
    assert.equal(online.tradeQueueCount, 2);
    assert.ok(online.activeJoinUrl?.includes('placeId=8737899170'));
    assert.ok(online.activeJoinUrl?.includes('gameInstanceId=abc12345-6789-0000-1111-222233334444'));
    assert.ok(online.activeDeepLinkUrl?.startsWith('roblox://experiences/start?'));

    // Server hop to Trading Plaza logs server_changed and updates join URL
    const hopped = recordAutoBotHeartbeatServer(now + 5_000, {
      placeId: 15502339080,
      jobId: '99999999-8888-7777-6666-555555555555',
      playerCount: 18,
      maxPlayers: 24,
    });
    assert.equal(hopped.activeZoneName, 'Trading Plaza');
    assert.ok(hopped.activeJoinUrl?.includes('placeId=15502339080'));
    assert.ok(listAutoBotLogsServer().some((l) => l.action === 'server_changed'));

    const pub = getPublicAutoBotStatusServer(now + 5_000);
    assert.equal(pub.mode, 'auto');
    assert.equal(pub.activeZoneName, 'Trading Plaza');
    assert.equal(consumeAutoBotPresenceTransitionServer(now + 5_000), 'online');
    assert.equal(consumeAutoBotPresenceTransitionServer(now + 5_000), null);

    // Expired heartbeat (>45s) flips back to manual and clears server info
    const expired = getAutoBotConfigServer(now + 60_000);
    assert.equal(expired.isOnline, false);
    assert.equal(expired.effectiveMode, 'manual');
    assert.equal(expired.activeJoinUrl, null);
    assert.equal(expired.activeZoneName, null);
    assert.equal(consumeAutoBotPresenceTransitionServer(now + 60_000), 'offline');

    // Clean stop flips immediately to manual
    recordAutoBotHeartbeatServer(now, {
      placeId: 8737899170,
      jobId: 'abc12345-6789-0000-1111-222233334444',
    });
    const offline = setAutoBotOfflineServer();
    assert.equal(offline.isOnline, false);
    assert.equal(offline.effectiveMode, 'manual');
    assert.equal(offline.activeJobId, null);
  });

  it('validates Huge+/Gems offers and resolves reversed variant ordering', () => {
    const catalog: Ps99RapPet[] = [
      {
        id: 'huge-cat',
        name: 'Huge Cat',
        rarity: 'Huge',
        value: 500_000_000,
        variant: 'Normal',
        imageUrl: '/api/ps99/image/1',
      },
      {
        id: 'exclusive-dog',
        name: 'Exclusive Dog',
        rarity: 'Exclusive',
        value: 2_000_000,
        variant: 'Normal',
        imageUrl: '/api/ps99/image/2',
      },
      {
        id: 'shiny-golden-huge-cat',
        name: 'Shiny Golden Huge Cat',
        rarity: 'Huge',
        value: 2_500_000_000,
        variant: 'Shiny Golden',
        imageUrl: '/api/ps99/image/99',
      },
    ];
    assert.equal(
      validateBotOfferServer({ gemAmount: 0, pets: [{ name: 'Huge Cat' }], catalog }).accepted,
      true
    );
    assert.equal(
      validateBotOfferServer({ gemAmount: 0, pets: [{ name: 'Exclusive Dog' }], catalog }).accepted,
      false
    );
    assert.equal(
      validateBotOfferServer({
        gemAmount: 50_000_000,
        pets: [{ name: 'Huge Cat' }, { name: 'Exclusive Dog' }],
        catalog,
      }).accepted,
      false
    );
    assert.equal(
      validateBotOfferServer({ gemAmount: 10_000_000, pets: [], catalog }).accepted,
      true
    );
    const resolvedRev = resolveBotIncomingPets(
      [{ name: 'Huge Cat', variant: 'Golden Shiny' }],
      catalog
    );
    assert.equal(resolvedRev[0].value, 2_500_000_000);
    assert.equal(resolvedRev[0].name, 'Shiny Golden Huge Cat');
  });

  it('queues and consumes remote Auto-Bot rejoin and server-hop commands safely', () => {
    assert.equal(queueAutoBotCommandServer('invalid_cmd'), null);

    const queued = queueAutoBotCommandServer('move_trading_plaza', 1_750_000_500_000);
    assert.ok(queued);
    assert.equal(queued.command, 'move_trading_plaza');
    assert.equal(queued.targetPlaceId, 15502339080);
    assert.equal(getAutoBotConfigServer(1_750_000_501_000).pendingCommand?.command, 'move_trading_plaza');
    assert.ok(listAutoBotLogsServer().some((l) => l.action === 'command_queued'));

    // Consuming clears pending command immediately so bot runs it once
    const consumed = consumePendingAutoBotCommandServer(1_750_000_502_000);
    assert.equal(consumed?.id, queued.id);
    assert.equal(consumePendingAutoBotCommandServer(1_750_000_503_000), null);
    assert.equal(getAutoBotConfigServer(1_750_000_503_000).pendingCommand, null);

    // Expired command (>2 min) is dropped cleanly
    queueAutoBotCommandServer('rejoin', 1_750_000_600_000);
    assert.equal(consumePendingAutoBotCommandServer(1_750_000_750_000), null);
  });
});
