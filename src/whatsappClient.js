const qrcode = require("qrcode");
const fs = require("fs");
const path = require("path");
const { Client, LocalAuth, MessageMedia } = require("whatsapp-web.js");

const logger = require("./utils/logger");
const { readGroupDirectory } = require("./groupDirectory");

const STATUS = {
  STARTING: "starting",
  QR_REQUIRED: "qr_required",
  AUTHENTICATED: "authenticated",
  READY: "ready",
  DISCONNECTED: "disconnected",
};

const UNHEALTHY_WA_STATES = new Set([
  "CONFLICT",
  "UNPAIRED",
  "UNPAIRED_IDLE",
  "UNLAUNCHED",
  "PROXYBLOCK",
  "TOS_BLOCK",
  "SMB_TOS_BLOCK",
  "DEPRECATED_VERSION",
]);

const HEALTH_CHECK_INTERVAL_MS = Number(process.env.WHATSAPP_HEALTH_CHECK_INTERVAL_MS || 90000);
const HEALTH_CHECK_TIMEOUT_MS = Number(process.env.WHATSAPP_HEALTH_CHECK_TIMEOUT_MS || 15000);
const INIT_RETRY_DELAY_MS = Number(process.env.WHATSAPP_INIT_RETRY_DELAY_MS || 15000);
const INIT_MAX_RETRY_DELAY_MS = Number(process.env.WHATSAPP_INIT_MAX_RETRY_DELAY_MS || 300000);
const RESOLVE_CONTACT_TIMEOUT_MS = Number(process.env.WHATSAPP_RESOLVE_CONTACT_TIMEOUT_MS || 8000);
// No retry and no second candidate contact id for a contact-message send -
// see resolveContactIds() and sendContactMessage() below. A prior version
// of this file retried each candidate and tried up to two candidate ids
// (phone-based, then @lid) as a reachability fallback; production logs
// confirmed that let a single "Send to Jawa" click produce 4 real
// client.sendMessage() calls on 2026-08-18 and 2 on 2026-08-19, because
// every one of those extra attempts is itself a real send that can
// silently succeed despite reporting failure. One click must never be able
// to produce more than one real send, so there is no retry mechanism left
// to configure here.
const SEND_ATTEMPTED_UNCONFIRMED = "SEND_ATTEMPTED_UNCONFIRMED";

// Must match the clientId passed to LocalAuth in createClient() below - kept
// as one constant so the profile-lock cleanup can never drift out of sync
// with the directory whatsapp-web.js actually launches Chromium in.
const WHATSAPP_CLIENT_ID = process.env.WHATSAPP_CLIENT_ID || "meridian-staff";

// Chromium creates these directly in the profile (userDataDir) root to stop
// two instances from sharing one profile. They are removed automatically on
// a clean shutdown, but survive an unclean one (crash, OOM kill, container
// restart) - Render's persistent disk keeps them even though the process
// that created them is gone, causing the next launch to fail with "Failed to
// launch the browser process ... profile appears to be in use".
const STALE_LOCK_FILE_NAMES = ["SingletonLock", "SingletonSocket", "SingletonCookie"];

let client;
let whatsappStatus = STATUS.STARTING;
let currentQrDataUrl = "";
let cachedGroupId = "";
let cachedGroupName = "";
let initializing = false;
let initializePromise = null;
let healthCheckTimer = null;
let healthCheckRunning = false;
let retryTimer = null;
let retryDelayMs = INIT_RETRY_DELAY_MS;

function wait(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function inboundMessagesFile() {
  return process.env.WHATSAPP_INBOUND_MESSAGES_FILE || "/var/data/whatsapp-inbound-messages.jsonl";
}

function normalizeMessageContact(value) {
  return String(value || "").replace(/@c\.us$|@g\.us$/i, "").replace(/[^\d]/g, "");
}

function isLidId(value) {
  return /@lid$/i.test(String(value || ""));
}

// Pure extraction step, split out from resolveSenderPhone() below purely so
// it's unit-testable without a real (or faked) whatsapp-web.js Client/
// Contact object. Given whatever Client.getContactById() resolved, decides
// whether it actually represents a usable phone number - never guesses from
// digit similarity: a still-@lid id (WhatsApp had no phone number to give
// us) is explicitly rejected rather than stored as if it were one.
function extractResolvedPhone(contact, originalId = "") {
  const resolvedId = contact && contact.id && contact.id._serialized ? contact.id._serialized : "";
  const resolvedNumber = contact && contact.number ? String(contact.number) : "";
  const candidate = /@(c\.us|s\.whatsapp\.net)$/.test(resolvedId) ? resolvedId.split("@")[0] : resolvedNumber;
  if ([originalId, resolvedId].some(id => isLidId(id) && normalizeMessageContact(id) === normalizeMessageContact(candidate))) return "";
  if (candidate && !isLidId(candidate)) {
    return normalizeMessageContact(candidate);
  }
  return "";
}

// Resolves a @lid sender back to a phone-number identity using
// whatsapp-web.js's own contact resolution (Client.getContactById()), which
// internally maps a lid to contact.phoneNumber when WhatsApp exposes that
// link (see node_modules/whatsapp-web.js's injected getContactModel(): it
// substitutes contact.phoneNumber for the id whenever the wid is a lid and a
// phone number is available). If resolution fails, times out, or WhatsApp
// has no phone number linked for this contact, an empty string is returned
// and the raw lid is all that gets stored, so nothing downstream can mistake
// it for a real phone number.
async function resolveSenderPhone(rawSenderId) {
  if (!client || !isLidId(rawSenderId)) {
    return "";
  }
  try {
    const contact = await withTimeout(
      client.getContactById(rawSenderId),
      RESOLVE_CONTACT_TIMEOUT_MS,
      "getContactById()"
    );
    return extractResolvedPhone(contact, rawSenderId);
  } catch (error) {
    logger.warn(
      { rawSenderId, error: error.message, stack: error.stack },
      "Unable to resolve @lid sender to a phone number"
    );
    return "";
  }
}

function appendInboundMessage(record) {
  const filePath = inboundMessagesFile();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, "utf8");
}

function listInboundMessages({ since = "", contact = "", groupId = "", limit = 200 } = {}) {
  const filePath = inboundMessagesFile();
  if (!fs.existsSync(filePath)) {
    return [];
  }

  const sinceTime = since ? Date.parse(since) : 0;
  const normalizedContact = normalizeMessageContact(contact);
  const rows = fs.readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch (error) {
        return null;
      }
    })
    .filter(Boolean)
    .filter((row) => {
      const rowTime = Date.parse(row.receivedAt || "");
      const rowContact = normalizeMessageContact(row.contact || row.from || "");
      return (!sinceTime || rowTime >= sinceTime)
        && (!groupId || row.from === groupId)
        && (!normalizedContact || rowContact === normalizedContact);
    });

  return rows.slice(Math.max(rows.length - Number(limit || 200), 0));
}

function allowedGroupName() {
  return (process.env.ALLOWED_GROUP_NAME || "Meridian Staff").trim();
}

function configuredGroupId() {
  const rawGroupId = (process.env.WHATSAPP_GROUP_ID || "").trim();
  if (!rawGroupId) {
    return "";
  }
  return rawGroupId.endsWith("@g.us") ? rawGroupId : `${rawGroupId}@g.us`;
}

function getStatus() {
  return whatsappStatus;
}

function getSenderIdentity() {
  const expected = String(process.env.WHATSAPP_EXPECTED_SENDER || "").replace(/\D/g, "");
  const wid = client?.info?.wid;
  // A @lid identifier is not a phone number. Fail closed if WhatsApp has
  // not exposed a phone-based identity for the signed-in account.
  const phone = wid && ["c.us", "s.whatsapp.net"].includes(wid.server)
    ? String(wid.user || "").replace(/\D/g, "") : "";
  return { expected, phone, matches: Boolean(expected && phone === expected), status: whatsappStatus };
}

function getQrDataUrl() {
  return currentQrDataUrl;
}

function sessionPath() {
  return process.env.WHATSAPP_SESSION_PATH || "/var/data/whatsapp-session";
}

// Mirrors whatsapp-web.js's own LocalAuth path (dataPath + "session-" +
// clientId) so the lock cleanup always looks in exactly the directory
// Chromium will actually launch in.
function sessionUserDataDir() {
  return path.join(sessionPath(), `session-${WHATSAPP_CLIENT_ID}`);
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    // Signal 0 sends nothing; it only checks whether the process exists and
    // is reachable by this user, without affecting it.
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return false;
  }
}

// SingletonLock is a symlink whose target encodes "<hostname>-<pid>". If
// that pid is not a live process, the lock predates this run (the normal
// case after a crash, an OOM kill, or a container restart on this
// single-instance service - the persistent disk keeps the lock file, but the
// process that held it no longer exists in the new container) and is safe to
// clear. If the pid *is* alive, something may genuinely still hold the
// profile, so the lock is left in place rather than risk two Chromium
// instances on the same profile at once.
function removeStaleSingletonLocks(dirPath) {
  const lockPath = path.join(dirPath, "SingletonLock");
  let lockTarget = "";
  let hasLock = true;

  try {
    lockTarget = fs.readlinkSync(lockPath);
  } catch (error) {
    if (error.code === "ENOENT") {
      hasLock = false;
    }
    // Any other error (not a symlink, permissions, etc.) - can't confirm a
    // live owner, so fall through and treat the lock as stale. On this
    // service's single-instance, ephemeral-container deployment, a lock
    // that survives to this point was always left by a process that no
    // longer exists in the current container.
  }

  if (!hasLock) {
    return false;
  }

  const match = /-(\d+)$/.exec(lockTarget);
  const pid = match ? Number(match[1]) : NaN;
  // This Render disk is exclusive to one instance. A PID on the previous
  // instance may have been reused by an unrelated local process.
  const host = require("node:os").hostname();
  const service = /^(srv-[a-z0-9]+)-[a-z0-9]+-[a-z0-9]+$/.exec(host)?.[1];
  const owner = match ? lockTarget.slice(0, match.index) : "";
  const previousInstance = service && owner !== host &&
    owner.startsWith(service + "-") && /^srv-[a-z0-9]+-[a-z0-9]+-[a-z0-9]+$/.test(owner) &&
    path.resolve(dirPath).startsWith("/var/data/");
  if (lockTarget && !previousInstance && isProcessAlive(pid)) {
    logger.warn({ lockTarget }, "Chromium SingletonLock appears to be held by a live process; leaving it in place");
    return false;
  }

  let removedAny = false;
  for (const fileName of STALE_LOCK_FILE_NAMES) {
    try {
      fs.rmSync(path.join(dirPath, fileName), { force: true });
      removedAny = true;
    } catch (error) {
      // Best-effort cleanup; a failure here just means Chromium's own launch
      // will fail again below with its usual error, which is no worse than
      // today's behavior.
    }
  }
  if (removedAny) {
    logger.info({ dirPath }, "Stale Chromium profile lock removed");
  }
  return removedAny;
}

function requireReadyClient() {
  if (!client || whatsappStatus !== STATUS.READY) {
    const error = new Error("WhatsApp is not ready.");
    error.statusCode = 503;
    throw error;
  }
  const identity = getSenderIdentity();
  if (identity.expected && !identity.matches) {
    const error = new Error("The linked WhatsApp account does not match the configured floor-plan sender.");
    error.statusCode = 409;
    error.state = "SENDER_MISMATCH";
    throw error;
  }
  return client;
}

async function destroyExistingClient(reason) {
  if (!client) {
    return;
  }

  const existingClient = client;
  client = undefined;
  cachedGroupId = "";
  cachedGroupName = "";
  currentQrDataUrl = "";

  try {
    await existingClient.destroy();
    logger.info({ reason }, "Destroyed existing WhatsApp client");
  } catch (error) {
    logger.warn(
      { reason, error: error.message, stack: error.stack },
      "Unable to destroy existing WhatsApp client"
    );
  }
}

// Marks the client unhealthy from any code path (event handler or health
// check) so requireReadyClient() and /qr both see it immediately, instead of
// only reacting to whatsapp-web.js's own "disconnected" event, which is not
// reliably emitted on every real disconnect (silent/"ghost" connections).
function markDisconnected(reason) {
  if (whatsappStatus === STATUS.DISCONNECTED) {
    return;
  }
  whatsappStatus = STATUS.DISCONNECTED;
  cachedGroupId = "";
  cachedGroupName = "";
  currentQrDataUrl = "";
  initializing = false;
  stopHealthCheck();
  logger.warn({ reason }, "WhatsApp marked disconnected");

  // A runtime disconnect used to leave the service permanently stuck in
  // DISCONNECTED. Startup failures already use initializeWithRetry(), but a
  // later health-check/disconnected event never re-entered that retry loop.
  // Schedule the same bounded reconnect loop here so Publish to Jawa can
  // recover automatically without a Render restart or manual /qr visit.
  //
  // scheduleRetry() de-duplicates pending timers, so multiple signals from
  // the same disconnect (health check + disconnected event) cannot create
  // overlapping Chromium/session initializations.
  scheduleRetry();
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// whatsapp-web.js can leave the client in a "ghost ready" state: the last
// event we saw was `ready`, but the underlying Puppeteer page/session is no
// longer actually connected, and no `disconnected` event ever fires to tell
// us. client.getState() talks to the live page, so it is used here as an
// active cross-check instead of only trusting cached event state.
async function runHealthCheck() {
  if (healthCheckRunning || !client || whatsappStatus !== STATUS.READY) {
    return;
  }
  healthCheckRunning = true;
  try {
    const state = await withTimeout(client.getState(), HEALTH_CHECK_TIMEOUT_MS, "getState()");
    if (state !== "CONNECTED") {
      logger.warn({ state }, "WhatsApp health check found non-CONNECTED state");
      markDisconnected(`health check state=${state}`);
      await destroyExistingClient("health check unhealthy state");
    }
  } catch (error) {
    logger.warn(
      { error: error.message, stack: error.stack },
      "WhatsApp health check failed; treating client as disconnected"
    );
    markDisconnected(`health check error: ${error.message}`);
    await destroyExistingClient("health check error");
  } finally {
    healthCheckRunning = false;
  }
}

function startHealthCheck() {
  stopHealthCheck();
  if (HEALTH_CHECK_INTERVAL_MS <= 0) {
    return;
  }
  healthCheckTimer = setInterval(() => {
    runHealthCheck().catch((error) => {
      logger.warn({ error: error.message, stack: error.stack }, "Unhandled health check error");
    });
  }, HEALTH_CHECK_INTERVAL_MS);
  if (typeof healthCheckTimer.unref === "function") {
    healthCheckTimer.unref();
  }
}

function stopHealthCheck() {
  if (healthCheckTimer) {
    clearInterval(healthCheckTimer);
    healthCheckTimer = null;
  }
}

function createClient() {
  return new Client({
    authStrategy: new LocalAuth({
      clientId: WHATSAPP_CLIENT_ID,
      dataPath: sessionPath(),
    }),
    webVersionCache: {
      type: "remote",
      remotePath: "https://raw.githubusercontent.com/wppconnect-team/wa-version/main/html/{version}.html",
      strict: false,
    },
    puppeteer: {
      headless: true,
      defaultViewport: {
        width: 800,
        height: 600,
      },
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        "--disable-gpu",
        "--no-zygote",
        "--disable-extensions",
        "--disable-background-networking",
        "--disable-background-timer-throttling",
        "--disable-client-side-phishing-detection",
        "--disable-default-apps",
        "--disable-features=Translate,BackForwardCache,AcceptCHFrame,MediaRouter,OptimizationHints",
        "--disable-hang-monitor",
        "--disable-popup-blocking",
        "--disable-prompt-on-repost",
        "--disable-renderer-backgrounding",
        "--disable-sync",
        "--metrics-recording-only",
        "--mute-audio",
        "--no-first-run",
        "--safebrowsing-disable-auto-update",
      ],
    },
  });
}

async function cacheGroupId() {
  if (!client || whatsappStatus !== STATUS.READY) {
    return "";
  }

  const configuredId = configuredGroupId();
  if (configuredId) {
    cachedGroupId = configuredId;
    cachedGroupName = allowedGroupName();
    logger.info({ group: cachedGroupName, groupId: cachedGroupId }, "Using configured WhatsApp group ID");
    return cachedGroupId;
  }

  const groupName = allowedGroupName();
  const chats = await listGroupChats();
  const normalizedGroupName = groupName.toLowerCase();
  const group = chats.find((chat) => (
    chat.isGroup === true
    && typeof chat.name === "string"
    && chat.name.trim().toLowerCase() === normalizedGroupName
  ));
  cachedGroupId = group ? group.id._serialized : "";
  cachedGroupName = cachedGroupId ? groupName : "";

  if (cachedGroupId) {
    logger.info({ group: groupName, groupId: cachedGroupId }, "WhatsApp group cached");
  } else {
    const groupNames = chats
      .filter((chat) => chat.isGroup === true && typeof chat.name === "string")
      .map((chat) => chat.name)
      .slice(0, 20);
    logger.warn({ group: groupName, groupCount: groupNames.length, groupNames }, "WhatsApp group not found");
  }

  return cachedGroupId;
}

async function listGroupChats() {
  return readGroupDirectory(client, logger);
}

async function listGroups() {
  if (!client || whatsappStatus !== STATUS.READY) {
    const error = new Error("WhatsApp is not ready.");
    error.statusCode = 503;
    throw error;
  }

  const chats = await listGroupChats();
  return chats
    .map((chat) => ({
      id: chat.id._serialized,
      name: chat.name || "",
    }))
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

async function cacheGroupIdWithRetry({ attempts = 4, delayMs = 3000 } = {}) {
  let lastError;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const groupId = await cacheGroupId();
      if (groupId) {
        return groupId;
      }
    } catch (error) {
      lastError = error;
      logger.warn(
        { attempt, attempts, error: error.message, stack: error.stack },
        "WhatsApp group cache attempt failed"
      );
    }

    if (attempt < attempts) {
      await wait(delayMs);
    }
  }

  if (lastError) {
    throw lastError;
  }

  return "";
}

async function findGroupId({ forceRefresh = false } = {}) {
  const configuredId = configuredGroupId();
  if (configuredId) {
    return configuredId;
  }

  if (cachedGroupId && cachedGroupName === allowedGroupName() && !forceRefresh) {
    return cachedGroupId;
  }
  return cacheGroupIdWithRetry();
}

async function initializeWhatsApp() {
  if (whatsappStatus === STATUS.READY) {
    if (!client) {
      logger.warn("WhatsApp status was ready without a client; reinitializing");
      whatsappStatus = STATUS.DISCONNECTED;
    } else {
      logger.info("WhatsApp client already ready; skipping initialization");
      return client;
    }
  }

  if (whatsappStatus === STATUS.DISCONNECTED && client) {
    await destroyExistingClient("reinitialize after disconnected status");
  }

  if (initializePromise) {
    logger.info("WhatsApp client initialization already in progress");
    return initializePromise;
  }

  initializePromise = initializeInternal();
  try {
    return await initializePromise;
  } finally {
    initializePromise = null;
  }
}

async function initializeInternal() {
  if (client || initializing) {
    logger.info({ status: whatsappStatus }, "WhatsApp client already created; skipping duplicate initialization");
    return client;
  }

  initializing = true;
  whatsappStatus = STATUS.STARTING;
  logger.info("WhatsApp client initialization started");
  client = createClient();

  client.on("qr", async (qr) => {
    whatsappStatus = STATUS.QR_REQUIRED;
    currentQrDataUrl = await qrcode.toDataURL(qr);
    logger.info("WhatsApp QR received");
  });

  client.on("authenticated", () => {
    // whatsapp-web.js is known to fire authenticated/ready more than once
    // during initial sync; only act (and log) on the first occurrence so
    // duplicate events don't spam logs or reset already-good state.
    if (whatsappStatus === STATUS.AUTHENTICATED || whatsappStatus === STATUS.READY) {
      return;
    }
    whatsappStatus = STATUS.AUTHENTICATED;
    currentQrDataUrl = "";
    logger.info("WhatsApp authenticated");
  });

  client.on("auth_failure", (message) => {
    whatsappStatus = STATUS.QR_REQUIRED;
    cachedGroupId = "";
    cachedGroupName = "";
    stopHealthCheck();
    logger.error({ message }, "WhatsApp auth_failure");
  });

  client.on("ready", async () => {
    if (whatsappStatus === STATUS.READY) {
      return;
    }
    whatsappStatus = STATUS.READY;
    currentQrDataUrl = "";
    logger.info("WhatsApp client ready");
    startHealthCheck();

    if (String(process.env.SEND_ZOOM_REPORT_TEST_ON_READY || "").trim().toLowerCase() === "true") {
      const testContact = String(process.env.ZOOM_REPORT_TEST_CONTACT || "").trim();
      const markerPath = path.join(sessionPath(), "zoom-report-test-20260930.attempted");
      if (testContact && !fs.existsSync(markerPath)) {
        try {
          fs.writeFileSync(markerPath, new Date().toISOString(), "utf8");
          const result = await sendContactMessage({
            contact: testContact,
            message: [
              "TEST - MERIDIAN CONVENTION CENTER",
              "",
              "Zoom Staff Daily Report - TEST ONLY",
              "",
              "This is a test of the automatic end-of-day Zoom report system.",
              "Work window: 9:30 AM ET to actual meeting end",
              "Flexible break allowance: 1 hour",
              "",
              "Staff tracked: Jas, Kim T, Maria, Sasi, Padma, OFFICE, Kevin.",
              "",
              "No real attendance or camera figures are included in this test."
            ].join("\n")
          });
          logger.info(
            { contact: testContact, messageId: result.messageId },
            "Zoom report test message sent"
          );
        } catch (error) {
          logger.error(
            { contact: testContact, error: error.message, state: error.state },
            "Zoom report test message failed"
          );
        }
      }
    }
  });

  // change_state reflects whatsapp-web.js's own internal WAState (from the
  // live page), which can diverge from our event-driven whatsappStatus.
  // Bad states (conflict/unpaired/blocked) are treated as an immediate
  // disconnect instead of waiting for the next health-check tick or for a
  // `disconnected` event that may never come.
  client.on("change_state", (state) => {
    logger.info({ state }, "WhatsApp state changed");
    if (UNHEALTHY_WA_STATES.has(state)) {
      markDisconnected(`change_state=${state}`);
      destroyExistingClient(`change_state=${state}`).catch((error) => {
        logger.warn({ error: error.message }, "Unable to destroy client after bad change_state");
      });
    }
  });

  client.on("message", async (message) => {
    try {
      if (!message || message.fromMe) {
        return;
      }
      const from = String(message.from || "");
      const author = String(message.author || "");
      const body = String(message.body || "").trim();
      if (!body) {
        return;
      }
      const rawSenderId = author || from;
      const lid = isLidId(rawSenderId) ? normalizeMessageContact(rawSenderId) : "";
      const resolvedPhone = lid ? await resolveSenderPhone(rawSenderId) : "";
      // "contact" keeps its historical meaning (the identity every existing
      // consumer reads first) but now prefers a positively resolved phone
      // number over raw @lid digits, which were never a phone number to
      // begin with - falls back to the previous raw-digits behavior only
      // when resolution isn't possible, so nothing regresses for senders
      // that were never lid-based.
      const contact = resolvedPhone || normalizeMessageContact(rawSenderId);
      const record = {
        id: message.id && message.id._serialized ? message.id._serialized : "",
        from,
        author,
        senderId: rawSenderId,
        lid,
        resolvedPhone,
        contact,
        body,
        type: message.type || "",
        receivedAt: new Date(Number(message.timestamp || 0) * 1000 || Date.now()).toISOString(),
      };
      appendInboundMessage(record);
      logger.info(
        { contact, lid: lid || undefined, resolvedPhone: resolvedPhone || undefined, preview: body.slice(0, 120) },
        "WhatsApp inbound message saved"
      );
    } catch (error) {
      logger.warn(
        { error: error.message, stack: error.stack },
        "Unable to save WhatsApp inbound message"
      );
    }
  });

  client.on("disconnected", (reason) => {
    markDisconnected(`disconnected event: ${reason}`);
    client = undefined;
  });

  client.on("loading_screen", (percent, message) => {
    logger.info({ percent, message }, "WhatsApp loading");
  });

  const dirPath = sessionUserDataDir();
  try {
    if (removeStaleSingletonLocks(dirPath)) {
      logger.info({ dirPath }, "Cleared stale Chromium profile lock before launch");
    }
  } catch (error) {
    logger.warn(
      { error: error.message, stack: error.stack, dirPath },
      "Unable to check/clear Chromium profile lock; continuing with launch attempt"
    );
  }

  const failedClient = client;
  try {
    logger.info("Calling whatsapp-web.js client.initialize()");
    await client.initialize();
    logger.info({ status: whatsappStatus }, "whatsapp-web.js client.initialize() returned");
    return client;
  } catch (error) {
    logger.error(
      { error: error.message, stack: error.stack },
      "WhatsApp initialization failed"
    );
    whatsappStatus = STATUS.DISCONNECTED;
    client = undefined;
    cachedGroupId = "";
    cachedGroupName = "";
    currentQrDataUrl = "";
    stopHealthCheck();

    // A partially-launched browser (Chromium started, then the page/session
    // setup failed) can otherwise be left running as an orphan holding the
    // profile lock, which would make every subsequent attempt fail the same
    // way even after this one gives up. destroy() is safe to call here: it
    // only closes the browser process if one is connected and never touches
    // the saved LocalAuth session data (that's a separate, never-called-here
    // logout() method).
    try {
      await failedClient.destroy();
    } catch (destroyError) {
      logger.warn(
        { error: destroyError.message, stack: destroyError.stack },
        "Unable to clean up browser process after failed initialization"
      );
    }

    throw error;
  } finally {
    initializing = false;
  }
}

function clearRetryTimer() {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
}

function scheduleRetry() {
  if (retryTimer) {
    // A retry is already pending; let it run rather than stacking another
    // one on top (this is what keeps a burst of failures from turning into
    // overlapping retry loops).
    return;
  }
  const delayMs = retryDelayMs;
  logger.warn({ delayMs }, "WhatsApp initialization retry scheduled");
  retryTimer = setTimeout(() => {
    retryTimer = null;
    initializeWithRetry();
  }, delayMs);
  if (typeof retryTimer.unref === "function") {
    retryTimer.unref();
  }
  retryDelayMs = Math.min(retryDelayMs * 2, INIT_MAX_RETRY_DELAY_MS);
}

// Used for the initial startup attempt so a launch failure (e.g. a transient
// Chromium/profile problem) doesn't just get logged once and left for a
// human to notice and fix via the /qr page. Backs off exponentially between
// attempts (capped) instead of hammering Chromium immediately again. Manual
// reinitialization via /qr still goes through initializeWhatsApp() directly
// and is unaffected by this loop.
async function initializeWithRetry() {
  clearRetryTimer();
  try {
    await initializeWhatsApp();
    retryDelayMs = INIT_RETRY_DELAY_MS;
  } catch (error) {
    scheduleRetry();
  }
}

function buildImageMedia(imageBase64, imageFilename = "staff-schedule.png") {
  const data = String(imageBase64 || "").trim();
  if (!data) {
    return null;
  }
  const cleanData = data.includes(",") ? data.split(",").pop() : data;
  const filename = imageFilename || "staff-schedule.png";
  const mimeType = /\.jpe?g$/i.test(filename) ? "image/jpeg" : "image/png";
  return new MessageMedia(mimeType, cleanData, filename);
}

async function sendGroupMessage({ group, message, imageBase64, imageFilename, singleAttempt=false, resolvedGroupId }) {
  const readyClient = requireReadyClient();

  const allowed = allowedGroupName();
  if (group !== allowed) {
    const error = new Error("Unauthorized group name.");
    error.statusCode = 400;
    throw error;
  }

  let groupId = singleAttempt ? resolvedGroupId : await findGroupId();
  if (!groupId) {
    const error = new Error("WhatsApp group not found.");
    error.statusCode = 404;
    throw error;
  }

  try {
    const media = buildImageMedia(imageBase64, imageFilename);
    const sentMessage = media
      ? await readyClient.sendMessage(groupId, media, { caption: message })
      : await readyClient.sendMessage(groupId, message);
    const messageId = sentMessage && sentMessage.id ? sentMessage.id._serialized : "";
    if(singleAttempt && !messageId)throw new Error("WhatsApp send result is uncertain.");
    logger.info({ group, groupId, messageId }, "WhatsApp group message sent");
    return {
      messageId,
      sentAt: new Date().toISOString(),
    };
  } catch (firstError) {
    if(singleAttempt){const error=new Error("WhatsApp send result is uncertain; check the group before repeating.");error.statusCode=502;error.state="SEND_ATTEMPTED_UNCONFIRMED";throw error;}
    logger.warn({ error: firstError.message, stack: firstError.stack, group }, "Send failed; refreshing group cache");
    groupId = await findGroupId({ forceRefresh: true });
    if (!groupId) {
      const error = new Error("WhatsApp group not found.");
      error.statusCode = 404;
      throw error;
    }

    const media = buildImageMedia(imageBase64, imageFilename);
    const sentMessage = media
      ? await readyClient.sendMessage(groupId, media, { caption: message })
      : await readyClient.sendMessage(groupId, message);
    const messageId = sentMessage && sentMessage.id ? sentMessage.id._serialized : "";
    logger.info({ group, groupId, messageId }, "WhatsApp group message sent after cache refresh");
    return {
      messageId,
      sentAt: new Date().toISOString(),
    };
  }
}

function normalizeContactTarget(contact) {
  const value = String(contact || "").trim();
  if (!value) {
    return "";
  }
  if (value.endsWith("@c.us") || value.endsWith("@g.us") || value.endsWith("@lid")) {
    return value;
  }
  const digits = value.replace(/[^\d]/g, "");
  if (!digits) {
    return "";
  }
  return digits;
}

// Deliberately resolves to AT MOST ONE contact id. This used to also
// resolve a @lid candidate via getNumberId() and try it as a fallback if
// the phone-based (@c.us) send looked like it failed - but every candidate
// is a REAL client.sendMessage() call, and "looked like it failed" is not
// reliable (WhatsApp's own false-negative behavior is the whole reason the
// old retry/fallback logic existed). Confirmed in production on
// 2026-08-19: one "Send to Jawa" click resolved two candidates
// (@c.us and @lid), both reported "no chat created", and Jawa received the
// message twice anyway - both sends had actually gone through. One click
// must never be able to produce more than one real send, so there is only
// ever one candidate now. @c.us (phone-number-based) is what
// whatsapp-web.js requires to *create* a brand-new chat, so it is the one
// used here.
async function resolveContactIds(contact) {
  const normalized = normalizeContactTarget(contact);
  if (!normalized) {
    return [];
  }
  if (normalized.endsWith("@c.us") || normalized.endsWith("@g.us") || normalized.endsWith("@lid")) {
    return [normalized];
  }

  // getNumberId() is a lookup only; it does not send anything. Using the
  // WID WhatsApp itself returns is safer than blindly manufacturing @c.us,
  // while preserving the exactly-one-send guarantee below.
  if (client && typeof client.getNumberId === "function") {
    try {
      const wid = await withTimeout(
        client.getNumberId(normalized),
        RESOLVE_CONTACT_TIMEOUT_MS,
        "getNumberId()"
      );
      const serialized = wid && wid._serialized ? String(wid._serialized) : "";
      if (serialized) {
        return [serialized];
      }
      if (wid === null) {
        return [];
      }
    } catch (error) {
      logger.warn(
        { contact: normalized, error: error.message },
        "WhatsApp number lookup failed; using canonical phone WID"
      );
    }
  }

  return [`${normalized}@c.us`];
}

function messageSerializedId(message) {
  return message && message.id && message.id._serialized ? message.id._serialized : "";
}

// The raw WhatsApp message id (a string like "3EB0...") is assigned
// independent of the chat/remote key, so it stays reliable even for @lid
// contacts where _serialized construction is broken in this library
// version.
function rawMessageId(message) {
  return message && message.id ? String(message.id.id || "") : "";
}

function outgoingRemoteId(message) {
  if (!message) {
    return "";
  }
  if (message.to) {
    return String(message.to);
  }
  if (message.id && message.id.remote) {
    return String(message.id.remote);
  }
  if (message.id && message.id._serialized) {
    const serialized = String(message.id._serialized);
    const parts = serialized.split("_");
    return parts.length > 1 ? parts[parts.length - 1] : "";
  }
  return "";
}

function watchOutgoingMessageCreate(contactId, expectedText, timeoutMs) {
  let handler;
  let timer;
  let settled = false;
  let resolvePromise;

  const cleanup = () => {
    if (handler && client && typeof client.off === "function") {
      client.off("message_create", handler);
    }
    if (timer) {
      clearTimeout(timer);
    }
  };

  const promise = new Promise((resolve) => {
    resolvePromise = resolve;
    handler = (created) => {
      if (!created || created.fromMe !== true) {
        return;
      }
      const remote = outgoingRemoteId(created);
      if (
        normalizeMessageContact(remote) !== normalizeMessageContact(contactId)
        || String(created.body || "").trim() !== String(expectedText || "").trim()
      ) {
        return;
      }
      settled = true;
      cleanup();
      resolve(created);
    };
    timer = setTimeout(() => {
      settled = true;
      cleanup();
      resolve(null);
    }, timeoutMs);
    if (client && typeof client.on === "function") {
      client.on("message_create", handler);
    } else {
      clearTimeout(timer);
      settled = true;
      resolve(null);
    }
  });

  return {
    promise,
    cancel() {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolvePromise(null);
    },
  };
}

const MESSAGE_ACK = {
  ERROR: -1,
  PENDING: 0,
  SERVER: 1,
};

// Chat-history verification (getChatById) is broken for @lid contacts, and
// "sendMessage() didn't throw" turned out to be an unreliable signal too -
// it can resolve even when WhatsApp never actually delivers the message.
// message_ack is WhatsApp's own delivery signal: ACK_SERVER (1) or higher
// means the server actually accepted the message, which is the only signal
// here we can trust as real confirmation. No ack (or ACK_ERROR) means the
// send did not go through, regardless of what sendMessage() resolved with.
function waitForMessageAck(rawId, timeoutMs) {
  return new Promise((resolve) => {
    if (!client || typeof client.on !== "function" || !rawId) {
      resolve(false);
      return;
    }
    let settled = false;
    const finish = (result) => {
      if (settled) {
        return;
      }
      settled = true;
      if (typeof client.off === "function") {
        client.off("message_ack", handler);
      }
      clearTimeout(timer);
      resolve(result);
    };
    const handler = (message, ack) => {
      if (rawMessageId(message) !== rawId) {
        return;
      }
      if (ack === MESSAGE_ACK.ERROR) {
        finish(false);
        return;
      }
      if (ack >= MESSAGE_ACK.SERVER) {
        finish(true);
      }
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    client.on("message_ack", handler);
  });
}

async function resolvePayrollGroup(employee, phone) {
  const ready = requireReadyClient();
  const groupId = await withTimeout(
    require('./payrollGroups').findPayrollGroup(ready, await listGroups(), employee, phone),
    15000, 'Payroll group lookup'
  );
  const contacts = phone ? {[employee]:phone} : {};
  return resolveGroupMembers(ready, groupId, "Payroll", [employee], contacts);
}

// Before a reminder, reconcile the saved inbox against the verified group's chat.
async function payrollHistory(groupId, since) {
  const ready = requireReadyClient();
  const chat = await ready.getChatById(groupId);
  if (!chat?.isGroup || chat.id?._serialized !== groupId) throw new Error("Payroll chat could not be verified.");
  const start = Date.parse(since);
  for (const limit of [100, 500, 2000]) {
    const messages = await withTimeout(chat.fetchMessages({limit}), 8000, "Payroll history");
    if (!messages.some(m => m.timestamp > 0 && m.timestamp * 1000 <= start)) {
      if (messages.length < limit) break;
      continue;
    }
    return messages.filter(m => !m.fromMe && m.from === groupId && m.timestamp * 1000 >= start && m.author && m.body)
      .map(m => ({id:m.id?._serialized, author:m.author, body:m.body, receivedAt:new Date(m.timestamp * 1000).toISOString()}));
  }
  throw new Error("Payroll history did not cover the original request.");
}

async function resolveExecutionGroup(preferredContacts = {}, names = ["Jawa", "Kim"]) {
  const ready = requireReadyClient();
  const available = await listGroups();
  const exact = available.filter(group => group.name.trim().toLowerCase() === "execution");
  const groups = exact.length ? exact : available.filter(group =>
    /\bexecution\b/i.test(group.name) && !/\b(old|archive|test|training)\b/i.test(group.name));
  if (groups.length !== 1) {
    logger.warn({exactMatches:exact.length, executionMatches:groups.length},
      "Execution WhatsApp group could not be uniquely identified");
    throw new Error("Select one WhatsApp group named Execution.");
  }
  return resolveGroupMembers(ready, groups[0].id, "Execution", names, preferredContacts);
}

async function resolveWebsiteGroup(contacts = {}, tag = false, names = ["Maria","Marcus"], bestEffort = false) {
  const groups = await listGroups();
  const matches = groups.filter(group => {
    const title = group.name.normalize("NFKC").toLowerCase()
      .replace(/[\s\p{Dash_Punctuation}\p{Format}]+/gu, "");
    return title.replace(/📈\uFE0F?$/u, "") === "websiteeventa";
  });
  if (matches.length !== 1) {
    logger.warn({matchCount: matches.length, groupCount: groups.length}, "Website-Eventa group lookup requires attention");
    throw new Error("Could not identify one Website-Eventa group.");
  }
  const groupId = matches[0].id;
  if (!tag) return {groupId, mentions:[]};
  const ready = requireReadyClient();
  if (!bestEffort) return resolveGroupMembers(ready, groupId, "Website-Eventa", names, contacts);
  const mentions = [], missingMentions = [];
  for (const name of names) {
    try {
      const result = await resolveGroupMembers(ready, groupId, "Website-Eventa", [name], contacts);
      mentions.push(...result.mentions);
    } catch (error) {
      if (error.message !== "Could not verify " + name + "'s WhatsApp membership in Website-Eventa.") throw error;
      missingMentions.push(name);
    }
  }
  return {groupId, mentions:[...new Set(mentions)], missingMentions};
}

async function resolveSalesGroup(preferredContacts = {}, allowMariaOnly = false, jawaOnly = false) {
  const ready = requireReadyClient();
  const sales = (await listGroups()).filter(g => g.name.trim().toLowerCase() === "sales");
  if (sales.length !== 1) throw new Error("Could not identify one Sales group.");
  if (jawaOnly) return resolveGroupMembers(ready, sales[0].id, "Sales", ["Jawa"], preferredContacts);
  try {
    return await resolveGroupMembers(ready, sales[0].id, "Sales", ["Maria", "Marcus"], preferredContacts);
  } catch (error) {
    // Existing-client questions still go to the intended Sales group when the
    // supplied Marcus phone is not in it. Keep the readiness check strict.
    if (!allowMariaOnly || error.message !== "Could not verify Marcus's WhatsApp membership in Sales.") throw error;
    const result = await resolveGroupMembers(ready, sales[0].id, "Sales", ["Maria"], preferredContacts);
    return {...result, missingMentions:["Marcus"]};
  }
}

async function resolveGroupMembers(ready, groupId, groupName, names, preferredContacts) {
  const chat = await ready.getChatById(groupId);
  const contacts = await Promise.all((chat.participants || []).map(async participant => {
    const id = participant.id._serialized;
    try { return { id, contact: await ready.getContactById(id) }; }
    catch { return { id, contact: {} }; }
  }));
  let phoneIds = new Map();
  if (typeof ready.getContactLidAndPhone === "function") {
    try {
      const mapping = await ready.getContactLidAndPhone([...new Set([
        ...contacts.map(row => row.id),
        ...Object.values(preferredContacts)
          .filter(value => typeof value === "string" && /^[+0-9(). -]+$/.test(value.trim()))
          .map(value => {
            const digits = value.replace(/\D/g, "");
            return (digits.length === 10 ? "1" + digits : digits) + "@c.us";
          })
      ])]);
      phoneIds = new Map(mapping.filter(entry => entry.lid && entry.pn).map(entry =>
        [entry.lid, String(entry.pn).split("@")[0]]));
    } catch { /* Phone identities already readable from contacts remain usable. */ }
  }
  const phoneKey = value => String(value || "").split("@")[0].replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
  const payrollAuthors = new Set();
  const mentions = await Promise.all(names.map(async name => {
    const configured = String(preferredContacts[name] || "").trim();
    const targetNumber = /^[+0-9(). -]+$/.test(configured) ? phoneKey(configured) : "";
    const targetName = (targetNumber ? name : configured || name).toLowerCase();
    const matchingIds = new Set();
    let registered = false;
    if (targetNumber && ["Sales","Payroll","Execution","Website-Eventa"].includes(groupName)) {
      const digits = configured.replace(/\D/g, "");
      const pn = (digits.length === 10 ? "1" + digits : digits) + "@c.us";
      matchingIds.add(pn);
      // A bulk LID lookup rejects in full when even one other participant
      // cannot be resolved. Resolve the staff member's own phone separately.
      try {
        const wid = await ready.getNumberId(pn);
        if (wid?._serialized) {matchingIds.add(wid._serialized); registered = true;}
      } catch { /* Group metadata can still establish the match. */ }
      try {
        for (const pair of await ready.getContactLidAndPhone([pn])) {
          if (phoneKey(pair.pn) === targetNumber && pair.lid) matchingIds.add(pair.lid);
        }
      } catch { /* Try each remaining member without losing successful lookups. */ }
    }
    let matches = contacts.filter(({id, contact}) => {
      if (targetNumber) {
        const numbers = [id.endsWith("@c.us") ? id : "", extractResolvedPhone(contact, id), phoneIds.get(id)].map(phoneKey);
        return matchingIds.has(id) || numbers.includes(targetNumber);
      }
      return [contact.name, contact.pushname, contact.shortName].some(value => {
        const normalized = String(value || "").toLowerCase().trim();
        return normalized === targetName || (targetName === name.toLowerCase() && normalized.split(/[^a-z]+/).includes(targetName));
      });
    });
    if (!matches.length && targetNumber && ["Sales","Payroll","Execution","Website-Eventa"].includes(groupName) && ready.getContactLidAndPhone) {
      const checked = await Promise.allSettled(contacts.filter(row => row.id.endsWith("@lid")).map(async row => {
        const [pair] = await ready.getContactLidAndPhone([row.id]);
        return pair && phoneKey(pair.pn) === targetNumber ? row : null;
      }));
      matches = checked.filter(x => x.status === "fulfilled" && x.value).map(x => x.value);
    }
    if (matches.length !== 1) {
      if (groupName === "Sales") logger.warn({member:name, providedNumber:Boolean(targetNumber), registered,
        resolvedIds:matchingIds.size, matches:matches.length, participants:contacts.length}, "Eventa Sales member verification");
      throw new Error(`Could not verify ${name}'s WhatsApp membership in ${groupName}.`);
    }
    if (groupName === "Payroll") {
      const member = matches[0].id;
      payrollAuthors.add(member);
      for (const id of matchingIds) payrollAuthors.add(id);
      for (const [lid, pn] of phoneIds) {
        if (member === lid || (targetNumber && phoneKey(pn) === targetNumber)) {
          payrollAuthors.add(lid);
          payrollAuthors.add(pn + "@c.us");
        }
      }
    }
    return matches[0].id;
  }));
  if (new Set(mentions).size !== names.length) throw new Error("The mentions must identify distinct staff members.");
  return groupName === "Payroll" ? {groupId, mentions, replyAuthors:[...payrollAuthors]} : {groupId, mentions};
}

// Inspect only our own report in the already verified Sales chat. No chat
// history, media bytes or participant identifiers leave the gateway.
async function salesBriefReceipt(groupId, messageId, { diagnostics = true } = {}) {
  const ready = requireReadyClient();
  const message = await withTimeout(ready.getMessageById(messageId), 8000, "Sales report lookup");
  if (!message) return { found: false };
  if (!message.fromMe || message.to !== groupId || message.id?._serialized !== messageId) {
    throw new Error("Sales report identity mismatch");
  }
  const [info, media] = await Promise.all([
    withTimeout(message.getInfo(), 9500, "Sales report receipt").catch(() => null),
    diagnostics && message.hasMedia
      ? withTimeout(message.downloadMedia(), 10000, "Sales report attachment").catch(() => null)
      : null
  ]);
  const receipt = {
    found: true, ack: Number.isInteger(message.ack) ? message.ack : null,
    type: message.type, hasMedia: Boolean(message.hasMedia),
    readableImage: media ? Boolean(media.data && media.mimetype?.startsWith("image/")) : null,
    deliveredCount: Array.isArray(info?.delivery) ? info.delivery.length : null,
    readCount: Array.isArray(info?.read) ? info.read.length : null,
    deliveryRemaining: Number.isInteger(info?.deliveryRemaining) ? info.deliveryRemaining : null
  };
  if (diagnostics && message.ack === -1) {
    const raw = message.rawData || {};
    const code = raw.sendErrorCode ?? raw.errorCode ?? raw.deviceSentMessageErrorCode;
    if (Number.isInteger(code)) receipt.sendErrorCode = code;
    receipt.group = await salesPostingStatus(groupId).catch(() => null);
  }
  return receipt;
}

function salesPostingStatus(groupId) {
  return withTimeout(readSalesPostingStatus(requireReadyClient(), groupId), 7000, "Sales posting status");
}

async function readSalesPostingStatus(ready, groupId) {
  const group = await ready.getChatById(groupId);
  if (group?.id?._serialized !== groupId || !group.isGroup) return null;
  const userId = value => {
    const raw = typeof value === "string" ? value :
      value?._serialized || value?.$1 || (value?.user && value?.server ? value.user+"@"+value.server : "");
    return raw.replace(/:\d+(?=@)/, "").replace(/@s\.whatsapp\.net$/, "@c.us");
  };
  const own = userId(ready.info?.wid);
  const members = group.participants;
  const ownIds = new Set([own].filter(Boolean));
  if (own && !members?.some(p => ownIds.has(userId(p.id)))) {
    try {
      const [pair] = await ready.getContactLidAndPhone([own]);
      for (const id of [pair?.pn, pair?.lid]) if (id) ownIds.add(userId(id));
    } catch { /* Keep membership unknown if the sender's second identity is unavailable. */ }
  }
  const member = members?.find(p => ownIds.has(userId(p.id)));
  const knownDomains = new Set([...ownIds].map(id => id.split("@")[1]));
  const allComparable = Array.isArray(members) && members.length > 0 &&
    members.every(p => knownDomains.has(userId(p.id).split("@")[1]));
  const metadata = group.groupMetadata || {};
  return {
    participants: Array.isArray(members) ? members.length : null,
    senderMember: member ? true : allComparable ? false : null,
    senderAdmin: member ? Boolean(member.isAdmin || member.isSuperAdmin) : null,
    readOnly: group.isReadOnly ?? null,
    adminsOnly: metadata.announce ?? null,
    lidAddressing: metadata.isLidAddressingMode ?? null
  };
}

async function sendContactMessage({ contact, message, imageBase64, imageFilename, mentions, imageAsDocument = false }) {
  const readyClient = requireReadyClient();

  const media = buildImageMedia(imageBase64, imageFilename);
  let contactIds;
  if (media) {
    const normalized = normalizeContactTarget(contact);
    if (normalized && !normalized.endsWith("@c.us") && !normalized.endsWith("@g.us") && !normalized.endsWith("@lid")) {
      contactIds = [`${normalized}@c.us`];
    } else {
      contactIds = normalized ? [normalized] : [];
    }
  } else {
    contactIds = await resolveContactIds(contact);
  }
  if (!contactIds.length) {
    const error = new Error("WhatsApp contact not found.");
    error.statusCode = 404;
    throw error;
  }
  const contactId = contactIds[0];

  // Exactly one client.sendMessage() call - no retry, no second candidate
  // id. Every attempt here is a real WhatsApp send; retrying it and/or
  // trying a second candidate id is exactly what caused one "Send to Jawa"
  // click to produce 4 real sends on 2026-08-18 and 2 on 2026-08-19 (the
  // gateway's own false-negative behavior - reporting failure even when
  // the send actually went through - means every extra attempt is a real
  // risk of an extra real delivery, not a safe retry of a truly-failed
  // send). getChatById()-based chat-history verification has also proven
  // unreliable in production, and sendMessage() not throwing is NOT
  // reliable evidence of delivery either. message_ack is WhatsApp's own
  // delivery signal; only that (ACK_SERVER or higher) counts as real
  // confirmation.
  const createTimeoutMs = Number(process.env.WHATSAPP_MESSAGE_CREATE_TIMEOUT_MS || 12000);

  // Register before sendMessage(): current whatsapp-web.js can successfully
  // send a message but resolve sendMessage() as undefined. message_create is
  // emitted separately for the outgoing message and lets us recover the
  // message id without making a second real send attempt.
  const createdWatcher = watchOutgoingMessageCreate(contactId, message, createTimeoutMs);
  let sentMessage;
  try {
    if (media) {
      // Group reports render as inline images. Keep the existing document
      // upload path for individual chats, which avoids their LID media bug.
      // Dispatch once only; never retry a media send as another format.
      sentMessage = await readyClient.sendMessage(contactId, media, {
        caption: message,
        ...(mentions ? {mentions} : {}),
        sendMediaAsDocument: imageAsDocument || !contactId.endsWith("@g.us"),
      });
    } else {
      sentMessage = await readyClient.sendMessage(contactId, message, mentions ? { mentions } : undefined);
    }
  } catch (error) {
    createdWatcher.cancel();
    throw error;
  }

  const directMessageId = messageSerializedId(sentMessage);
  if (directMessageId) {
    createdWatcher.cancel();
    logger.info({ contact, contactId, messageId: directMessageId }, "WhatsApp contact message sent");
    return {
      messageId: directMessageId,
      contactId,
      sentAt: new Date().toISOString(),
    };
  }

  let rawId = rawMessageId(sentMessage);
  if (!rawId) {
    const createdMessage = await createdWatcher.promise;
    const createdSerializedId = messageSerializedId(createdMessage);
    rawId = rawMessageId(createdMessage);
    const recoveredId = createdSerializedId || rawId;
    if (recoveredId) {
      logger.info(
        { contact, contactId, messageId: recoveredId },
        "WhatsApp contact message confirmed through message_create fallback"
      );
      return {
        messageId: recoveredId,
        contactId,
        sentAt: new Date().toISOString(),
      };
    }

    logger.error(
      { contact, contactId, reason: "sendMessage returned no id and no matching message_create event" },
      "WhatsApp contact send unconfirmed"
    );
    const error = new Error("WhatsApp could not positively confirm the contact message send.");
    error.statusCode = 502;
    error.state = SEND_ATTEMPTED_UNCONFIRMED;
    throw error;
  }
  createdWatcher.cancel();

  const ackTimeoutMs = Number(process.env.WHATSAPP_LID_ACK_TIMEOUT_MS || 20000);
  const acknowledged = await waitForMessageAck(rawId, ackTimeoutMs);
  if (acknowledged) {
    logger.info({ contact, contactId, messageId: rawId }, "WhatsApp contact message sent and acknowledged by server");
    return {
      messageId: rawId,
      contactId,
      sentAt: new Date().toISOString(),
    };
  }

  logger.warn(
    { contact, contactId, rawId },
    "No message_ack received within timeout; a message was dispatched but unconfirmed"
  );
  const error = new Error("WhatsApp could not positively confirm the contact message send.");
  error.statusCode = 502;
  error.state = SEND_ATTEMPTED_UNCONFIRMED;
  throw error;
}

module.exports = {
  initialize: initializeWhatsApp,
  initializeWhatsApp,
  initializeWithRetry,
  getStatus,
  getSenderIdentity,
  getQrDataUrl,
  listGroups,
  resolvePayrollGroup,
  payrollHistory,
  resolveExecutionGroup,
  resolveSalesGroup,
  resolveWebsiteGroup,
  salesBriefReceipt,
  salesPostingStatus,
  listInboundMessages,
  appendInboundMessage,
  sendGroupMessage,
  sendContactMessage,
  _STATUS: STATUS,
  SEND_ATTEMPTED_UNCONFIRMED,
  // Exposed for unit testing only - pure filesystem/process helpers with no
  // dependency on the module's internal WhatsApp client state.
  _internal: {
    isProcessAlive,
    removeStaleSingletonLocks,
    sessionUserDataDir,
    isLidId,
    resolveSenderPhone,
    extractResolvedPhone,
    normalizeMessageContact,
    resolveContactIds,
    markDisconnected,
    __hasRetryTimer() {
      return Boolean(retryTimer);
    },
    __clearRetryTimer: clearRetryTimer,
    // Test-only hook so sendContactMessage()'s real send logic (including
    // the "exactly one client.sendMessage() call" guarantee) can be
    // exercised against a fake client, without needing a real WhatsApp
    // session. Never called outside tests.
    __setTestClient(fakeClient, status) {
      client = fakeClient;
      whatsappStatus = status || STATUS.READY;
    },
  },
};

