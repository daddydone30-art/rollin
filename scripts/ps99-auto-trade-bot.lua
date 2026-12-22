--[[
  99flip PS99 Auto-Deposit Trade Bot — SOLARA DIRECT-REMOTE EDITION v3.1
  ---------------------------------------------------------------------
  Execute this script while logged into your Holder Roblox account (@littlechimp_og) inside PS99.

  What's fixed & built in v3.1:
  - REMOVED Mail Deposit & Auto-Withdrawal completely (fixes "Bad mail man!!" permanently).
  - ZERO require(Library.*) calls by default (fixes "Cannot require a RobloxScript module
    from a non RobloxScript context" errors and keeps Solara thread identity intact).
  - CRASH-SAFE Solara defaults (no Workspace:GetDescendants, no Set3dRenderingEnabled(false),
    no setfpscap(5), no setthreadidentity(8), no idle PlayerGui scans, waits for game:IsLoaded()).
  - AUTO-REJOIN on disconnect/kick/error prompt + AUTO RE-EXECUTE via queue_on_teleport
    (pulls latest script from /api/bot/script-raw with x-bot-secret header after load settle).
  - SERVER HOP & WORLD MOVE both locally and remotely from the Owner Panel:
      * _G.__99flipRejoin()                 -- Rejoin current server (or place)
      * _G.__99flipServerHop(placeId?)      -- Hop to another open PS99 server
      * _G.__99flipMoveToTradingPlaza()     -- Move to Trading Plaza (15502339080)
      * _G.__99flipMoveToProPlaza()         -- Move to Pro Trading Plaza (15588442388)
      * _G.__99flipMoveToSpawn()            -- Move to Spawn World (8737899170)
  - EXACT PS99 spaced remote names ("Trading: Set Item", "Trading: Set Ready",
    "Trading: Set Confirmed", "Trading: Executing", "Trading: Destroyed", "Trading: Request")
    with automatic fallback aliases for non-spaced names.
  - Real-time Live Server Heartbeat every 10s + dynamic Owner Panel timeouts (45s/30s/120s).
  - Single-trade lock + FIFO request queue + idempotent onsite crediting + live trade events.

  Clean stop anytime:   _G.__99flipStopAutoBot()
  Toggle 3D render:     _G.__99flipSet3DRender(true) / _G.__99flipSet3DRender(false)
]]

if _G.__99flipAutoBotRunning then
    print("[99flip AutoBot] Restarting existing instance...")
    _G.__99flipAutoBotRunning = false
    task.wait(1)
end
_G.__99flipAutoBotRunning = true

if type(_G.__99flipConns) == "table" then
    for _, c in ipairs(_G.__99flipConns) do
        pcall(function() c:Disconnect() end)
    end
end
_G.__99flipConns = {}

local function trackConn(conn)
    if conn then table.insert(_G.__99flipConns, conn) end
    return conn
end

local CONFIG = {
    API_BASE = "https://YOUR_99FLIP_SITE_URL",
    BOT_SECRET = "PASTE_YOUR_BOT_SECRET_FROM_OWNER_PANEL",
    HOLDER_USERNAME = "littlechimp_og",

    -- Feature toggles (Trade Auto-Deposit ONLY — Mail & Auto-Withdraw removed!)
    AUTO_DEPOSIT_ENABLED = true,
    AUTO_TRADE_ENABLED = true,
    ALLOW_OPTIONAL_MODULE_REQUIRES = false, -- Keep false on Solara to avoid RobloxScript context errors!
    ALLOW_SET_THREAD_IDENTITY = false,      -- Keep false on Solara (repeated setthreadidentity crashes after teleport!)
    ALLOW_GUI_FALLBACK_SCAN = false,        -- Keep false on Solara (PlayerGui:GetDescendants + firesignal can crash or click random popups!)
    WAIT_FOR_GAME_LOADED = true,
    POST_LOAD_SETTLE_SECONDS = 2,

    -- Live-synced trade timeout & auto-decline rules (overridden by Owner Panel heartbeat)
    IDLE_OFFER_TIMEOUT_SECONDS = 45,
    CONFIRM_TIMEOUT_SECONDS = 30,
    MAX_TRADE_DURATION_SECONDS = 120,

    -- Performance toggles (SAFE DEFAULTS OFF — enabling aggressively during teleport can crash Solara/Roblox!)
    ULTRA_POTATO_MODE = false,
    DISABLE_3D_RENDERING = false,
    TARGET_FPS_CAP = 0,
    MUTE_AUDIO = false,
    ANTI_AFK_ENABLED = true,

    -- Loop timings
    ACTIVE_POLL_SECONDS = 1,
    IDLE_POLL_SECONDS = 2,
    HEARTBEAT_INTERVAL_SECONDS = 10,
    RETRY_DEPOSIT_SECONDS = 10,
    MAX_SEEN_CACHE = 500,
    SEND_TRADE_MESSAGES = true,

    -- Auto-Rejoin, Server Hop & Auto Re-Execute after teleport
    AUTO_REJOIN_ON_DISCONNECT = true,
    AUTO_REEXECUTE_ON_TELEPORT = true,
    REJOIN_DELAY_SECONDS = 5,
    REEXECUTE_WAIT_SECONDS = 4,
}

local Players = game:GetService("Players")
local HttpService = game:GetService("HttpService")
local ReplicatedStorage = game:GetService("ReplicatedStorage")
local RunService = game:GetService("RunService")
local Lighting = game:GetService("Lighting")
local Workspace = game:GetService("Workspace")
local SoundService = game:GetService("SoundService")
local VirtualUser = game:GetService("VirtualUser")
local TeleportService = game:GetService("TeleportService")
local GuiService = game:GetService("GuiService")
local CoreGui = game:GetService("CoreGui")

local PS99_PLACES = {
    SPAWN = 8737899170,
    TRADING_PLAZA = 15502339080,
    PRO_TRADING_PLAZA = 15588442388,
}

local LocalPlayer = Players.LocalPlayer or Players.PlayerAdded:Wait()

if CONFIG.WAIT_FOR_GAME_LOADED then
    if not game:IsLoaded() then
        print("[99flip AutoBot] Waiting for Roblox server to finish loading...")
        pcall(function() game.Loaded:Wait() end)
    end
    if CONFIG.POST_LOAD_SETTLE_SECONDS and CONFIG.POST_LOAD_SETTLE_SECONDS > 0 then
        task.wait(CONFIG.POST_LOAD_SETTLE_SECONDS)
    end
end

local teleportedAway = false
local renderingDisabledByBot = false
local reexecuteQueued = false
local pendingRemoteCommand = nil
local isRejoining = false

local function getQueueOnTeleportFn()
    local fn = nil
    pcall(function()
        fn = queue_on_teleport
            or queueonteleport
            or (syn and syn.queue_on_teleport)
            or (fluxus and fluxus.queue_on_teleport)
    end)
    if type(fn) == "function" then return fn end
    return nil
end

local function queueAutoReexecute()
    if not CONFIG.AUTO_REEXECUTE_ON_TELEPORT or reexecuteQueued then return false end
    local qFn = getQueueOnTeleportFn()
    if not qFn then
        warn("[99flip AutoBot] Executor does not expose queue_on_teleport — re-run the script manually after teleporting.")
        return false
    end
    local cleanBase = CONFIG.API_BASE:gsub("/+$", "")
    local waitSec = math.max(2, tonumber(CONFIG.REEXECUTE_WAIT_SECONDS) or 4)
    local bootstrap = string.format([[
if not game:IsLoaded() then pcall(function() game.Loaded:Wait() end) end
task.wait(%d)
local _req = request or http_request or (http and http.request) or (syn and syn.request) or (fluxus and fluxus.request)
if type(_req) ~= "function" then
    warn("[99flip AutoBot] Auto re-execute skipped: no HTTP request function available.")
    return
end
local ok, res = pcall(function()
    return _req({
        Url = %q .. "/api/bot/script-raw",
        Method = "GET",
        Headers = {
            ["x-bot-secret"] = %q,
            ["User-Agent"] = "99flip-AutoBot/3.1",
        },
    })
end)
if ok and type(res) == "table" and (tonumber(res.StatusCode or res.Status or 0) == 200) and type(res.Body) == "string" and #res.Body > 100 then
    local chunk, compileErr = loadstring(res.Body)
    if type(chunk) == "function" then
        task.spawn(chunk)
    else
        warn("[99flip AutoBot] Auto re-execute compile error: " .. tostring(compileErr))
    end
else
    warn("[99flip AutoBot] Auto re-execute failed (HTTP " .. tostring(type(res) == "table" and (res.StatusCode or res.Status) or "err") .. ")")
end
]], waitSec, cleanBase, CONFIG.BOT_SECRET)

    local ok, err = pcall(qFn, bootstrap)
    if ok then
        reexecuteQueued = true
        print("[99flip AutoBot] Auto re-execute queued via queue_on_teleport!")
        return true
    end
    warn("[99flip AutoBot] Failed to queue auto re-execute: " .. tostring(err))
    return false
end

if CONFIG.AUTO_REEXECUTE_ON_TELEPORT then
    if getQueueOnTeleportFn() then
        print("[99flip AutoBot v3.1] Auto re-execute supported (queue_on_teleport ready).")
    else
        warn("[99flip AutoBot v3.1] Notice: queue_on_teleport not found in this executor build.")
    end
end

-- Cleanly queue re-execute & disconnect listeners before Roblox teleports to another server
pcall(function()
    trackConn(LocalPlayer.OnTeleport:Connect(function()
        pcall(queueAutoReexecute)
        teleportedAway = true
        _G.__99flipAutoBotRunning = false
        if type(_G.__99flipConns) == "table" then
            for _, c in ipairs(_G.__99flipConns) do
                pcall(function() c:Disconnect() end)
            end
            _G.__99flipConns = {}
        end
    end))
end)

-- ---------------------------------------------------------------------------
-- 1) SOLARA-SAFE ISOLATED HTTP WORKER (created BEFORE touching game remotes)
-- ---------------------------------------------------------------------------
local function boostThreadIdentity()
    if not CONFIG.ALLOW_SET_THREAD_IDENTITY then return end
    local setId = nil
    pcall(function()
        setId = setthreadidentity or setidentity or set_thread_identity or (syn and syn.set_thread_identity)
    end)
    if type(setId) == "function" then
        pcall(setId, 8)
    end
end

local function readThreadIdentity()
    local getId = nil
    pcall(function()
        getId = getthreadidentity or getidentity or get_thread_identity or (syn and syn.get_thread_identity)
    end)
    if type(getId) == "function" then
        local ok, id = pcall(getId)
        if ok then return tostring(id) end
    end
    return "?"
end

local httpBackends = {}
local function addHttpBackend(label, fn)
    if type(fn) == "function" then
        table.insert(httpBackends, { label = label, fn = fn })
    end
end
pcall(function() addHttpBackend("request", request) end)
pcall(function() addHttpBackend("http_request", http_request) end)
pcall(function() addHttpBackend("http.request", http and http.request) end)
pcall(function() addHttpBackend("syn.request", syn and syn.request) end)
pcall(function() addHttpBackend("fluxus.request", fluxus and fluxus.request) end)

if #httpBackends == 0 then
    error("[99flip AutoBot] Your executor does not expose request / http_request.")
end

local httpQueue = {}
local httpQueueCounter = 0
local httpResults = {}

task.spawn(function()
    boostThreadIdentity()
    while _G.__99flipAutoBotRunning do
        local job = table.remove(httpQueue, 1)
        if job then
            boostThreadIdentity()
            local ok, res = false, "no http backend"
            for _, backend in ipairs(httpBackends) do
                ok, res = pcall(function()
                    return backend.fn(job.payload)
                end)
                if ok and type(res) == "table" then
                    break
                end
                local errStr = string.lower(tostring(res))
                if not string.find(errStr, "capability") and not string.find(errStr, "httpservice") then
                    break
                end
            end
            httpResults[job.id] = { ok = ok, res = res }
        else
            task.wait(0.05)
        end
    end
end)

local lastCapabilityWarnAt = 0

local function apiCall(method, path, bodyTable)
    local url = CONFIG.API_BASE:gsub("/+$", "") .. path
    local payload = {
        Url = url,
        Method = method,
        Headers = {
            ["Content-Type"] = "application/json",
            ["x-bot-secret"] = CONFIG.BOT_SECRET,
            ["User-Agent"] = "99flip-AutoBot/3.0",
        },
    }
    if bodyTable ~= nil then
        payload.Body = HttpService:JSONEncode(bodyTable)
    end

    httpQueueCounter += 1
    local reqId = httpQueueCounter
    table.insert(httpQueue, { id = reqId, payload = payload })

    local deadline = os.clock() + 18
    local entry = nil
    while _G.__99flipAutoBotRunning and os.clock() < deadline do
        entry = httpResults[reqId]
        if entry then
            httpResults[reqId] = nil
            break
        end
        task.wait(0.05)
    end

    local ok = entry and entry.ok or false
    local res = entry and entry.res or "HTTP worker timed out"
    if not ok or type(res) ~= "table" then
        local errStr = tostring(res)
        if string.find(string.lower(errStr), "capability") then
            if os.clock() - lastCapabilityWarnAt > 20 then
                lastCapabilityWarnAt = os.clock()
                warn(string.format("[99flip AutoBot] HTTP capability error (id=%s) on %s %s: %s", readThreadIdentity(), method, path, errStr))
            end
        else
            warn(string.format("[99flip AutoBot] HTTP failed (%s %s): %s", method, path, errStr))
        end
        return false, 0, { error = errStr }
    end

    local status = tonumber(res.StatusCode or res.Status or res.status_code) or 0
    local bodyStr = type(res.Body) == "string" and res.Body or ""
    local decoded = nil
    if #bodyStr > 0 then
        pcall(function() decoded = HttpService:JSONDecode(bodyStr) end)
    end
    local success = (status >= 200 and status < 300) or (status == 0 and res.Success == true)
    if not success and path == "/api/bot/heartbeat" then
        local preview = string.sub(bodyStr:gsub("[%r%n]+", " "), 1, 140)
        if string.find(string.lower(preview), "<!doctype html") or string.find(string.lower(preview), "<html") then
            warn(string.format("[99flip AutoBot] Heartbeat blocked (HTTP %d): %s returned HTML instead of JSON. Copy the script from your PUBLIC site URL!", status, CONFIG.API_BASE))
        else
            warn(string.format("[99flip AutoBot] Heartbeat rejected (HTTP %d) -> %s", status, preview ~= "" and preview or "empty response"))
        end
    end
    return success, status, decoded
end

-- Forward-declared live state for heartbeat reporting
local currentTradeSession = nil
local tradeRequestQueue = {}
local lastReportedJobId = ""

local function applyServerRuntimeConfig(cfg)
    if type(cfg) ~= "table" then return end
    if type(cfg.enabled) == "boolean" and type(cfg.autoApproveDeposits) == "boolean" then
        CONFIG.AUTO_TRADE_ENABLED = (cfg.enabled and cfg.autoApproveDeposits)
    end
    local idleSec = tonumber(cfg.idleOfferTimeoutSec)
    if idleSec and idleSec >= 15 and idleSec <= 180 then
        CONFIG.IDLE_OFFER_TIMEOUT_SECONDS = math.floor(idleSec)
    end
    local confirmSec = tonumber(cfg.confirmTimeoutSec)
    if confirmSec and confirmSec >= 15 and confirmSec <= 120 then
        CONFIG.CONFIRM_TIMEOUT_SECONDS = math.floor(confirmSec)
    end
    local maxSec = tonumber(cfg.maxTradeDurationSec)
    if maxSec and maxSec >= 45 and maxSec <= 300 then
        CONFIG.MAX_TRADE_DURATION_SECONDS = math.floor(maxSec)
    end
end

local function sendHeartbeat(logOnOk)
    local jobId = tostring(game.JobId or "")
    local placeId = tonumber(game.PlaceId) or 0
    local playerCount = #Players:GetPlayers()
    local maxPlayers = tonumber(Players.MaxPlayers) or 0

    local activeWith = nil
    local activeStage = "idle"
    if currentTradeSession and currentTradeSession.otherPlayer then
        activeWith = currentTradeSession.otherPlayer.Name
        activeStage = currentTradeSession.stage or "negotiating"
    end

    local ok, status, resp = apiCall("POST", "/api/bot/heartbeat", {
        holderUsername = LocalPlayer.Name,
        placeId = placeId,
        jobId = jobId,
        playerCount = playerCount,
        maxPlayers = maxPlayers,
        activeTradeWith = activeWith,
        activeTradeStage = activeStage,
        tradeQueueCount = #tradeRequestQueue,
    })

    if ok then
        lastReportedJobId = jobId
        if type(resp) == "table" and type(resp.config) == "table" then
            applyServerRuntimeConfig(resp.config)
        end
        if type(resp) == "table" and type(resp.pendingCommand) == "table" and resp.pendingCommand.command then
            pendingRemoteCommand = resp.pendingCommand
            print("[99flip AutoBot] Received remote command from Owner Panel: " .. tostring(resp.pendingCommand.command))
        end
        if logOnOk then
            print(string.format(
                "[99flip AutoBot] Heartbeat OK (HTTP %d) — ONLINE as @%s | PlaceId=%d | JobId=%s | Players=%d/%d | Timeouts=%ds/%ds/%ds",
                status, LocalPlayer.Name, placeId, (jobId ~= "" and string.sub(jobId, 1, 8) or "none"),
                playerCount, maxPlayers,
                CONFIG.IDLE_OFFER_TIMEOUT_SECONDS, CONFIG.CONFIRM_TIMEOUT_SECONDS, CONFIG.MAX_TRADE_DURATION_SECONDS
            ))
        end
    end
    return ok, status, resp
end

local function reportTradeEvent(stage, robloxId, robloxUsername, tradeId, reason, extra)
    task.spawn(function()
        local body = {
            stage = stage,
            robloxId = tonumber(robloxId) or 0,
            robloxUsername = tostring(robloxUsername or ""),
            tradeId = tostring(tradeId or ""),
            reason = reason and tostring(reason) or nil,
        }
        if type(extra) == "table" then
            for k, v in pairs(extra) do body[k] = v end
        end
        apiCall("POST", "/api/bot/trade-event", body)
    end)
end

-- Heartbeat FIRST so the site flips ONLINE immediately with the true server!
print(string.format("[99flip AutoBot v3.0] Connecting to %s as @%s (PlaceId=%s, JobId=%s)...", CONFIG.API_BASE, LocalPlayer.Name, tostring(game.PlaceId), tostring(game.JobId)))
sendHeartbeat(true)

-- Unconditional heartbeat loop so live server/players/timeouts stay accurate forever
task.spawn(function()
    while _G.__99flipAutoBotRunning do
        task.wait(CONFIG.HEARTBEAT_INTERVAL_SECONDS)
        if not _G.__99flipAutoBotRunning then break end
        pcall(sendHeartbeat, false)
    end
end)

-- ---------------------------------------------------------------------------
-- 2) 3D RENDER TOGGLE, POTATO MODE & ANTI-AFK
-- ---------------------------------------------------------------------------
_G.__99flipSet3DRender = function(enabled)
    local flag = (enabled == true)
    renderingDisabledByBot = not flag
    pcall(function() RunService:Set3dRenderingEnabled(flag) end)
end

task.spawn(function()
    if type(setfpscap) == "function" and CONFIG.TARGET_FPS_CAP and CONFIG.TARGET_FPS_CAP > 0 then
        pcall(setfpscap, CONFIG.TARGET_FPS_CAP)
    end
    if CONFIG.MUTE_AUDIO then
        pcall(function() UserSettings():GetService("UserGameSettings").MasterVolume = 0 end)
    end
    if CONFIG.DISABLE_3D_RENDERING then
        _G.__99flipSet3DRender(false)
    end
    if not CONFIG.ULTRA_POTATO_MODE then return end
    pcall(function()
        settings().Rendering.QualityLevel = Enum.QualityLevel.Level01
        settings().Rendering.MeshPartDetailLevel = Enum.MeshPartDetailLevel.Level04
    end)
    pcall(function()
        Lighting.GlobalShadows = false
        Lighting.FogEnd = 9e9
        Lighting.Brightness = 0
        for _, child in ipairs(Lighting:GetChildren()) do
            if child:IsA("PostEffect") or child:IsA("Sky") or child:IsA("Atmosphere") or child:IsA("Clouds") then
                pcall(function() child.Enabled = false end)
            end
        end
    end)
    pcall(function()
        local terrain = Workspace:FindFirstChildOfClass("Terrain")
        if terrain then
            terrain.WaterWaveSize = 0
            terrain.WaterWaveSpeed = 0
            terrain.WaterReflectance = 0
            terrain.WaterTransparency = 0
        end
    end)
    local count = 0
    pcall(function()
        for _, obj in ipairs(Workspace:GetDescendants()) do
            if obj:IsA("ParticleEmitter") or obj:IsA("Trail") or obj:IsA("Beam")
                or obj:IsA("Fire") or obj:IsA("Smoke") or obj:IsA("Sparkles") then
                obj.Enabled = false
            elseif obj:IsA("Decal") or obj:IsA("Texture") then
                obj.Transparency = 1
            elseif obj:IsA("BasePart") then
                obj.Material = Enum.Material.SmoothPlastic
                obj.Reflectance = 0
                obj.CastShadow = false
            end
            count += 1
            if count % 600 == 0 then task.wait() end
        end
    end)
end)

if CONFIG.ANTI_AFK_ENABLED then
    pcall(function()
        trackConn(LocalPlayer.Idled:Connect(function()
            pcall(function()
                VirtualUser:CaptureController()
                VirtualUser:ClickButton2(Vector2.new())
            end)
        end))
    end)
end

-- ---------------------------------------------------------------------------
-- 3) DIRECT ReplicatedStorage.Network REMOTES (SPACED PS99 NAMES FIRST!)
-- ---------------------------------------------------------------------------
local NetFolder = ReplicatedStorage:FindFirstChild("Network") or ReplicatedStorage:WaitForChild("Network", 12)
if NetFolder then
    print("[99flip AutoBot] Direct ReplicatedStorage.Network connected (Zero-require Solara mode)!")
else
    warn("[99flip AutoBot] WARNING: ReplicatedStorage.Network not found yet!")
end

-- Only load optional modules if explicitly enabled (default FALSE to stop RobloxScript context errors!)
local NetworkMod, SaveMod, DirectoryMod, TradingCmds, RAPCmds = nil, nil, nil, nil, nil
if CONFIG.ALLOW_OPTIONAL_MODULE_REQUIRES then
    task.spawn(function()
        local Library = ReplicatedStorage:FindFirstChild("Library")
        if not Library then return end
        pcall(function() NetworkMod = require(Library.Client.Network) end)
        pcall(function() SaveMod = require(Library.Client.Save) end)
        pcall(function() DirectoryMod = require(Library.Directory) end)
        pcall(function() TradingCmds = require(Library.Client.TradingCmds) end)
        pcall(function() RAPCmds = require(Library.Client.RAPCmds) end)
    end)
end

local REMOTE_NAMES = {
    request      = { "Trading: Request", "Trading: AcceptRequest", "Trading: Accept", "Trading: AcceptTrade" },
    created      = { "Trading: Created" },
    updated      = { "Trading: Updated", "Trading: SetState", "Trading: State" },
    destroyed    = { "Trading: Destroyed", "Trading: Closed" },
    executing    = { "Trading: Executing" },
    setItem      = { "Trading: Set Item", "Trading: SetItem" },
    setReady     = { "Trading: Set Ready", "Trading: SetReady" },
    setConfirmed = { "Trading: Set Confirmed", "Trading: SetConfirmed", "Trading: Confirm" },
    decline      = { "Trading: Decline", "Trading: Reject", "Trading: Close", "Trading: Cancel" },
    message      = { "Trading: Message" },
}

if NetFolder then
    local foundRemotes = {}
    for _, ch in ipairs(NetFolder:GetChildren()) do
        if string.find(ch.Name, "^Trading:") then
            local shortType = ch:IsA("RemoteFunction") and "RF" or (ch:IsA("RemoteEvent") and "RE" or ch.ClassName)
            table.insert(foundRemotes, ch.Name .. "[" .. shortType .. "]")
        end
    end
    table.sort(foundRemotes)
    print("[99flip AutoBot] PS99 Trade Remotes -> " .. (#foundRemotes > 0 and table.concat(foundRemotes, ", ") or "NONE FOUND"))
end

local function getRemote(name)
    if not NetFolder then NetFolder = ReplicatedStorage:FindFirstChild("Network") end
    return NetFolder and NetFolder:FindFirstChild(name) or nil
end

local function getRemoteAny(names)
    for _, n in ipairs(names) do
        local r = getRemote(n)
        if r then return r, n end
    end
    return nil, nil
end

local function invokeNet(name, ...)
    local args = table.pack(...)
    local remote = getRemote(name)
    if remote then
        if remote:IsA("RemoteFunction") then
            return pcall(function()
                return remote:InvokeServer(table.unpack(args, 1, args.n))
            end)
        elseif remote:IsA("RemoteEvent") then
            local ok, err = pcall(function()
                remote:FireServer(table.unpack(args, 1, args.n))
            end)
            return ok, ok, err
        end
    end
    if NetworkMod and type(NetworkMod.Invoke) == "function" then
        return pcall(function()
            return NetworkMod.Invoke(name, table.unpack(args, 1, args.n))
        end)
    end
    return false, "Remote not found: " .. tostring(name)
end

local function invokeNetAny(names, ...)
    local remote, matchedName = getRemoteAny(names)
    if matchedName then
        return invokeNet(matchedName, ...)
    end
    return false, "None of remotes found: " .. table.concat(names, ", ")
end

-- ---------------------------------------------------------------------------
-- 4) DEPOSIT IDEMPOTENCY, RETRY QUEUE & PET PARSING
-- ---------------------------------------------------------------------------
local seenTradeIds = {}
local seenTradeOrder = {}
local executingTradeIds = {}
local pendingDepositQueue = {}
local lastRetryTick = 0

local function markBounded(map, order, key)
    if not key or key == "" or map[key] then return end
    map[key] = true
    table.insert(order, key)
    while #order > CONFIG.MAX_SEEN_CACHE do
        local oldest = table.remove(order, 1)
        if oldest then map[oldest] = nil end
    end
end

local function submitDepositWithRetry(payload)
    local apiOk, status, resp = apiCall("POST", "/api/bot/auto-deposit", payload)
    if apiOk then
        local newBal = resp and resp.newBalanceGems
        print(string.format(
            "[99flip AutoBot] CREDITED trade deposit from @%s (+%s gems, %d pet(s)%s)!",
            tostring(payload.robloxUsername or payload.robloxId),
            tostring(resp and resp.creditedGems or payload.gemAmount or 0),
            tonumber(resp and resp.creditedPetsCount or #(payload.pets or {})) or 0,
            newBal ~= nil and (", newBal=" .. tostring(newBal)) or ""
        ))
        return true
    end
    local extId = tostring(payload.externalId or "")
    if extId ~= "" then
        pendingDepositQueue[extId] = payload
    end
    warn(string.format(
        "[99flip AutoBot] Auto-deposit API error (HTTP %d) for @%s -> %s (queued for retry!)",
        status, tostring(payload.robloxUsername or payload.robloxId), tostring(resp and resp.error)
    ))
    return false
end

local function flushPendingDepositQueue()
    local now = os.clock()
    if (now - lastRetryTick) < CONFIG.RETRY_DEPOSIT_SECONDS then return false end
    lastRetryTick = now
    local worked = false
    for extId, payload in pairs(pendingDepositQueue) do
        if not _G.__99flipAutoBotRunning then break end
        local apiOk, status, resp = apiCall("POST", "/api/bot/auto-deposit", payload)
        if apiOk then
            pendingDepositQueue[extId] = nil
            worked = true
            print(string.format("[99flip AutoBot] RETRY CREDITED %s for @%s!", extId, tostring(payload.robloxUsername or payload.robloxId)))
        elseif status == 400 then
            pendingDepositQueue[extId] = nil
            warn(string.format("[99flip AutoBot] Dropped invalid deposit %s (HTTP 400): %s", extId, tostring(resp and resp.error)))
        else
            warn(string.format("[99flip AutoBot] Retry pending for %s (HTTP %d): %s", extId, status, tostring(resp and resp.error)))
        end
    end
    return worked
end

local function parseVariantLabel(pt, sh)
    local parts = {}
    if pt == 1 then table.insert(parts, "Golden")
    elseif pt == 2 then table.insert(parts, "Rainbow") end
    if sh then table.insert(parts, "Shiny") end
    return #parts == 0 and "Normal" or table.concat(parts, " ")
end

local function extractPetData(rawItem)
    if type(rawItem) ~= "table" then return nil end
    local d = rawItem.data or rawItem._data or rawItem
    if type(d) ~= "table" then return nil end
    local petId = tostring(d.id or d.Id or d.Name or d.name or "")
    if petId == "" then return nil end
    return {
        id = petId,
        pt = tonumber(d.pt or d.PT or 0) or 0,
        sh = (d.sh == true or d.SH == true),
        am = math.max(1, math.floor(tonumber(d._am or d.Amount or 1) or 1)),
        raw = d,
    }
end

local function isHugeOrBetterPet(petInfo)
    if type(petInfo) ~= "table" then return false end
    local lowerId = string.lower(tostring(petInfo.id or ""))
    if string.find(lowerId, "gargantuan") or string.find(lowerId, "titanic") or string.find(lowerId, "huge") then
        return true
    end
    if DirectoryMod and DirectoryMod.Pets and petInfo.id ~= "" then
        local entry = DirectoryMod.Pets[petInfo.id]
        if type(entry) == "table" and (entry.gargantuan == true or entry.titanic == true or entry.huge == true) then
            return true
        end
    end
    return false
end

local function getLocalPetRapValue(petInfo)
    if not RAPCmds or type(petInfo) ~= "table" then return 0 end
    local ok, val = pcall(function()
        if type(RAPCmds.Get) == "function" then
            return RAPCmds.Get({ Class = { Name = "Pet" }, _data = petInfo.raw or petInfo })
        end
        return 0
    end)
    if ok and type(val) == "number" and val > 0 then
        return math.floor(val)
    end
    return 0
end

local function validateOfferWithServer(pets, diamonds)
    local ok, status, resp = apiCall("POST", "/api/bot/validate-offer", {
        gemAmount = diamonds,
        pets = pets,
    })
    if not ok or type(resp) ~= "table" then
        return false, string.format("Server value check failed (HTTP %d)", status)
    end
    if resp.accepted == true then return true, resp end
    return false, tostring(resp.reason or "Rejected (Huge+ pets and Gems only)")
end

local function resolvePlayer(p)
    if typeof(p) == "Instance" and p:IsA("Player") then return p end
    if type(p) == "number" then return Players:GetPlayerByUserId(p) end
    if type(p) == "string" then
        local direct = Players:FindFirstChild(p)
        if direct then return direct end
        local lower = string.lower(p)
        for _, plr in ipairs(Players:GetPlayers()) do
            if string.lower(plr.Name) == lower then return plr end
        end
    end
    return nil
end

-- ---------------------------------------------------------------------------
-- 5) GUI BUTTON HELPERS (SAFE FALLBACK FOR TRADE ACCEPT / READY / DECLINE)
-- ---------------------------------------------------------------------------
local function fireGuiButton(btn)
    local clicked = false
    if type(firesignal) == "function" then
        pcall(firesignal, btn.Activated)
        pcall(firesignal, btn.MouseButton1Click)
        clicked = true
    elseif type(getconnections) == "function" then
        for _, conn in ipairs(getconnections(btn.Activated)) do
            pcall(function() conn:Fire() end)
            clicked = true
        end
        for _, conn in ipairs(getconnections(btn.MouseButton1Click)) do
            pcall(function() conn:Fire() end)
            clicked = true
        end
    end
    return clicked
end

local function findAndClickTradeGuiButton(wantedLabels, senderName)
    if not CONFIG.ALLOW_GUI_FALLBACK_SCAN then return false end
    local pgui = LocalPlayer:FindFirstChild("PlayerGui")
    if not pgui then return false end
    local lowerSender = string.lower(tostring(senderName or ""))
    if lowerSender == "" then return false end
    local clicked = false
    pcall(function()
        for _, inst in ipairs(pgui:GetDescendants()) do
            if (inst:IsA("TextButton") or inst:IsA("ImageButton")) and inst.Visible then
                local label = ""
                if inst:IsA("TextButton") then label = string.lower(tostring(inst.Text or "")) end
                local txtChild = inst:FindFirstChildWhichIsA("TextLabel", true)
                if label == "" and txtChild then label = string.lower(tostring(txtChild.Text or "")) end
                label = label:gsub("^%s+", ""):gsub("%s+$", "")

                local matchedLabel = false
                for _, want in ipairs(wantedLabels) do
                    if label == want or string.find(label, "^" .. want .. "%f[%A]") then
                        matchedLabel = true
                        break
                    end
                end

                if matchedLabel then
                    local anc = inst.Parent
                    local isTradeContext = false
                    for _ = 1, 7 do
                        if not anc then break end
                        local an = string.lower(anc.Name or "")
                        if string.find(an, "trade") or string.find(an, "request") or string.find(an, "notif")
                            or string.find(an, "prompt") or string.find(an, "popup") or string.find(an, "dialog")
                            or string.find(an, "message") then
                            isTradeContext = true
                        end
                        if lowerSender ~= "" then
                            for _, sub in ipairs(anc:GetDescendants()) do
                                if sub:IsA("TextLabel") and string.find(string.lower(tostring(sub.Text or "")), lowerSender, 1, true) then
                                    isTradeContext = true
                                    break
                                end
                            end
                        end
                        if isTradeContext then break end
                        anc = anc.Parent
                    end
                    if isTradeContext and fireGuiButton(inst) then
                        clicked = true
                        break
                    end
                end
            end
        end
    end)
    return clicked
end

-- ---------------------------------------------------------------------------
-- 6) LIVE IN-GAME TRADE AUTO-ACCEPT, VERIFY, READY, CONFIRM & AUTO-DECLINE
-- ---------------------------------------------------------------------------
local directTradeState = nil
local lastAcceptAttempt = {}
local activeTradeCache = nil
local queuedLookup = {}

local function enqueueTradeRequest(plr)
    if not plr or plr == LocalPlayer then return end
    if queuedLookup[plr.UserId] then return end
    queuedLookup[plr.UserId] = true
    table.insert(tradeRequestQueue, plr)
end

local function dequeueTradeRequest()
    while #tradeRequestQueue > 0 do
        local plr = table.remove(tradeRequestQueue, 1)
        if plr then
            queuedLookup[plr.UserId] = nil
            if plr.Parent == Players then
                return plr
            end
        end
    end
    return nil
end

local function sendTradeChat(state, text)
    if not CONFIG.SEND_TRADE_MESSAGES or not state or not state._id then return end
    pcall(function()
        invokeNetAny(REMOTE_NAMES.message, state._id, tostring(text or ""))
    end)
end

local function sendTradeReady(state, isReady)
    local flag = (isReady == true)
    local counter = state and state._counter
    if TradingCmds and type(TradingCmds.SetReady) == "function" then
        local okC, r1 = pcall(function() return TradingCmds.SetReady(flag) end)
        if okC and r1 ~= false then return true end
    end
    local ok, res = false, nil
    if counter ~= nil then ok, res = invokeNetAny(REMOTE_NAMES.setReady, state._id, flag, counter) end
    if not ok or res == false then ok, res = invokeNetAny(REMOTE_NAMES.setReady, state._id, flag) end
    if (not ok or res == false) and flag then
        return findAndClickTradeGuiButton({ "ready", "accept" }, "")
    end
    return ok and res ~= false
end

local function sendTradeConfirm(state)
    local counter = state and state._counter
    if TradingCmds and type(TradingCmds.SetConfirmed) == "function" then
        local okC, r1 = pcall(function() return TradingCmds.SetConfirmed(true) end)
        if okC and r1 ~= false then return true end
    end
    local ok, res = false, nil
    if counter ~= nil then ok, res = invokeNetAny(REMOTE_NAMES.setConfirmed, state._id, true, counter) end
    if not ok or res == false then ok, res = invokeNetAny(REMOTE_NAMES.setConfirmed, state._id, true) end
    if not ok or res == false then
        return findAndClickTradeGuiButton({ "confirm", "accept" }, "")
    end
    return ok and res ~= false
end

local function sendTradeDecline(state, reason, isTimeout)
    local tradeId = state and tostring(state._id or "") or ""
    local otherPlayer = currentTradeSession and currentTradeSession.otherPlayer or nil
    if reason and state then
        sendTradeChat(state, reason)
        task.wait(0.15)
    end
    if TradingCmds and type(TradingCmds.Decline) == "function" then
        pcall(function() return TradingCmds.Decline() end)
    end
    local ok = false
    if tradeId ~= "" then
        ok = invokeNetAny(REMOTE_NAMES.decline, tradeId)
    end
    if not ok then
        findAndClickTradeGuiButton({ "decline", "cancel", "reject", "close" }, "")
    end
    if otherPlayer then
        reportTradeEvent(
            isTimeout and "timeout" or "declined",
            otherPlayer.UserId,
            otherPlayer.Name,
            tradeId,
            reason or (isTimeout and "Trade timed out" or "Offer declined")
        )
    end
    activeTradeCache = nil
    currentTradeSession = nil
    directTradeState = nil
    task.defer(function() pcall(sendHeartbeat, false) end)
    return true
end

local function acceptTradeFrom(sender)
    if not CONFIG.AUTO_TRADE_ENABLED then return false end
    local plr = resolvePlayer(sender)
    if not plr or plr == LocalPlayer then return false end
    local uid = plr.UserId
    local now = os.clock()
    if lastAcceptAttempt[uid] and (now - lastAcceptAttempt[uid]) < 4 then return false end
    lastAcceptAttempt[uid] = now

    print(string.format("[99flip AutoBot] Accepting trade request from @%s (UserId=%d)...", plr.Name, uid))

    if TradingCmds and type(TradingCmds.Request) == "function" then
        local okC, r1 = pcall(function() return TradingCmds.Request(plr) end)
        if okC and r1 ~= false then return true end
    end

    -- Try PS99 RemoteEvent/RemoteFunction Trading: Request FIRST, then Accept aliases
    local ok, r1 = invokeNetAny(REMOTE_NAMES.request, plr)
    if ok and r1 == true then return true end
    local okU, u1 = invokeNetAny(REMOTE_NAMES.request, uid)
    if okU and u1 == true then return true end

    for _, rName in ipairs({ "Trading: AcceptRequest", "Trading: Accept", "Trading: AcceptTrade" }) do
        if getRemote(rName) then
            local okA, a1 = invokeNet(rName, plr)
            if okA and a1 ~= false then return true end
            local okA2, a2 = invokeNet(rName, uid)
            if okA2 and a2 ~= false then return true end
        end
    end

    if findAndClickTradeGuiButton({ "accept", "yes" }, plr.Name) then
        print(string.format("[99flip AutoBot] Clicked Trade Accept GUI for @%s!", plr.Name))
        return true
    end
    return ok and r1 ~= false
end

local function hookEventAny(names, handler)
    local hookedAny = false
    for _, name in ipairs(names) do
        local ev = getRemote(name)
        if ev and ev:IsA("RemoteEvent") then
            trackConn(ev.OnClientEvent:Connect(handler))
            hookedAny = true
        end
    end
    return hookedAny
end

local function getActiveTradeState()
    if TradingCmds and type(TradingCmds.GetState) == "function" then
        local ok, st = pcall(function() return TradingCmds.GetState() end)
        if ok and type(st) == "table" then return st end
    end
    return directTradeState
end

local function handleIncomingTradeCreated(state)
    if type(state) ~= "table" then return end
    directTradeState = state
    local tradeId = tostring(state._id or "")
    local players = state._players or {}
    local p1 = resolvePlayer(players[1])
    local p2 = resolvePlayer(players[2])
    local other = (p1 == LocalPlayer) and p2 or p1
    local now = os.clock()
    currentTradeSession = {
        id = tradeId,
        otherPlayer = other,
        startedAt = now,
        lastActivityAt = now,
        confirmStartedAt = nil,
        lastFingerprint = "",
        stage = "negotiating",
    }
    print(string.format("[99flip AutoBot] Trade CREATED (id=%s, partner=@%s)", tradeId, other and other.Name or "?"))
    if other then
        reportTradeEvent("accepted", other.UserId, other.Name, tradeId, "Trade started — offer Huge+ pets or Gems and click Ready.")
        sendTradeChat(state, string.format("Welcome @%s! Add Huge+ pets or Gems & click Ready (%ds limit).", other.Name, CONFIG.IDLE_OFFER_TIMEOUT_SECONDS))
    end
    task.defer(function() pcall(sendHeartbeat, false) end)
end

local function hookDirectTradingEvents()
    hookEventAny(REMOTE_NAMES.request, function(sender)
        pcall(function()
            local plr = resolvePlayer(sender)
            if not plr or plr == LocalPlayer or not CONFIG.AUTO_TRADE_ENABLED then return end
            if getActiveTradeState() ~= nil then
                enqueueTradeRequest(plr)
                print(string.format("[99flip AutoBot] Queued trade request from @%s (busy in active trade, queue=%d)", plr.Name, #tradeRequestQueue))
            else
                task.defer(function() acceptTradeFrom(plr) end)
            end
        end)
    end)

    hookEventAny(REMOTE_NAMES.created, function(state)
        pcall(function() handleIncomingTradeCreated(state) end)
    end)

    hookEventAny(REMOTE_NAMES.updated, function(state)
        pcall(function()
            if type(state) == "table" then
                directTradeState = state
                if not currentTradeSession then
                    handleIncomingTradeCreated(state)
                end
            end
        end)
    end)

    hookEventAny(REMOTE_NAMES.executing, function(tradeId)
        pcall(function()
            local idStr = tostring(tradeId or (directTradeState and directTradeState._id) or "")
            if idStr ~= "" then
                executingTradeIds[idStr] = true
                print(string.format("[99flip AutoBot] Trade EXECUTING (id=%s)", idStr))
            end
            if activeTradeCache and activeTradeCache.confirmed then
                activeTradeCache.executing = true
            end
        end)
    end)

    hookEventAny(REMOTE_NAMES.destroyed, function(tradeId, completed)
        pcall(function()
            local idStr = tostring(tradeId or (activeTradeCache and activeTradeCache.tradeId) or "")
            local wasExecuting = (idStr ~= "" and executingTradeIds[idStr] == true) or (activeTradeCache and activeTradeCache.executing == true)
            local didComplete = (completed == true) or wasExecuting or (completed == nil and activeTradeCache and activeTradeCache.confirmed == true)
            print(string.format("[99flip AutoBot] Trade CLOSED (id=%s, completed=%s, executing=%s)", idStr, tostring(completed), tostring(wasExecuting)))

            if idStr ~= "" then executingTradeIds[idStr] = nil end

            if activeTradeCache and activeTradeCache.tradeId ~= "" and not seenTradeIds[activeTradeCache.tradeId] then
                if didComplete and (activeTradeCache.confirmed or wasExecuting) then
                    local done = activeTradeCache
                    activeTradeCache = nil
                    markBounded(seenTradeIds, seenTradeOrder, done.tradeId)
                    task.spawn(function()
                        submitDepositWithRetry({
                            externalId = "trade_" .. done.tradeId,
                            robloxId = tonumber(done.robloxId) or 0,
                            robloxUsername = tostring(done.robloxUsername or ""),
                            gemAmount = done.diamonds,
                            pets = done.pets,
                            source = "trade",
                        })
                    end)
                end
            end
            directTradeState = nil
            activeTradeCache = nil
            currentTradeSession = nil
            task.defer(function() pcall(sendHeartbeat, false) end)
        end)
    end)

    hookEventAny(REMOTE_NAMES.setItem, function(tradeId, userId, className, uid, itemData, counter)
        pcall(function()
            if type(tradeId) == "table" then directTradeState = tradeId; return end
            if directTradeState and tostring(directTradeState._id) == tostring(tradeId) then
                if counter ~= nil then directTradeState._counter = counter end
                directTradeState._items = directTradeState._items or {}
                local players = directTradeState._players or {}
                local idx = nil
                for i, p in ipairs(players) do
                    local plr = resolvePlayer(p)
                    if (plr and plr.UserId == tonumber(userId)) or tonumber(p) == tonumber(userId) then idx = i; break end
                end
                if idx then
                    directTradeState._items[idx] = directTradeState._items[idx] or {}
                    directTradeState._items[idx][className] = directTradeState._items[idx][className] or {}
                    if itemData == nil then directTradeState._items[idx][className][uid] = nil
                    else directTradeState._items[idx][className][uid] = itemData end
                    if currentTradeSession then
                        currentTradeSession.lastActivityAt = os.clock()
                        currentTradeSession.confirmStartedAt = nil
                    end
                end
            end
        end)
    end)

    hookEventAny(REMOTE_NAMES.setReady, function(tradeId, userId, isReady, counter)
        pcall(function()
            if type(tradeId) == "table" then directTradeState = tradeId; return end
            if directTradeState and tostring(directTradeState._id) == tostring(tradeId) then
                if counter ~= nil then directTradeState._counter = counter end
                directTradeState._ready = directTradeState._ready or {}
                local players = directTradeState._players or {}
                for i, p in ipairs(players) do
                    local plr = resolvePlayer(p)
                    if (plr and plr.UserId == tonumber(userId)) or tonumber(p) == tonumber(userId) then
                        directTradeState._ready[i] = (isReady == true)
                        if currentTradeSession then
                            currentTradeSession.lastActivityAt = os.clock()
                        end
                        break
                    end
                end
            end
        end)
    end)
end
pcall(hookDirectTradingEvents)

local function buildOfferSnapshot(tradeState)
    local players = tradeState._players or {}
    local p1 = resolvePlayer(players[1])
    local p2 = resolvePlayer(players[2])
    local myIdx = (p1 == LocalPlayer) and 1 or ((p2 == LocalPlayer) and 2 or nil)
    if not myIdx then return nil end
    local otherIdx = myIdx == 1 and 2 or 1
    local otherPlayer = myIdx == 1 and p2 or p1
    if not otherPlayer then return nil end

    local items = tradeState._items or {}
    local myItems = items[myIdx] or {}
    local otherItems = items[otherIdx] or {}

    for _, bucket in pairs(myItems) do
        if type(bucket) == "table" and next(bucket) ~= nil then
            return { invalid = true, reason = "Bot never offers items in a deposit trade." }
        end
    end

    local diamonds = 0
    local pets = {}
    local fpParts = { tostring(tradeState._id or "") }

    local currencyBucket = otherItems.Currency or {}
    if type(currencyBucket) == "table" then
        for _, entry in pairs(currencyBucket) do
            local d = type(entry) == "table" and (entry.data or entry._data or entry) or nil
            if type(d) == "table" and string.lower(tostring(d.id or "")) == "diamonds" then
                diamonds += math.max(0, math.floor(tonumber(d._am or d.Amount or 0) or 0))
            end
        end
    end
    table.insert(fpParts, "d:" .. tostring(diamonds))

    local petBucket = otherItems.Pet or {}
    if type(petBucket) == "table" then
        for uid, entry in pairs(petBucket) do
            local petInfo = extractPetData(entry)
            if petInfo then
                local variant = parseVariantLabel(petInfo.pt, petInfo.sh)
                local fullLabel = variant ~= "Normal" and (variant .. " " .. petInfo.id) or petInfo.id
                if not isHugeOrBetterPet(petInfo) then
                    return { invalid = true, reason = "Only Huge, Titanic, and Gargantuan pets are accepted (got " .. fullLabel .. ")." }
                end
                table.insert(pets, {
                    name = petInfo.id,
                    variant = variant,
                    value = getLocalPetRapValue(petInfo),
                })
                table.insert(fpParts, tostring(uid) .. ":" .. fullLabel)
            end
        end
    end

    for cat, bucket in pairs(otherItems) do
        if cat ~= "Pet" and cat ~= "Currency" and type(bucket) == "table" and next(bucket) ~= nil then
            return { invalid = true, reason = "Only Gems and Huge+ pets are accepted (got " .. tostring(cat) .. ")." }
        end
    end

    table.sort(fpParts)
    return {
        invalid = false,
        tradeId = tostring(tradeState._id or ""),
        otherPlayer = otherPlayer,
        otherIdx = otherIdx,
        myIdx = myIdx,
        diamonds = diamonds,
        pets = pets,
        fingerprint = table.concat(fpParts, "|"),
    }
end

local function processIncomingTrade()
    if not CONFIG.AUTO_TRADE_ENABLED then
        -- If paused from Owner Panel while in a trade, politely decline it
        local st = getActiveTradeState()
        if type(st) == "table" then
            sendTradeDecline(st, "Auto-Deposit Bot is temporarily paused.", false)
        end
        return false
    end

    local state = getActiveTradeState()

    if type(state) ~= "table" then
        local nextQueued = dequeueTradeRequest()
        if nextQueued then
            acceptTradeFrom(nextQueued)
            return true
        end
        return false
    end

    if not currentTradeSession then
        handleIncomingTradeCreated(state)
    end

    local now = os.clock()
    local startedAt = currentTradeSession.startedAt or now
    local lastActivityAt = currentTradeSession.lastActivityAt or now

    -- Hard max trade duration timeout
    if (now - startedAt) >= CONFIG.MAX_TRADE_DURATION_SECONDS then
        warn(string.format("[99flip AutoBot] TIMEOUT (max %ds) — declining trade %s", CONFIG.MAX_TRADE_DURATION_SECONDS, tostring(state._id)))
        sendTradeDecline(state, string.format("Trade timed out (%ds max duration). Please re-send when ready!", CONFIG.MAX_TRADE_DURATION_SECONDS), true)
        return true
    end

    local snap = buildOfferSnapshot(state)
    if not snap then return false end

    if snap.invalid then
        warn("[99flip AutoBot] DECLINING invalid offer: " .. tostring(snap.reason))
        sendTradeDecline(state, snap.reason, false)
        return true
    end

    -- Reset idle clock whenever offer contents change
    if snap.fingerprint ~= currentTradeSession.lastFingerprint then
        currentTradeSession.lastFingerprint = snap.fingerprint
        currentTradeSession.lastActivityAt = now
        currentTradeSession.confirmStartedAt = nil
        lastActivityAt = now
    end

    local readyMap = state._ready or {}

    -- Player hasn't readied up yet -> enforce idle offer timeout
    if readyMap[snap.otherIdx] ~= true then
        currentTradeSession.stage = "negotiating"
        currentTradeSession.confirmStartedAt = nil
        activeTradeCache = nil
        if readyMap[snap.myIdx] == true then
            sendTradeReady(state, false)
        end
        if (now - lastActivityAt) >= CONFIG.IDLE_OFFER_TIMEOUT_SECONDS then
            warn(string.format("[99flip AutoBot] TIMEOUT (idle %ds) — declining @%s", CONFIG.IDLE_OFFER_TIMEOUT_SECONDS, snap.otherPlayer.Name))
            sendTradeDecline(state, string.format("Declined: no offer readied within %ds. Send a trade again anytime!", CONFIG.IDLE_OFFER_TIMEOUT_SECONDS), true)
            return true
        end
        return true
    end

    -- Player clicked Ready with empty offer -> decline cleanly
    if snap.diamonds <= 0 and #snap.pets == 0 then
        sendTradeDecline(state, "Offer was empty — add Gems or Huge+ pets before clicking Ready.", false)
        return true
    end

    -- Validate offer with 99flip backend
    if not activeTradeCache or activeTradeCache.fingerprint ~= snap.fingerprint then
        currentTradeSession.stage = "validating"
        reportTradeEvent("validating", snap.otherPlayer.UserId, snap.otherPlayer.Name, snap.tradeId, "Verifying your offer...")
        local okVal, valRes = validateOfferWithServer(snap.pets, snap.diamonds)
        if not okVal then
            warn(string.format("[99flip AutoBot] DECLINING offer from @%s: %s", snap.otherPlayer.Name, tostring(valRes)))
            sendTradeDecline(state, tostring(valRes), false)
            return true
        end
        activeTradeCache = {
            tradeId = snap.tradeId,
            fingerprint = snap.fingerprint,
            robloxId = snap.otherPlayer.UserId,
            robloxUsername = snap.otherPlayer.Name,
            diamonds = snap.diamonds,
            pets = snap.pets,
            confirmed = false,
            executing = false,
        }
    end

    -- Mark bot Ready, then enforce final confirm timeout while waiting for player
    if readyMap[snap.myIdx] ~= true then
        currentTradeSession.stage = "confirming"
        currentTradeSession.confirmStartedAt = now
        sendTradeReady(state, true)
        return true
    end

    if not currentTradeSession.confirmStartedAt then
        currentTradeSession.confirmStartedAt = now
    elseif (now - currentTradeSession.confirmStartedAt) >= CONFIG.CONFIRM_TIMEOUT_SECONDS then
        warn(string.format("[99flip AutoBot] TIMEOUT (confirm %ds) — declining @%s", CONFIG.CONFIRM_TIMEOUT_SECONDS, snap.otherPlayer.Name))
        sendTradeDecline(state, string.format("Declined: confirmation took longer than %ds.", CONFIG.CONFIRM_TIMEOUT_SECONDS), true)
        return true
    end

    -- Anti-bait re-check before final confirm
    local recheck = buildOfferSnapshot(state)
    if recheck and not recheck.invalid and recheck.fingerprint == activeTradeCache.fingerprint then
        if not activeTradeCache.confirmed then
            currentTradeSession.stage = "confirming"
            activeTradeCache.confirmed = true
            sendTradeConfirm(state)
        end
    else
        activeTradeCache = nil
        sendTradeReady(state, false)
    end
    return true
end

-- ---------------------------------------------------------------------------
-- 7) AUTO-REJOIN, SERVER HOP, REMOTE COMMANDS, CLEAN STOP & MAIN LOOP
-- ---------------------------------------------------------------------------
local function httpGetRaw(url)
    local payload = {
        Url = url,
        Method = "GET",
        Headers = { ["User-Agent"] = "99flip-AutoBot/3.1" },
    }
    httpQueueCounter += 1
    local reqId = httpQueueCounter
    table.insert(httpQueue, { id = reqId, payload = payload })
    local deadline = os.clock() + 12
    while os.clock() < deadline do
        local entry = httpResults[reqId]
        if entry then
            httpResults[reqId] = nil
            if entry.ok and type(entry.res) == "table" and type(entry.res.Body) == "string" then
                return true, entry.res.Body
            end
            return false, tostring(entry.res)
        end
        task.wait(0.05)
    end
    return false, "HTTP timeout"
end

local function rejoinCurrentServer(targetPlaceId, forceNewInstance)
    if isRejoining then return false end
    isRejoining = true
    local placeId = tonumber(targetPlaceId) or tonumber(game.PlaceId) or PS99_PLACES.SPAWN
    local currentJob = tostring(game.JobId or "")
    print(string.format("[99flip AutoBot] Rejoining PlaceId=%d (forceNew=%s)...", placeId, tostring(forceNewInstance == true)))
    pcall(queueAutoReexecute)
    teleportedAway = true
    _G.__99flipAutoBotRunning = false

    local ok = false
    if not forceNewInstance and placeId == game.PlaceId and currentJob ~= "" then
        ok = pcall(function()
            TeleportService:TeleportToPlaceInstance(placeId, currentJob, LocalPlayer)
        end)
    end
    if not ok then
        ok = pcall(function()
            TeleportService:Teleport(placeId, LocalPlayer)
        end)
    end
    if not ok then
        warn("[99flip AutoBot] Teleport call failed — will not exit.")
        isRejoining = false
        teleportedAway = false
        _G.__99flipAutoBotRunning = true
    end
    return ok
end

local function serverHop(targetPlaceId)
    if isRejoining then return false end
    isRejoining = true
    local placeId = tonumber(targetPlaceId) or tonumber(game.PlaceId) or PS99_PLACES.TRADING_PLAZA
    local currentJob = tostring(game.JobId or "")
    print(string.format("[99flip AutoBot] Searching open PS99 servers for PlaceId=%d...", placeId))

    local chosenJobId = nil
    local apiUrl = string.format(
        "https://games.roblox.com/v1/games/%d/servers/Public?sortOrder=Asc&limit=100&excludeFullGames=true",
        placeId
    )
    local okHttp, body = httpGetRaw(apiUrl)
    if okHttp and type(body) == "string" and #body > 10 then
        local decoded = nil
        pcall(function() decoded = HttpService:JSONDecode(body) end)
        if type(decoded) == "table" and type(decoded.data) == "table" then
            local populated = {}
            local fallback = {}
            for _, srv in ipairs(decoded.data) do
                if type(srv) == "table" and type(srv.id) == "string" and srv.id ~= currentJob then
                    local playing = tonumber(srv.playing) or 0
                    local maxP = tonumber(srv.maxPlayers) or 0
                    if maxP > 0 and playing < (maxP - 1) then
                        if playing >= 3 then
                            table.insert(populated, srv.id)
                        else
                            table.insert(fallback, srv.id)
                        end
                    end
                end
            end
            local pool = #populated > 0 and populated or fallback
            if #pool > 0 then
                chosenJobId = pool[math.random(1, #pool)]
            end
        end
    end

    pcall(queueAutoReexecute)
    teleportedAway = true
    _G.__99flipAutoBotRunning = false

    local ok = false
    if chosenJobId then
        print(string.format("[99flip AutoBot] Hopping to PlaceId=%d JobId=%s...", placeId, string.sub(chosenJobId, 1, 8)))
        ok = pcall(function()
            TeleportService:TeleportToPlaceInstance(placeId, chosenJobId, LocalPlayer)
        end)
    end
    if not ok then
        print(string.format("[99flip AutoBot] Falling back to Teleport(PlaceId=%d)...", placeId))
        ok = pcall(function()
            TeleportService:Teleport(placeId, LocalPlayer)
        end)
    end
    if not ok then
        isRejoining = false
        teleportedAway = false
        _G.__99flipAutoBotRunning = true
    end
    return ok
end

local function executeRemoteCommandIfIdle()
    if not pendingRemoteCommand then return false end
    -- Never interrupt an active trade mid-deposit!
    if currentTradeSession ~= nil or getActiveTradeState() ~= nil then
        return false
    end
    local cmd = pendingRemoteCommand
    pendingRemoteCommand = nil
    local name = tostring(cmd.command or "")
    local targetPlaceId = tonumber(cmd.targetPlaceId)
    if name == "rejoin" then
        rejoinCurrentServer(game.PlaceId, false)
        return true
    elseif name == "server_hop" then
        serverHop(targetPlaceId or game.PlaceId)
        return true
    elseif name == "move_trading_plaza" then
        serverHop(PS99_PLACES.TRADING_PLAZA)
        return true
    elseif name == "move_pro_plaza" then
        serverHop(PS99_PLACES.PRO_TRADING_PLAZA)
        return true
    elseif name == "move_spawn_world" then
        serverHop(PS99_PLACES.SPAWN)
        return true
    end
    return false
end

-- Auto-rejoin listener on disconnect / kick / idle error prompt
if CONFIG.AUTO_REJOIN_ON_DISCONNECT then
    local function scheduleDisconnectRejoin(reason)
        if isRejoining then return end
        warn(string.format("[99flip AutoBot] Disconnect detected (%s) — rejoining in %ds...", tostring(reason), CONFIG.REJOIN_DELAY_SECONDS))
        task.delay(CONFIG.REJOIN_DELAY_SECONDS, function()
            if not isRejoining then
                rejoinCurrentServer(game.PlaceId, true)
            end
        end)
    end

    pcall(function()
        trackConn(GuiService.ErrorMessageChanged:Connect(function(msg)
            if type(msg) == "string" and #msg > 0 then
                scheduleDisconnectRejoin(msg)
            end
        end))
    end)

    pcall(function()
        local promptGui = CoreGui:FindFirstChild("RobloxPromptGui")
        local overlay = promptGui and promptGui:FindFirstChild("promptOverlay")
        if overlay then
            trackConn(overlay.ChildAdded:Connect(function(child)
                if child and child.Name == "ErrorPrompt" then
                    scheduleDisconnectRejoin("ErrorPrompt")
                end
            end))
        end
    end)
end

-- Console helper globals for manual server hopping / rejoining anytime
_G.__99flipQueueReexecute = queueAutoReexecute
_G.__99flipRejoin = function(placeId) return rejoinCurrentServer(placeId, false) end
_G.__99flipServerHop = function(placeId) return serverHop(placeId) end
_G.__99flipMoveToTradingPlaza = function() return serverHop(PS99_PLACES.TRADING_PLAZA) end
_G.__99flipMoveToProPlaza = function() return serverHop(PS99_PLACES.PRO_TRADING_PLAZA) end
_G.__99flipMoveToSpawn = function() return serverHop(PS99_PLACES.SPAWN) end

_G.__99flipStopAutoBot = function()
    _G.__99flipAutoBotRunning = false
    pcall(function() apiCall("POST", "/api/bot/offline", { holderUsername = LocalPlayer.Name }) end)
    if renderingDisabledByBot then
        _G.__99flipSet3DRender(true)
    end
    if type(_G.__99flipConns) == "table" then
        for _, c in ipairs(_G.__99flipConns) do pcall(function() c:Disconnect() end) end
        _G.__99flipConns = {}
    end
end

while _G.__99flipAutoBotRunning do
    -- Detect server hop and push immediate heartbeat with new true JobId!
    local liveJobId = tostring(game.JobId or "")
    if liveJobId ~= "" and liveJobId ~= lastReportedJobId then
        pcall(sendHeartbeat, true)
    end
    local okRetry, retryWorked = pcall(flushPendingDepositQueue)
    local okTrade, tradeWorked = pcall(processIncomingTrade)
    pcall(executeRemoteCommandIfIdle)
    if not _G.__99flipAutoBotRunning then break end
    local isActive = (okRetry and retryWorked) or (okTrade and tradeWorked) or (currentTradeSession ~= nil)
    task.wait(isActive and CONFIG.ACTIVE_POLL_SECONDS or CONFIG.IDLE_POLL_SECONDS)
end

if not teleportedAway then
    pcall(function() apiCall("POST", "/api/bot/offline", { holderUsername = LocalPlayer.Name }) end)
    if renderingDisabledByBot then
        _G.__99flipSet3DRender(true)
    end
end
if type(_G.__99flipConns) == "table" then
    for _, c in ipairs(_G.__99flipConns) do pcall(function() c:Disconnect() end) end
    _G.__99flipConns = {}
end
print(teleportedAway
    and "[99flip AutoBot] Teleport detected — paused cleanly. Re-execute after loading into the new server."
    or "[99flip AutoBot] Stopped cleanly — site switched to Manual Mode.")
