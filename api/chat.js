
import admin from "firebase-admin";

// ======================================================
// AGENT X 0.9.7 GLOBAL
// REAL CUSTOMER ENGINE
// Firebase + Groq + Firecrawl + CRM + Cloud Memory
// ======================================================

const VERSION = "0.9.7";
const MODEL = "openai/gpt-oss-120b";

const MAX_MESSAGES = 8;
const MAX_USER_MESSAGE = 1800;
const MAX_WEB_RESULTS = 5;
const MAX_WEB_TEXT = 650;
const MAX_MEMORY = 1200;
const MAX_COMPLETION_TOKENS = 1800;
const MAX_CRM_SCAN = 100;
const MAX_PROSPECT_CANDIDATES = 5;

// Site-uri de directoare și platforme de listare.
// Pot fi folosite pentru descoperire, dar nu drept site oficial.
const DIRECTORY_HOSTS = [
  "clutch.co",
  "themanifest.com",
  "semrush.com",
  "seranking.com",
  "revenuebase.ai",
  "gelbeseiten.de",
  "kompass.com",
  "yelp.com",
  "yellowpages.com",
  "google.com",
  "facebook.com",
  "instagram.com",
  "linkedin.com",
  "wikipedia.org",
  "crunchbase.com",
  "trustpilot.com",
  "yell.com",
  "hotfrog.com",
  "europages.com",
  "companyhouse.de"
];

const DEFAULT_POLICY = {
  scope: "GLOBAL",
  maxContractValue: 100000,
  currency: "EUR",
  autonomousResearch: true,
  autonomousLeadDiscovery: true,
  autonomousOfferPreparation: true,
  autonomousNegotiation: true,
  autonomousOutreach: false,
  autonomousContractAcceptance: false,
  requiresLegalMandate: true,
  prohibitedActions: [
    "credite",
    "împrumuturi",
    "transferuri bancare",
    "plăți",
    "garanții financiare",
    "asumarea de datorii",
    "clauze contractuale neobișnuite"
  ]
};

// ======================================================
// 1. FIREBASE ADMIN
// ======================================================

function getFirebaseAdmin() {
  if (admin.apps.length) return admin.app();

  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;

  if (!raw) {
    throw new Error("Lipsește FIREBASE_SERVICE_ACCOUNT.");
  }

  let serviceAccount;

  try {
    serviceAccount = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      "FIREBASE_SERVICE_ACCOUNT nu conține JSON valid: " +
      error.message
    );
  }

  if (serviceAccount.private_key) {
    serviceAccount.private_key =
      serviceAccount.private_key.replace(/\\n/g, "\n");
  }

  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
  });

  return admin.app();
}

function getDb() {
  getFirebaseAdmin();
  return admin.firestore();
}

async function verifyUser(req) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ")
    ? header.slice(7)
    : "";

  if (!token) {
    throw new Error("Lipsește tokenul Firebase.");
  }

  return admin.auth().verifyIdToken(token);
}

function getWorkspace(uid) {
  return getDb()
    .collection("agent_x_users")
    .doc(uid)
    .collection("private")
    .doc("workspace");
}

async function ensureWorkspace(uid) {
  const ref = getWorkspace(uid);
  const snap = await ref.get();

  if (!snap.exists) {
    await ref.set({
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      goals: [],
      activity_log: [],
      memorySummary: "",
      settings: {
        version: VERSION
      }
    }, { merge: true });
  }

  return ref;
}

// ======================================================
// 2. UTILITARE
// ======================================================

function clip(value, max = 1000) {
  return String(value || "").slice(0, max);
}

function cleanText(value, max = 1000) {
  return String(value || "")
    .replace(/\u0000/g, "")
    .trim()
    .slice(0, max);
}

function normalizeUrl(value) {
  try {
    const url = new URL(String(value || "").trim());

    if (!["http:", "https:"].includes(url.protocol)) {
      return "";
    }

    url.hash = "";
    url.search = "";

    return url.toString().replace(/\/$/, "").toLowerCase();
  } catch {
    return "";
  }
}

function getHost(value) {
  try {
    return new URL(value)
      .hostname
      .replace(/^www\./, "")
      .toLowerCase();
  } catch {
    return "";
  }
}

function isDirectoryHost(host) {
  const normalized = String(host || "")
    .replace(/^www\./, "")
    .toLowerCase();

  return DIRECTORY_HOSTS.some(domain =>
    normalized === domain || normalized.endsWith("." + domain)
  );
}

function normalizeName(value) {
  return String(value || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function meaningfulTokens(value) {
  const ignored = new Set([
    "the", "and", "for", "with", "from",
    "company", "companies", "group",
    "services", "solutions", "agency",
    "gmbh", "ltd", "limited", "inc",
    "llc", "srl", "sa", "ag", "bv",
    "oy", "ab", "firma", "official",
    "website", "homepage"
  ]);

  return normalizeName(value)
    .split(" ")
    .filter(token =>
      token.length > 2 && !ignored.has(token)
    );
}

function nameMatchesSource(name, sourceText) {
  const tokens = meaningfulTokens(name);
  const sourceTokens = new Set(meaningfulTokens(sourceText));

  if (!tokens.length) return false;

  const matches = tokens.filter(token =>
    sourceTokens.has(token)
  );

  return matches.length >= Math.max(
    1,
    Math.ceil(tokens.length * 0.6)
  );
}

function safeJsonParse(text) {
  if (!text) return null;

  const raw = String(text)
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  try {
    return JSON.parse(raw);
  } catch {}

  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");

  if (start >= 0 && end > start) {
    try {
      return JSON.parse(raw.slice(start, end + 1));
    } catch {}
  }

  const arrayStart = raw.indexOf("[");
  const arrayEnd = raw.lastIndexOf("]");

  if (arrayStart >= 0 && arrayEnd > arrayStart) {
    try {
      return JSON.parse(raw.slice(arrayStart, arrayEnd + 1));
    } catch {}
  }

  return null;
}

function extractGroqText(message) {
  if (!message) return "";

  if (typeof message.content === "string") {
    return message.content.trim();
  }

  if (Array.isArray(message.content)) {
    return message.content
      .map(item => {
        if (typeof item === "string") return item;
        return item?.text || item?.content || "";
      })
      .join("\n")
      .trim();
  }

  return "";
}

// ======================================================
// 3. GROQ
// ======================================================

async function groqRequest(
  messages,
  maxTokens = MAX_COMPLETION_TOKENS
) {
  if (!process.env.GROQ_API_KEY) {
    throw new Error("Lipsește GROQ_API_KEY.");
  }

  const response = await fetch(
    "https://api.groq.com/openai/v1/chat/completions",
    {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${process.env.GROQ_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: MODEL,
        messages,
        temperature: 0.2,
        max_completion_tokens: maxTokens
      })
    }
  );

  const raw = await response.text();

  let data;

  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(
      `Groq a returnat un răspuns invalid. HTTP ${response.status}.`
    );
  }

  if (!response.ok) {
    throw new Error(
      data?.error?.message ||
      data?.message ||
      `Groq HTTP ${response.status}`
    );
  }

  const choice = data?.choices?.[0];
  const content = extractGroqText(choice?.message);

  console.log("GROQ STATUS:", response.status);
  console.log("GROQ FINISH REASON:", choice?.finish_reason);
  console.log("GROQ CONTENT LENGTH:", content.length);
  console.log("GROQ USAGE:", JSON.stringify(data?.usage || {}));

  if (!content) {
    throw new Error(
      `Groq nu a returnat text. finish_reason=${choice?.finish_reason || "necunoscut"}.`
    );
  }

  return content;
}

// ======================================================
// 4. FIRECRAWL
// ======================================================

function normalizeFirecrawlResults(payload) {
  if (!payload) return [];

  const possibleArrays = [
    payload.data,
    payload.results,
    payload.web,
    payload.organic,
    payload.searchResults,
    payload.items,
    payload.data?.web,
    payload.data?.results,
    payload.data?.organic,
    payload.data?.items,
    payload.data?.searchResults
  ];

  let list = possibleArrays.find(Array.isArray);

  if (!list && payload.data && typeof payload.data === "object") {
    if (
      payload.data.url ||
      payload.data.link ||
      payload.data.title
    ) {
      list = [payload.data];
    }
  }

  if (!list && (payload.url || payload.link || payload.title)) {
    list = [payload];
  }

  if (!Array.isArray(list)) return [];

  return list
    .slice(0, MAX_WEB_RESULTS * 3)
    .map(item => ({
      title: cleanText(
        item?.title ||
        item?.metadata?.title ||
        item?.name ||
        "",
        250
      ),
      url: normalizeUrl(
        item?.url ||
        item?.link ||
        item?.sourceURL ||
        item?.sourceUrl ||
        ""
      ),
      description: cleanText(
        item?.description ||
        item?.snippet ||
        item?.markdown ||
        item?.content ||
        item?.metadata?.description ||
        "",
        MAX_WEB_TEXT
      )
    }))
    .filter(item => item.url)
    .filter((item, index, array) =>
      array.findIndex(other => other.url === item.url) === index
    )
    .slice(0, MAX_WEB_RESULTS);
}

async function firecrawlSearch(query) {
  if (!process.env.FIRECRAWL_API_KEY) {
    throw new Error("Lipsește FIRECRAWL_API_KEY.");
  }

  const response = await fetch(
    "https://api.firecrawl.dev/v2/search",
    {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${process.env.FIRECRAWL_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        query,
        limit: MAX_WEB_RESULTS
      })
    }
  );

  const raw = await response.text();

  let data;

  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(
      `Firecrawl a returnat JSON invalid. HTTP ${response.status}.`
    );
  }

  if (!response.ok || data?.success === false) {
    throw new Error(
      data?.error ||
      data?.message ||
      `Firecrawl HTTP ${response.status}`
    );
  }

  const results = normalizeFirecrawlResults(data);

  console.log("FIRECRAWL STATUS:", response.status);
  console.log("FIRECRAWL RESULT COUNT:", results.length);

  return results;
}

// ======================================================
// 5. MEMORIE, ACTIVITY, RESEARCH
// ======================================================

async function saveActivity(workspace, action, details = {}) {
  await workspace.collection("activity_log").add({
    action: clip(action, 100),
    details,
    createdAt: admin.firestore.FieldValue.serverTimestamp()
  });
}

async function saveResearch(workspace, query, results) {
  if (!results?.length) return null;

  const ref = await workspace.collection("research").add({
    query: clip(query, 500),
    results: results.slice(0, MAX_WEB_RESULTS),
    resultCount: results.length,
    createdAt: admin.firestore.FieldValue.serverTimestamp()
  });

  return ref.id;
}

async function getMemorySummary(workspace) {
  const snap = await workspace.get();
  return clip(snap.data()?.memorySummary || "", MAX_MEMORY);
}

async function updateMemorySummary(
  workspace,
  oldMemory,
  userText,
  answer
) {
  try {
    const summary = await groqRequest([
      {
        role: "system",
        content:
          "Actualizează memoria de lucru a unui agent de afaceri. " +
          "Păstrează numai obiective, decizii, preferințe și informații " +
          "utile pe termen lung. Nu inventa. Răspunde numai cu memoria " +
          "actualizată, în română, maximum 1200 caractere."
      },
      {
        role: "user",
        content:
          `Memorie existentă:\n${oldMemory}\n\n` +
          `Mesaj utilizator:\n${clip(userText, 700)}\n\n` +
          `Răspuns agent:\n${clip(answer, 700)}`
      }
    ], 500);

    await workspace.set({
      memorySummary: clip(summary, MAX_MEMORY),
      memoryUpdatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
  } catch (error) {
    console.error("MEMORY UPDATE ERROR:", error.message);
  }
}

// ======================================================
// 6. CRM
// ======================================================

function prepareLead(input, origin = "manual") {
  return {
    companyName: cleanText(
      input.companyName || input.name || "",
      180
    ),
    country: cleanText(input.country || "", 100),
    registrationNumber: cleanText(
      input.registrationNumber || "",
      100
    ),
    registrationCountry: cleanText(
      input.registrationCountry || "",
      100
    ),
    website: normalizeUrl(input.website || ""),
    email: cleanText(input.email || "", 180),
    phone: cleanText(input.phone || "", 80),
    contactPage: normalizeUrl(input.contactPage || ""),

    needDescription: cleanText(
      input.needDescription || input.notes || "",
      1200
    ),
    serviceProposal: cleanText(
      input.serviceProposal || "",
      800
    ),

    estimatedContractValueEur:
      Number(input.estimatedContractValueEur) || null,

    sourceUrl: normalizeUrl(input.sourceUrl || ""),
    sourceTitle: cleanText(input.sourceTitle || "", 250),
    sourceEvidence: cleanText(input.sourceEvidence || "", 900),

    discoverySourceUrl: normalizeUrl(
      input.discoverySourceUrl || ""
    ),
    discoverySourceTitle: cleanText(
      input.discoverySourceTitle || "",
      250
    ),

    verificationStatus: cleanText(
      input.verificationStatus || "NOT_VERIFIED",
      60
    ),

    identityVerified: input.identityVerified === true,
    contactVerified: input.contactVerified === true,
    needConfirmed: input.needConfirmed === true,

    qualification: "UNVERIFIED",
    origin: origin === "automatic" ? "automatic" : "manual",
    crmStatus: "PENDING_WRITE",

    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp()
  };
}

function isValidLead(lead) {
  return Boolean(
    lead.companyName &&
    (lead.website || lead.sourceUrl || lead.registrationNumber)
  );
}

async function findDuplicateLead(workspace, lead) {
  const snapshot = await workspace
    .collection("leads")
    .limit(MAX_CRM_SCAN)
    .get();

  const website = normalizeUrl(lead.website);
  const sourceUrl = normalizeUrl(lead.sourceUrl);
  const registration = normalizeName(lead.registrationNumber);
  const company = normalizeName(lead.companyName);

  for (const doc of snapshot.docs) {
    const old = doc.data();

    const oldWebsite = normalizeUrl(old.website);
    const oldSource = normalizeUrl(old.sourceUrl);
    const oldRegistration = normalizeName(
      old.registrationNumber
    );
    const oldCompany = normalizeName(
      old.companyName || old.name || ""
    );

    if (website && oldWebsite === website) return doc.id;
    if (sourceUrl && oldSource === sourceUrl) return doc.id;

    if (
      registration &&
      oldRegistration === registration &&
      normalizeName(old.registrationCountry) ===
        normalizeName(lead.registrationCountry)
    ) {
      return doc.id;
    }

    if (
      company &&
      oldCompany === company &&
      normalizeName(old.country) === normalizeName(lead.country)
    ) {
      return doc.id;
    }
  }

  return null;
}

async function createLead(workspace, input, origin = "manual") {
  const lead = prepareLead(input, origin);

  if (!isValidLead(lead)) {
    throw new Error(
      "Lead invalid: este necesar numele firmei și cel puțin un website, o sursă sau un număr de înregistrare."
    );
  }

  const duplicateId = await findDuplicateLead(workspace, lead);

  if (duplicateId) {
    return {
      success: true,
      duplicate: true,
      id: duplicateId,
      message: "Lead existent în CRM."
    };
  }

  const ref = await workspace.collection("leads").add(lead);
  const firstRead = await ref.get();

  if (!firstRead.exists) {
    throw new Error(
      "Lead-ul nu a putut fi confirmat în Firestore."
    );
  }

  await ref.update({
    crmStatus: "SAVED",
    savedAt: admin.firestore.FieldValue.serverTimestamp()
  });

  const finalRead = await ref.get();
  const finalData = finalRead.data();

  if (!finalRead.exists || finalData?.crmStatus !== "SAVED") {
    throw new Error(
      "Documentul există, dar statutul SAVED nu a putut fi confirmat."
    );
  }

  return {
    success: true,
    duplicate: false,
    id: ref.id,
    companyName: finalData.companyName,
    qualification: finalData.qualification,
    crmStatus: finalData.crmStatus,
    origin: finalData.origin
  };
}

async function migrateLegacyLeads(workspace) {
  const snapshot = await workspace
    .collection("leads")
    .limit(MAX_CRM_SCAN)
    .get();

  let migrated = 0;
  let unreadable = 0;

  for (const doc of snapshot.docs) {
    const data = doc.data();
    const status = String(data.crmStatus || "").toUpperCase();

    if (status === "SAVED") continue;

    const companyName = cleanText(
      data.companyName || data.name || "",
      180
    );

    if (!companyName) {
      unreadable++;
      continue;
    }

    try {
      await doc.ref.update({
        companyName,
        qualification: data.qualification || "UNVERIFIED",
        origin: data.origin || "manual",
        crmStatus: "SAVED",
        legacyReadbackConfirmed: true,
        savedAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      });

      const check = await doc.ref.get();

      if (check.exists && check.data()?.crmStatus === "SAVED") {
        migrated++;
      }
    } catch (error) {
      console.error("CRM MIGRATION ERROR:", doc.id, error.message);
    }
  }

  return { migrated, unreadable };
}

async function listLeads(workspace, limit = 20) {
  await migrateLegacyLeads(workspace);

  const snapshot = await workspace
    .collection("leads")
    .orderBy("createdAt", "desc")
    .limit(limit)
    .get();

  return snapshot.docs.map(doc => ({
    id: doc.id,
    ...doc.data()
  }));
}

async function getCrmReport(workspace) {
  const migration = await migrateLegacyLeads(workspace);

  const snapshot = await workspace
    .collection("leads")
    .limit(MAX_CRM_SCAN)
    .get();

  const leads = snapshot.docs.map(doc => ({
    id: doc.id,
    ...doc.data()
  }));

  const saved = leads.filter(
    lead => lead.crmStatus === "SAVED"
  );

  const automatic = leads.filter(
    lead => lead.origin === "automatic"
  );

  const manual = leads.filter(
    lead => lead.origin !== "automatic"
  );

  const qualified = leads.filter(
    lead =>
      lead.identityVerified === true &&
      lead.contactVerified === true &&
      lead.needConfirmed === true
  );

  const unverified = leads.filter(
    lead => lead.qualification !== "QUALIFIED"
  );

  return {
    total: leads.length,
    saved: saved.length,
    pending: leads.length - saved.length,
    manual: manual.length,
    automatic: automatic.length,
    qualified: qualified.length,
    unverified: unverified.length,
    migrated: migration.migrated,
    unreadable: migration.unreadable,
    leads: leads.slice(0, 20)
  };
}

// ======================================================
// 7. REAL CUSTOMER ENGINE – ETAPA 1
// DESCOPERIREA FIRMELOR CARE POT FI CLIENȚI
// ======================================================

function buildDiscoveryQueries(query) {
  const base = cleanText(query, 350);

  return [
    `${base} small local businesses companies official websites`,
    `${base} small business website local company`,
    `${base} businesses with websites local services`
  ];
}

function buildDiscoveryPrompt(query, results) {
  const sources = results.map((item, index) => ({
    sourceIndex: index,
    title: item.title,
    url: item.url,
    description: item.description
  }));

  return [
    {
      role: "system",
      content:
        "Ești un analist B2B care identifică POSIBILI CLIENȚI " +
        "pentru servicii SEO și marketing digital. " +
        "Căutăm firme care ar putea CUMPĂRA aceste servicii, " +
        "nu agenții SEO care le vând. " +
        "Extrage numai nume de firme care apar explicit în surse. " +
        "Directoarele și clasamentele pot fi folosite pentru descoperire, " +
        "dar nu sunt firme și nu trebuie extrase ca firme. " +
        "Preferă afaceri mici și locale: construcții, restaurante, " +
        "hoteluri, service auto, magazine, servicii profesionale " +
        "și alte firme care pot beneficia de vizibilitate online. " +
        "Nu presupune că o firmă are nevoie de SEO doar pentru că " +
        "este mică. Formulează doar o ipoteză comercială, nu un fapt. " +
        "Nu inventa site-uri, emailuri, telefoane sau nevoi. " +
        "Răspunde exclusiv cu JSON valid: " +
        '{"candidates":[{"companyName":"...","country":"...",' +
        '"sourceIndex":0,"businessType":"...","needHypothesis":"...",' +
        '"evidence":"fragment susținut de sursă"}]}. ' +
        "Maximum 5 candidați. Dacă nu există nume clare, returnează []."
    },
    {
      role: "user",
      content:
        `Criteriu: ${base}\n\nSurse:\n${JSON.stringify(sources)}`
    }
  ];
}

function validateDiscoveryCandidate(candidate, results) {
  const companyName = cleanText(candidate.companyName, 180);
  const sourceIndex = Number(candidate.sourceIndex);

  if (!companyName) {
    return { valid: false, reason: "nume de firmă lipsă" };
  }

  if (
    !Number.isInteger(sourceIndex) ||
    sourceIndex < 0 ||
    sourceIndex >= results.length
  ) {
    return { valid: false, reason: "sourceIndex invalid" };
  }

  const source = results[sourceIndex];
  const sourceText = `${source.title} ${source.description}`;

  if (!nameMatchesSource(companyName, sourceText)) {
    return {
      valid: false,
      reason: "numele firmei nu este susținut de sursa de descoperire"
    };
  }

  if (isDirectoryHost(getHost(source.url))) {
    // Directorul poate descoperi un nume, dar nu este dovada finală.
    return {
      valid: true,
      companyName,
      country: cleanText(candidate.country || "", 100),
      businessType: cleanText(candidate.businessType || "", 150),
      needHypothesis: cleanText(
        candidate.needHypothesis || "",
        700
      ),
      evidence: cleanText(
        candidate.evidence || source.description,
        700
      ),
      discoverySource: source
    };
  }

  return {
    valid: true,
    companyName,
    country: cleanText(candidate.country || "", 100),
    businessType: cleanText(candidate.businessType || "", 150),
    needHypothesis: cleanText(
      candidate.needHypothesis || "",
      700
    ),
    evidence: cleanText(
      candidate.evidence || source.description,
      700
    ),
    discoverySource: source
  };
}

async function extractDiscoveryCandidates(query, results) {
  const text = await groqRequest(
    buildDiscoveryPrompt(query, results),
    1500
  );

  const parsed = safeJsonParse(text);

  if (!parsed) {
    return {
      candidates: [],
      rejected: [{ reason: "răspunsul AI nu a fost JSON valid" }]
    };
  }

  const raw = Array.isArray(parsed.candidates)
    ? parsed.candidates
    : [];

  const candidates = [];
  const rejected = [];

  for (const candidate of raw.slice(0, MAX_PROSPECT_CANDIDATES)) {
    const result = validateDiscoveryCandidate(candidate, results);

    if (!result.valid) {
      rejected.push({
        companyName: clip(candidate?.companyName || "", 120),
        reason: result.reason
      });
    } else {
      candidates.push(result);
    }
  }

  return { candidates, rejected };
}

// ======================================================
// 8. REAL CUSTOMER ENGINE – ETAPA 2
// VERIFICAREA SITE-ULUI FIRMEI
// ======================================================

function verifyOfficialResult(candidate, results) {
  const possible = [];

  for (const result of results) {
    const host = getHost(result.url);

    if (!host || isDirectoryHost(host)) continue;

    const sourceText =
      `${result.title} ${result.description} ${host}`;

    if (!nameMatchesSource(candidate.companyName, sourceText)) {
      continue;
    }

    // Site-ul trebuie să fie distinct de sursa de descoperire.
    const discoveryHost = getHost(
      candidate.discoverySource?.url || ""
    );

    if (discoveryHost && host === discoveryHost) {
      continue;
    }

    possible.push(result);
  }

  if (!possible.length) {
    return {
      verified: false,
      reason:
        "Nu a fost găsit un site propriu suficient de clar; candidatul nu a fost salvat."
    };
  }

  // Preferă rezultatul cu cea mai bună potrivire de nume.
  possible.sort((a, b) => {
    const score = item => {
      const text = `${item.title} ${item.description} ${getHost(item.url)}`;
      const tokens = meaningfulTokens(candidate.companyName);

      return tokens.filter(token =>
        normalizeName(text).includes(token)
      ).length;
    };

    return score(b) - score(a);
  });

  return {
    verified: true,
    result: possible[0]
  };
}

async function verifyCandidateWebsite(candidate) {
  const country = candidate.country || "";
  const query =
    `"${candidate.companyName}" official website ${country} company`;

  const results = await firecrawlSearch(query);

  const verification = verifyOfficialResult(candidate, results);

  if (!verification.verified) {
    return {
      verified: false,
      reason: verification.reason,
      results
    };
  }

  const official = verification.result;

  return {
    verified: true,
    website: normalizeUrl(official.url),
    sourceUrl: normalizeUrl(official.url),
    sourceTitle: official.title,
    sourceEvidence: cleanText(
      `${official.title}. ${official.description}`,
      900
    ),
    verificationStatus: "OFFICIAL_SITE_CANDIDATE",
    identityVerified: false,
    contactVerified: false,
    needConfirmed: false,
    results
  };
}

// ======================================================
// 9. EXECUȚIE REAL CUSTOMER ENGINE
// ======================================================

async function runProspectEngine(workspace, query) {
  const discoveryQueries = buildDiscoveryQueries(query);

  const discoveryResults = [];
  const searchErrors = [];

  for (const searchQuery of discoveryQueries) {
    try {
      const results = await firecrawlSearch(searchQuery);
      discoveryResults.push(...results);
    } catch (error) {
      searchErrors.push(error.message);
      console.error("DISCOVERY SEARCH ERROR:", error.message);
    }
  }

  const uniqueResults = discoveryResults
    .filter(item => item.url)
    .filter((item, index, array) =>
      array.findIndex(other => other.url === item.url) === index
    )
    .slice(0, 15);

  await saveResearch(workspace, query, uniqueResults);

  if (!uniqueResults.length) {
    return {
      text: [
        `REAL CUSTOMER ENGINE ${VERSION}`,
        "Căutări de descoperire: 3",
        "Rezultate web: 0",
        "Candidați identificați: 0",
        "Site-uri oficiale candidate: 0",
        "Lead-uri salvate: 0",
        "",
        "Nu au fost obținute rezultate web.",
        ...searchErrors
      ].join("\n"),
      stats: {
        searches: 3,
        results: 0,
        extracted: 0,
        verifiedSites: 0,
        saved: 0,
        duplicates: 0,
        rejected: 0
      }
    };
  }

  const extraction = await extractDiscoveryCandidates(
    query,
    uniqueResults
  );

  let verifiedSites = 0;
  let saved = 0;
  let duplicates = 0;
  let rejected = extraction.rejected.length;

  const savedNames = [];
  const rejectedNames = [];
  const verificationErrors = [];

  for (const candidate of extraction.candidates) {
    try {
      const verification = await verifyCandidateWebsite(candidate);

      if (!verification.verified) {
        rejected++;
        rejectedNames.push(
          `${candidate.companyName}: ${verification.reason}`
        );
        continue;
      }

      verifiedSites++;

      const lead = {
        companyName: candidate.companyName,
        country: candidate.country,
        website: verification.website,
        sourceUrl: verification.sourceUrl,
        sourceTitle: verification.sourceTitle,
        sourceEvidence: verification.sourceEvidence,

        discoverySourceUrl: candidate.discoverySource?.url || "",
        discoverySourceTitle:
          candidate.discoverySource?.title || "",

        needDescription:
          candidate.needHypothesis ||
          "Posibilă oportunitate SEO/marketing. Nevoia nu este confirmată.",

        serviceProposal:
          "Audit SEO inițial, identificarea problemelor tehnice și " +
          "propunerea unui plan de îmbunătățire a vizibilității online.",

        verificationStatus: "OFFICIAL_SITE_CANDIDATE",
        identityVerified: false,
        contactVerified: false,
        needConfirmed: false
      };

      const result = await createLead(
        workspace,
        lead,
        "automatic"
      );

      if (result.duplicate) {
        duplicates++;
      } else {
        saved++;
        savedNames.push(
          `${result.companyName} | ${result.id}`
        );
      }
    } catch (error) {
      verificationErrors.push(
        `${candidate.companyName}: ${error.message}`
      );
    }
  }

  await saveActivity(workspace, "real_customer_engine", {
    query,
    discoveryResults: uniqueResults.length,
    extracted: extraction.candidates.length,
    verifiedSites,
    saved,
    duplicates,
    rejected
  });

  const sourceLines = uniqueResults
    .slice(0, 5)
    .map((item, index) =>
      `${index + 1}. ${item.title || "Sursă web"}\n${item.url}`
    );

  const output = [
    `REAL CUSTOMER ENGINE ${VERSION}`,
    "",
    `Căutări de descoperire: ${discoveryQueries.length}`,
    `Rezultate web: ${uniqueResults.length}`,
    `Candidați identificați: ${extraction.candidates.length}`,
    `Site-uri oficiale candidate: ${verifiedSites}`,
    `Lead-uri noi salvate: ${saved}`,
    `Duplicate: ${duplicates}`,
    `Candidați respinși: ${rejected}`,
    ""
  ];

  if (savedNames.length) {
    output.push("LEAD-URI NOI SALVATE:", ...savedNames, "");
  }

  if (rejectedNames.length) {
    output.push(
      "CANDIDAȚI RESPINȘI:",
      ...rejectedNames.slice(0, 8),
      ""
    );
  }

  if (verificationErrors.length) {
    output.push(
      "ERORI DE VERIFICARE/SALVARE:",
      ...verificationErrors.slice(0, 5),
      ""
    );
  }

  output.push(
    "SURSE DE DESCOPERIRE:",
    ...sourceLines,
    "",
    "REGULI DE CALIFICARE:",
    "- Un site oficial candidat nu înseamnă identitate verificată definitiv.",
    "- Nu sunt confirmate automat datele de contact.",
    "- Nevoia de SEO rămâne ipoteză până la confirmare.",
    "- Lead-urile automate rămân UNVERIFIED.",
    "- Nu au fost contactate firme și nu au fost trimise mesaje."
  );

  if (!extraction.candidates.length) {
    output.push(
      "",
      "Nu au fost identificate firme suficient de clare în sursele găsite."
    );
  }

  return {
    text: output.join("\n"),
    stats: {
      searches: discoveryQueries.length,
      results: uniqueResults.length,
      extracted: extraction.candidates.length,
      verifiedSites,
      saved,
      duplicates,
      rejected
    }
  };
}

// ======================================================
// 10. GOALS
// ======================================================

async function addGoal(workspace, text) {
  const goal = {
    text: cleanText(text, 500),
    status: "active",
    createdAt: admin.firestore.FieldValue.serverTimestamp()
  };

  const ref = await workspace.collection("goals").add(goal);

  return `Obiectiv salvat. ID: ${ref.id}`;
}

async function listGoals(workspace) {
  const snapshot = await workspace
    .collection("goals")
    .limit(30)
    .get();

  if (snapshot.empty) {
    return "Nu există obiective salvate.";
  }

  return snapshot.docs.map((doc, index) => {
    const data = doc.data();

    return `${index + 1}. ${data.text || "(fără text)"} – ${data.status || "activ"}`;
  }).join("\n");
}

// ======================================================
// 11. POLICY
// ======================================================

async function getPolicy(workspace) {
  const snap = await workspace.get();
  const stored = snap.data()?.settings?.policy || {};

  return {
    ...DEFAULT_POLICY,
    ...stored,
    prohibitedActions: DEFAULT_POLICY.prohibitedActions
  };
}

async function policyText(workspace) {
  const policy = await getPolicy(workspace);

  return [
    `POLITICA AGENT X ${VERSION}`,
    `Domeniu: ${policy.scope}`,
    `Valoare maximă contract: ${policy.maxContractValue} ${policy.currency}`,
    `Cercetare autonomă: ${policy.autonomousResearch ? "DA" : "NU"}`,
    `Descoperire lead-uri: ${policy.autonomousLeadDiscovery ? "DA" : "NU"}`,
    `Pregătire oferte: ${policy.autonomousOfferPreparation ? "DA" : "NU"}`,
    `Negociere: ${policy.autonomousNegotiation ? "DA" : "NU"}`,
    `Contactare autonomă: ${policy.autonomousOutreach ? "DA" : "NU"}`,
    `Acceptare contracte: ${policy.autonomousContractAcceptance ? "DA" : "NU"}`,
    `Mandat legal necesar: ${policy.requiresLegalMandate ? "DA" : "NU"}`,
    "",
    "Plățile, transferurile și asumarea de datorii sunt interzise."
  ].join("\n");
}

// ======================================================
// 12. DIAGNOSTIC
// ======================================================

async function runDiagnostic(workspace) {
  const result = {
    version: VERSION,
    firebase: "OK",
    firestore: "OK",
    groq: "NECONFIRMAT",
    firecrawl: "NECONFIRMAT",
    firecrawlResults: 0,
    crm: "NECONFIRMAT",
    crmReadback: "NECONFIRMAT",
    crmLeads: 0,
    crmSaved: 0,
    crmManual: 0,
    crmAutomatic: 0,
    errors: []
  };

  try {
    await workspace.get();
  } catch (error) {
    result.firestore = "EROARE";
    result.errors.push("Firestore: " + error.message);
  }

  try {
    const answer = await groqRequest([
      {
        role: "user",
        content: "Răspunde doar cu OK."
      }
    ], 100);

    result.groq = answer.toUpperCase().includes("OK")
      ? "OK"
      : "RĂSPUNS NEAȘTEPTAT";
  } catch (error) {
    result.groq = "EROARE";
    result.errors.push("Groq: " + error.message);
  }

  try {
    const results = await firecrawlSearch(
      "official Firecrawl website"
    );

    result.firecrawlResults = results.length;
    result.firecrawl = results.length
      ? "OK"
      : "FĂRĂ REZULTATE";
  } catch (error) {
    result.firecrawl = "EROARE";
    result.errors.push("Firecrawl: " + error.message);
  }

  try {
    const migration = await migrateLegacyLeads(workspace);

    const snapshot = await workspace
      .collection("leads")
      .limit(MAX_CRM_SCAN)
      .get();

    result.crm = "OK";
    result.crmReadback = "OK";
    result.crmLeads = snapshot.size;

    for (const doc of snapshot.docs) {
      const data = doc.data();

      if (data.crmStatus === "SAVED") {
        result.crmSaved++;
      }

      if (data.origin === "automatic") {
        result.crmAutomatic++;
      } else {
        result.crmManual++;
      }
    }

    result.crmMigrated = migration.migrated;
    result.crmUnreadable = migration.unreadable;
  } catch (error) {
    result.crm = "EROARE";
    result.crmReadback = "EROARE";
    result.errors.push("CRM: " + error.message);
  }

  return result;
}

function formatDiagnostic(result) {
  return [
    `DIAGNOSTIC AGENT X ${VERSION}`,
    "",
    `Firebase: ${result.firebase}`,
    `Firestore: ${result.firestore}`,
    `Groq AI: ${result.groq}`,
    `Firecrawl: ${result.firecrawl}`,
    `Rezultate Firecrawl: ${result.firecrawlResults}`,
    `CRM: ${result.crm}`,
    `CRM readback: ${result.crmReadback}`,
    `Lead-uri în CRM: ${result.crmLeads}`,
    `Lead-uri salvate: ${result.crmSaved}`,
    `Lead-uri manuale: ${result.crmManual}`,
    `Lead-uri automate: ${result.crmAutomatic}`,
    `Lead-uri migrate: ${result.crmMigrated || 0}`,
    `Documente fără nume: ${result.crmUnreadable || 0}`,
    "",
    result.errors.length
      ? "ERORI:\n" + result.errors.join("\n")
      : "Toate verificările au fost executate."
  ].join("\n");
}

// ======================================================
// 13. SYSTEM PROMPT
// ======================================================

async function buildSystemPrompt(workspace) {
  const [memory, policy] = await Promise.all([
    getMemorySummary(workspace),
    getPolicy(workspace)
  ]);

  return [
    `Ești AGENT X ${VERSION}, agent AI pentru dezvoltarea unei afaceri.`,
    "Răspunde în limba utilizatorului; implicit română.",
    "Obiectiv: dezvoltarea legală a unei afaceri cu investiție inițială minimă.",
    "Model comercial prioritar: servicii SEO și marketing digital pentru firme mici.",
    `Piață: ${policy.scope}.`,
    `Limita contractuală configurată: ${policy.maxContractValue} ${policy.currency}.`,
    "",
    "REGULI OBLIGATORII:",
    "- Nu inventa firme, persoane, site-uri, emailuri, telefoane sau rezultate.",
    "- Separă faptele confirmate de ipoteze.",
    "- Nu confunda agențiile care vând SEO cu firmele care ar putea cumpăra SEO.",
    "- Nu declara o companie verificată fără dovezi.",
    "- Nu declara o nevoie comercială confirmată fără dovezi.",
    "- Nu afirma că ai contactat firme sau ai încheiat contracte.",
    "- Nu efectua plăți, transferuri, credite sau asumări de datorii.",
    "- Nu promite rezultate financiare garantate.",
    "- Pentru informații actuale, folosește rezultatele web furnizate.",
    "",
    "POLITICA DE AUTONOMIE:",
    `Cercetare: ${policy.autonomousResearch}`,
    `Descoperire lead-uri: ${policy.autonomousLeadDiscovery}`,
    `Pregătire oferte: ${policy.autonomousOfferPreparation}`,
    `Negociere: ${policy.autonomousNegotiation}`,
    `Contactare clienți: ${policy.autonomousOutreach}`,
    `Acceptare contracte: ${policy.autonomousContractAcceptance}`,
    "",
    `MEMORIE DE LUCRU:\n${memory || "Nu există încă memorie salvată."}`
  ].join("\n");
}

// ======================================================
// 14. COMMAND HANDLER
// ======================================================

async function handleCommand(workspace, message) {
  const text = message.trim();

  if (
    /^diagnostic agent x$/i.test(text) ||
    /^testare sistem$/i.test(text)
  ) {
    const diagnostic = await runDiagnostic(workspace);

    return {
      handled: true,
      response: formatDiagnostic(diagnostic),
      diagnostic
    };
  }

  if (/^\/policy$/i.test(text)) {
    return {
      handled: true,
      response: await policyText(workspace)
    };
  }

  if (/^\/crm$/i.test(text)) {
    const report = await getCrmReport(workspace);

    const lines = [
      `CRM AGENT X ${VERSION}`,
      `Total lead-uri: ${report.total}`,
      `Salvate confirmat: ${report.saved}`,
      `În așteptare: ${report.pending}`,
      `Lead-uri manuale: ${report.manual}`,
      `Lead-uri automate: ${report.automatic}`,
      `Calificate: ${report.qualified}`,
      `Neverificate: ${report.unverified}`,
      `Documente migrate: ${report.migrated}`,
      ""
    ];

    for (const lead of report.leads.slice(0, 15)) {
      lines.push(
        `${lead.companyName || lead.name || "Fără nume"} | ` +
        `${lead.qualification || "UNVERIFIED"} | ` +
        `${lead.crmStatus || "PENDING_WRITE"} | ${lead.id}`
      );
    }

    return {
      handled: true,
      response: lines.join("\n")
    };
  }

  if (/^\/leads$/i.test(text)) {
    const leads = await listLeads(workspace, 20);

    if (!leads.length) {
      return {
        handled: true,
        response: "CRM: nu există lead-uri."
      };
    }

    return {
      handled: true,
      response: leads.map((lead, index) =>
        `${index + 1}. ${lead.companyName || lead.name || "Fără nume"} – ` +
        `${lead.qualification || "UNVERIFIED"} – ` +
        `${lead.origin || "manual"} – ${lead.crmStatus || "PENDING_WRITE"}`
      ).join("\n")
    };
  }

  if (text.startsWith("/lead-json ")) {
    let input;

    try {
      input = JSON.parse(text.slice(11).trim());
    } catch {
      return {
        handled: true,
        response:
          'JSON invalid. Exemplu: /lead-json {"companyName":"Firma Test","country":"Romania","website":"https://example.com"}'
      };
    }

    const result = await createLead(workspace, input, "manual");

    return {
      handled: true,
      response: result.duplicate
        ? `Lead-ul există deja în CRM. Document ID: ${result.id}`
        : [
            "CRM_SAVED: confirmat prin citire Firestore.",
            `Companie: ${result.companyName}`,
            `Document ID: ${result.id}`,
            `Calificare: ${result.qualification}`,
            `Statut CRM: ${result.crmStatus}`,
            "Origine: manual"
          ].join("\n")
    };
  }

  if (text.startsWith("/lead ")) {
    const parts = text.slice(6)
      .split("|")
      .map(item => item.trim());

    const result = await createLead(workspace, {
      companyName: parts[0],
      website: parts[1],
      email: parts[2],
      needDescription: parts[3]
    }, "manual");

    return {
      handled: true,
      response: result.duplicate
        ? `Lead existent. ID: ${result.id}`
        : `Lead salvat și confirmat în Firestore. ID: ${result.id}`
    };
  }

  if (text.startsWith("/goal ")) {
    return {
      handled: true,
      response: await addGoal(workspace, text.slice(6))
    };
  }

  if (/^\/goals$/i.test(text)) {
    return {
      handled: true,
      response: await listGoals(workspace)
    };
  }

  if (text.startsWith("/prospect ")) {
    const query = cleanText(text.slice(10), 500);

    if (!query) {
      return {
        handled: true,
        response:
          "Scrie criteriul de prospectare. Exemplu: /prospect firme mici din Germania care ar putea avea nevoie de SEO local"
      };
    }

    const result = await runProspectEngine(workspace, query);

    return {
      handled: true,
      response: result.text,
      prospectStats: result.stats
    };
  }

  return { handled: false };
}

// ======================================================
// 15. MAIN API HANDLER
// ======================================================

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization"
  );

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  if (req.method !== "POST") {
    return res.status(405).json({
      error: "Method not allowed",
      version: VERSION
    });
  }

  try {
    getFirebaseAdmin();

    const user = await verifyUser(req);
    const workspace = await ensureWorkspace(user.uid);

    const body = req.body || {};
    const messages = Array.isArray(body.messages)
      ? body.messages.slice(-MAX_MESSAGES)
      : [];

    if (!messages.length) {
      return res.status(400).json({
        error: "Lipsește mesajul.",
        version: VERSION
      });
    }

    const latestUserMessage = [...messages]
      .reverse()
      .find(item => item?.role === "user");

    const userText = cleanText(
      latestUserMessage?.content || "",
      MAX_USER_MESSAGE
    );

    if (!userText) {
      return res.status(400).json({
        error: "Mesajul este gol.",
        version: VERSION
      });
    }

    // Comenzi directe.
    const commandResult = await handleCommand(
      workspace,
      userText
    );

    if (commandResult.handled) {
      await saveActivity(workspace, "command", {
        command: userText.slice(0, 150)
      });

      return res.status(200).json({
        response: commandResult.response,
        agent: `AGENT X ${VERSION} GLOBAL`,
        version: VERSION,
        ...(commandResult.diagnostic
          ? { diagnostic: commandResult.diagnostic }
          : {}),
        ...(commandResult.prospectStats
          ? { prospectStats: commandResult.prospectStats }
          : {})
      });
    }

    // Căutare web la cerere explicită.
    let webResults = [];
    let webSearchPerformed = false;
    let webSearchError = "";

    const shouldSearchWeb =
      /\b(caut[aă]|cauta|cerceteaz[aă]|verific[aă]|verifica|internet|online|web|site-uri|companii|firme|lead-uri|prospecte|clienți|clienti|concurenți|concurenti|prețuri|preturi|actual|ultimele|astăzi|astazi|today|latest)\b/i
        .test(userText);

    if (shouldSearchWeb) {
      try {
        webResults = await firecrawlSearch(userText);
        webSearchPerformed = true;

        if (webResults.length) {
          await saveResearch(workspace, userText, webResults);
        }
      } catch (error) {
        webSearchError = error.message;
        console.error("CHAT WEB SEARCH ERROR:", error.message);
      }
    }

    const systemPrompt = await buildSystemPrompt(workspace);

    const conversation = messages
      .filter(item =>
        ["user", "assistant"].includes(item?.role)
      )
      .map(item => ({
        role: item.role,
        content: cleanText(item.content, MAX_USER_MESSAGE)
      }));

    const webContext = webResults.length
      ? "\n\nREZULTATE WEB FIRECRAWL:\n" +
        webResults.map((item, index) =>
          `${index + 1}. ${item.title}\n` +
          `URL: ${item.url}\n` +
          `Descriere: ${item.description}`
        ).join("\n\n") +
        "\n\nFolosește aceste surse. Nu inventa informații."
      : webSearchError
        ? `\n\nCăutarea web a eșuat: ${webSearchError}. Nu pretinde că ai căutat cu succes.`
        : "";

    const answer = await groqRequest([
      {
        role: "system",
        content: systemPrompt + webContext
      },
      ...conversation
    ], MAX_COMPLETION_TOKENS);

    const oldMemory = await getMemorySummary(workspace);

    updateMemorySummary(
      workspace,
      oldMemory,
      userText,
      answer
    ).catch(error => {
      console.error("MEMORY BACKGROUND ERROR:", error.message);
    });

    await saveActivity(workspace, "chat", {
      userMessage: clip(userText, 300),
      responseLength: answer.length,
      webSearchPerformed,
      webResults: webResults.length
    });

    return res.status(200).json({
      response: answer,
      agent: `AGENT X ${VERSION} GLOBAL`,
      version: VERSION,
      webSearchPerformed,
      webResults: webResults.length,
      webSearchError: webSearchError || null
    });

  } catch (error) {
    console.error("AGENT X API ERROR:", error);

    return res.status(500).json({
      error: "Agent X nu a putut procesa solicitarea.",
      details: error.message || "Eroare necunoscută.",
      version: VERSION
    });
  }
}
