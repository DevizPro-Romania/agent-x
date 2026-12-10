import admin from "firebase-admin";

// ======================================================
// AGENT X 0.9.8 GLOBAL
// UNIVERSAL BUSINESS ENGINE
// Firebase + Groq + Firecrawl + CRM + Cloud Memory
// ======================================================

const VERSION = "0.9.8";
const MODEL = "openai/gpt-oss-120b";

const MAX_MESSAGES = 8;
const MAX_USER_MESSAGE = 2200;
const MAX_WEB_RESULTS = 5;
const MAX_WEB_TEXT = 900;
const MAX_MEMORY = 1400;
const MAX_COMPLETION_TOKENS = 2000;
const MAX_CRM_SCAN = 100;
const MAX_OPPORTUNITIES = 10;

const DIRECTORY_HOSTS = [
  "clutch.co", "themanifest.com", "semrush.com",
  "seranking.com", "revenuebase.ai", "gelbeseiten.de",
  "kompass.com", "yelp.com", "yellowpages.com",
  "google.com", "facebook.com", "instagram.com",
  "linkedin.com", "wikipedia.org", "crunchbase.com",
  "trustpilot.com", "hotfrog.com", "europages.com",
  "companyhouse.de", "indeed.com", "glassdoor.com"
];

const DEFAULT_POLICY = {
  scope: "GLOBAL",
  maxContractValue: 100000,
  currency: "EUR",
  autonomousResearch: true,
  autonomousOpportunityDiscovery: true,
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
    "contracte fără autorizare"
  ]
};

// ======================================================
// 1. FIREBASE
// ======================================================

function getFirebaseAdmin() {
  if (admin.apps.length) return admin.app();

  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) throw new Error("Lipsește FIREBASE_SERVICE_ACCOUNT.");

  let serviceAccount;

  try {
    serviceAccount = JSON.parse(raw);
  } catch (error) {
    throw new Error("JSON Firebase invalid: " + error.message);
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

  if (!token) throw new Error("Lipsește tokenul Firebase.");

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
      settings: { version: VERSION }
    }, { merge: true });
  }

  return ref;
}

// ======================================================
// 2. UTILITARE
// ======================================================

function cleanText(value, max = 1000) {
  return String(value || "")
    .replace(/\u0000/g, "")
    .trim()
    .slice(0, max);
}

function clip(value, max = 1000) {
  return cleanText(value, max);
}

function normalizeUrl(value) {
  try {
    const url = new URL(String(value || "").trim());

    if (!["http:", "https:"].includes(url.protocol)) return "";

    url.hash = "";
    url.search = "";

    return url.toString().replace(/\/$/, "").toLowerCase();
  } catch {
    return "";
  }
}

function getHost(value) {
  try {
    return new URL(value).hostname
      .replace(/^www\./, "")
      .toLowerCase();
  } catch {
    return "";
  }
}

function isDirectoryHost(host) {
  const value = String(host || "")
    .replace(/^www\./, "")
    .toLowerCase();

  return DIRECTORY_HOSTS.some(domain =>
    value === domain || value.endsWith("." + domain)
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

function nameTokens(value) {
  const ignored = new Set([
    "the", "and", "for", "with", "from",
    "company", "companies", "group",
    "services", "solutions", "gmbh",
    "ltd", "limited", "inc", "llc",
    "srl", "sa", "ag", "bv", "official"
  ]);

  return normalizeName(value)
    .split(" ")
    .filter(x => x.length > 2 && !ignored.has(x));
}

function nameMatches(name, text) {
  const tokens = nameTokens(name);
  if (!tokens.length) return false;

  const normalized = normalizeName(text);
  const matches = tokens.filter(token =>
    normalized.includes(token)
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

  const a = raw.indexOf("[");
  const b = raw.lastIndexOf("]");

  if (a >= 0 && b > a) {
    try {
      return JSON.parse(raw.slice(a, b + 1));
    } catch {}
  }

  return null;
}

function extractGroqText(message) {
  if (typeof message?.content === "string") {
    return message.content.trim();
  }

  if (Array.isArray(message?.content)) {
    return message.content.map(item =>
      typeof item === "string"
        ? item
        : item?.text || item?.content || ""
    ).join("\n").trim();
  }

  return "";
}

// ======================================================
// 3. GROQ
// ======================================================

async function groqRequest(messages, maxTokens = MAX_COMPLETION_TOKENS) {
  if (!process.env.GROQ_API_KEY) {
    throw new Error("Lipsește GROQ_API_KEY.");
  }

  const response = await fetch(
    "https://api.groq.com/openai/v1/chat/completions",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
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
    throw new Error(`Groq JSON invalid. HTTP ${response.status}.`);
  }

  if (!response.ok) {
    throw new Error(
      data?.error?.message || `Groq HTTP ${response.status}`
    );
  }

  const choice = data?.choices?.[0];
  const content = extractGroqText(choice?.message);

  console.log("GROQ STATUS:", response.status);
  console.log("GROQ FINISH:", choice?.finish_reason);
  console.log("GROQ CONTENT LENGTH:", content.length);
  console.log("GROQ USAGE:", JSON.stringify(data?.usage || {}));

  if (!content) {
    throw new Error(
      `Groq fără text. finish_reason=${choice?.finish_reason || "necunoscut"}`
    );
  }

  return content;
}

// ======================================================
// 4. FIRECRAWL SEARCH + SCRAPE
// ======================================================

function normalizeFirecrawlResults(payload) {
  if (!payload) return [];

  const arrays = [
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

  let list = arrays.find(Array.isArray);

  if (!list && payload.data && typeof payload.data === "object") {
    if (payload.data.url || payload.data.link || payload.data.title) {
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
        item?.title || item?.metadata?.title || item?.name || "",
        250
      ),
      url: normalizeUrl(
        item?.url || item?.link ||
        item?.sourceURL || item?.sourceUrl || ""
      ),
      description: cleanText(
        item?.description || item?.snippet ||
        item?.markdown || item?.content ||
        item?.metadata?.description || "",
        MAX_WEB_TEXT
      )
    }))
    .filter(item => item.url)
    .filter((item, index, array) =>
      array.findIndex(other => other.url === item.url) === index
    )
    .slice(0, MAX_WEB_RESULTS);
}

async function firecrawlSearch(query, limit = MAX_WEB_RESULTS) {
  if (!process.env.FIRECRAWL_API_KEY) {
    throw new Error("Lipsește FIRECRAWL_API_KEY.");
  }

  const response = await fetch(
    "https://api.firecrawl.dev/v2/search",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.FIRECRAWL_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        query,
        limit
      })
    }
  );

  const raw = await response.text();
  let data;

  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`Firecrawl JSON invalid. HTTP ${response.status}.`);
  }

  if (!response.ok || data?.success === false) {
    throw new Error(
      data?.error || data?.message || `Firecrawl HTTP ${response.status}`
    );
  }

  const results = normalizeFirecrawlResults(data);

  console.log("FIRECRAWL STATUS:", response.status);
  console.log("FIRECRAWL RESULTS:", results.length);

  return results;
}

async function firecrawlScrape(url) {
  if (!process.env.FIRECRAWL_API_KEY) {
    throw new Error("Lipsește FIRECRAWL_API_KEY.");
  }

  const normalized = normalizeUrl(url);
  if (!normalized) throw new Error("URL invalid pentru scrape.");

  const response = await fetch(
    "https://api.firecrawl.dev/v2/scrape",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.FIRECRAWL_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        url: normalized,
        formats: ["markdown"]
      })
    }
  );

  const raw = await response.text();
  let data;

  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`Firecrawl scrape JSON invalid: HTTP ${response.status}`);
  }

  if (!response.ok || data?.success === false) {
    throw new Error(
      data?.error || data?.message || `Firecrawl scrape HTTP ${response.status}`
    );
  }

  const page = data?.data || data;
  const markdown = cleanText(
    page?.markdown || page?.content || "",
    7000
  );

  return {
    url: normalized,
    title: cleanText(
      page?.metadata?.title || page?.title || "",
      250
    ),
    description: cleanText(
      page?.metadata?.description || "",
      700
    ),
    markdown
  };
}

// ======================================================
// 5. MEMORIE ȘI ACTIVITY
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

async function updateMemorySummary(workspace, oldMemory, userText, answer) {
  try {
    const summary = await groqRequest([
      {
        role: "system",
        content:
          "Actualizează memoria de lucru a unui agent de afaceri. " +
          "Păstrează obiective, decizii și preferințe utile pe termen lung. " +
          "Nu inventa. Răspunde numai cu memoria actualizată în română, " +
          "maximum 1400 caractere."
      },
      {
        role: "user",
        content:
          `Memorie existentă:\n${oldMemory}\n\n` +
          `Mesaj utilizator:\n${clip(userText, 700)}\n\n` +
          `Răspuns agent:\n${clip(answer, 700)}`
      }
    ], 600);

    await workspace.set({
      memorySummary: clip(summary, MAX_MEMORY),
      memoryUpdatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
  } catch (error) {
    console.error("MEMORY UPDATE ERROR:", error.message);
  }
}

// ======================================================
// 6. CRM UNIVERSAL
// ======================================================

function prepareLead(input, origin = "manual") {
  return {
    companyName: cleanText(
      input.companyName || input.name || "",
      180
    ),
    country: cleanText(input.country || "", 100),
    industry: cleanText(input.industry || "", 120),
    registrationNumber: cleanText(input.registrationNumber || "", 100),
    registrationCountry: cleanText(input.registrationCountry || "", 100),

    website: normalizeUrl(input.website || ""),
    email: cleanText(input.email || "", 180),
    phone: cleanText(input.phone || "", 80),
    contactPage: normalizeUrl(input.contactPage || ""),

    needDescription: cleanText(input.needDescription || "", 1200),
    opportunityDescription: cleanText(
      input.opportunityDescription || "",
      1200
    ),
    serviceProposal: cleanText(input.serviceProposal || "", 800),

    estimatedContractValueEur:
      Number(input.estimatedContractValueEur) || null,

    sourceUrl: normalizeUrl(input.sourceUrl || ""),
    sourceTitle: cleanText(input.sourceTitle || "", 250),
    sourceEvidence: cleanText(input.sourceEvidence || "", 1000),

    discoverySourceUrl: normalizeUrl(input.discoverySourceUrl || ""),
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

  const websiteHost = getHost(lead.website);
  const sourceUrl = normalizeUrl(lead.sourceUrl);
  const registration = normalizeName(lead.registrationNumber);
  const company = normalizeName(lead.companyName);
  const country = normalizeName(lead.country);

  for (const doc of snapshot.docs) {
    const old = doc.data();

    const oldHost = getHost(old.website || "");
    const oldSource = normalizeUrl(old.sourceUrl || "");
    const oldRegistration = normalizeName(old.registrationNumber || "");
    const oldCompany = normalizeName(old.companyName || old.name || "");
    const oldCountry = normalizeName(old.country || "");

    if (websiteHost && oldHost === websiteHost) return doc.id;
    if (sourceUrl && oldSource === sourceUrl) return doc.id;

    if (
      registration &&
      registration === oldRegistration &&
      normalizeName(lead.registrationCountry) ===
        normalizeName(old.registrationCountry)
    ) return doc.id;

    if (company && company === oldCompany && country === oldCountry) {
      return doc.id;
    }
  }

  return null;
}

async function createLead(workspace, input, origin = "manual") {
  const lead = prepareLead(input, origin);

  if (!isValidLead(lead)) {
    throw new Error(
      "Lead invalid: numele firmei și o sursă, un site sau un număr de înregistrare sunt necesare."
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
    throw new Error("Lead-ul nu a putut fi confirmat în Firestore.");
  }

  await ref.update({
    crmStatus: "SAVED",
    savedAt: admin.firestore.FieldValue.serverTimestamp()
  });

  const finalRead = await ref.get();
  const finalData = finalRead.data();

  if (!finalRead.exists || finalData?.crmStatus !== "SAVED") {
    throw new Error("Salvarea CRM nu a putut fi confirmată.");
  }

  return {
    success: true,
    duplicate: false,
    id: ref.id,
    companyName: finalData.companyName,
    crmStatus: finalData.crmStatus,
    qualification: finalData.qualification,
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

    if (String(data.crmStatus || "").toUpperCase() === "SAVED") {
      continue;
    }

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

  const saved = leads.filter(x => x.crmStatus === "SAVED");
  const automatic = leads.filter(x => x.origin === "automatic");
  const manual = leads.filter(x => x.origin !== "automatic");

  const qualified = leads.filter(x =>
    x.identityVerified === true &&
    x.contactVerified === true &&
    x.needConfirmed === true
  );

  return {
    total: leads.length,
    saved: saved.length,
    pending: leads.length - saved.length,
    manual: manual.length,
    automatic: automatic.length,
    qualified: qualified.length,
    unverified: leads.length - qualified.length,
    migrated: migration.migrated,
    unreadable: migration.unreadable,
    leads: leads.slice(0, 20)
  };
}

// ======================================================
// 7. OPPORTUNITY ENGINE – CERCETARE UNIVERSALĂ
// ======================================================

function buildOpportunityQueries(query) {
  const base = cleanText(query, 450);

  return [
    `${base} business opportunities market demand problems`,
    `${base} small business opportunities underserved market`,
    `${base} companies customers demand services market trends`
  ];
}

async function analyzeOpportunities(query, results) {
  const sources = results.map((item, index) => ({
    sourceIndex: index,
    title: item.title,
    url: item.url,
    description: item.description
  }));

  const prompt = [
    {
      role: "system",
      content:
        "Ești un analist internațional de oportunități comerciale. " +
        "Analizezi orice industrie, fără limitare la SEO sau marketing. " +
        "Identifică oportunități care pot fi începute cu investiție " +
        "inițială zero sau minimă. Ia în calcul servicii, intermediere " +
        "legală, comerț, software, consultanță, producție, turism, " +
        "agricultură, energie, logistică și alte industrii. " +
        "Nu propune fraude, scheme piramidale, încălcări de lege, " +
        "speculații garantate sau activități care necesită autorizații " +
        "fără să menționezi acest lucru. " +
        "Nu inventa date de piață. Separă faptele din surse de ipoteze. " +
        "Nu promite venituri. Estimările trebuie marcate ca estimări. " +
        "Răspunde exclusiv cu JSON valid în forma: " +
        '{"opportunities":[{"name":"...","industry":"...",' +
        '"problem":"...","solution":"...","customer":"...",' +
        '"revenueModel":"...","startupCostEstimate":"...",' +
        '"revenueEstimate":"...","difficulty":"LOW/MEDIUM/HIGH",' +
        '"timeToFirstRevenue":"...","risks":"...",' +
        '"sourceIndexes":[0],"evidence":"..."}]}. ' +
        "Maximum 10 oportunități. Dacă sursele nu susțin idei clare, " +
        "returnează o listă goală."
    },
    {
      role: "user",
      content:
        `Criteriu: ${query}\nSurse:\n${JSON.stringify(sources)}`
    }
  ];

  const text = await groqRequest(prompt, 1800);
  const parsed = safeJsonParse(text);

  if (!parsed || !Array.isArray(parsed.opportunities)) {
    return [];
  }

  return parsed.opportunities
    .slice(0, MAX_OPPORTUNITIES)
    .map(item => {
      const indexes = Array.isArray(item.sourceIndexes)
        ? item.sourceIndexes
            .map(Number)
            .filter(i => Number.isInteger(i) && i >= 0 && i < results.length)
        : [];

      return {
        name: cleanText(item.name, 180),
        industry: cleanText(item.industry, 120),
        problem: cleanText(item.problem, 700),
        solution: cleanText(item.solution, 700),
        customer: cleanText(item.customer, 400),
        revenueModel: cleanText(item.revenueModel, 500),
        startupCostEstimate: cleanText(item.startupCostEstimate, 250),
        revenueEstimate: cleanText(item.revenueEstimate, 250),
        difficulty: cleanText(item.difficulty, 30),
        timeToFirstRevenue: cleanText(item.timeToFirstRevenue, 150),
        risks: cleanText(item.risks, 500),
        sourceIndexes: indexes,
        evidence: cleanText(item.evidence, 700)
      };
    })
    .filter(item => item.name && item.solution);
}

async function saveOpportunities(workspace, query, opportunities, results) {
  const saved = [];

  for (const item of opportunities) {
    const sourceUrls = item.sourceIndexes
      .map(index => results[index]?.url)
      .filter(Boolean);

    const ref = await workspace.collection("opportunities").add({
      ...item,
      query: cleanText(query, 450),
      sourceUrls,
      status: "RESEARCH",
      verified: false,
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });

    const check = await ref.get();

    if (check.exists) {
      saved.push({
        id: ref.id,
        name: item.name,
        industry: item.industry
      });
    }
  }

  return saved;
}

async function runOpportunityEngine(workspace, query) {
  const queries = buildOpportunityQueries(query);
  const allResults = [];
  const errors = [];

  for (const searchQuery of queries) {
    try {
      const found = await firecrawlSearch(searchQuery);
      allResults.push(...found);
    } catch (error) {
      errors.push(error.message);
    }
  }

  const uniqueResults = allResults
    .filter(item => item.url)
    .filter((item, index, array) =>
      array.findIndex(other => other.url === item.url) === index
    )
    .slice(0, 15);

  await saveResearch(workspace, query, uniqueResults);

  if (!uniqueResults.length) {
    return [
      `UNIVERSAL BUSINESS ENGINE ${VERSION}`,
      "Rezultate web: 0",
      "Oportunități identificate: 0",
      "Nu au fost obținute rezultate web.",
      ...errors
    ].join("\n");
  }

  const opportunities = await analyzeOpportunities(
    query,
    uniqueResults
  );

  const saved = await saveOpportunities(
    workspace,
    query,
    opportunities,
    uniqueResults
  );

  await saveActivity(workspace, "opportunity_engine", {
    query,
    results: uniqueResults.length,
    opportunities: opportunities.length,
    saved: saved.length
  });

  const lines = [
    `UNIVERSAL BUSINESS ENGINE ${VERSION}`,
    "",
    `Căutări executate: ${queries.length}`,
    `Rezultate web: ${uniqueResults.length}`,
    `Oportunități identificate: ${opportunities.length}`,
    `Oportunități salvate: ${saved.length}`,
    ""
  ];

  for (let i = 0; i < opportunities.length; i++) {
    const item = opportunities[i];
    const savedItem = saved.find(x => x.name === item.name);

    lines.push(
      `${i + 1}. ${item.name}`,
      `Industrie: ${item.industry || "Nespecificată"}`,
      `Problemă identificată: ${item.problem || "Neconfirmată"}`,
      `Soluție: ${item.solution}`,
      `Client posibil: ${item.customer || "De identificat"}`,
      `Model de venit: ${item.revenueModel || "De analizat"}`,
      `Cost inițial estimat: ${item.startupCostEstimate || "Necunoscut"}`,
      `Venit estimat: ${item.revenueEstimate || "Necunoscut"}`,
      `Dificultate: ${item.difficulty || "Neclasificată"}`,
      `Primul venit posibil: ${item.timeToFirstRevenue || "Necunoscut"}`,
      `Riscuri: ${item.risks || "Necesită verificare"}`,
      `ID oportunitate: ${savedItem?.id || "Nesalvat"}`,
      `Dovezi: ${item.evidence || "Insuficiente"}`,
      ""
    );
  }

  lines.push(
    "IMPORTANT:",
    "- Oportunitățile sunt ipoteze comerciale, nu profit garantat.",
    "- Costurile și veniturile nu sunt oferte ferme.",
    "- Verifică legislația, autorizațiile și cererea reală.",
    "- Nicio firmă nu a fost contactată automat."
  );

  if (errors.length) {
    lines.push("", "ERORI DE CĂUTARE:", ...errors.slice(0, 3));
  }

  return lines.join("\n");
}

// ======================================================
// 8. UNIVERSAL PROSPECT ENGINE
// ======================================================

async function extractProspectCandidates(query, results) {
  const sources = results.map((item, index) => ({
    sourceIndex: index,
    title: item.title,
    url: item.url,
    description: item.description
  }));

  const text = await groqRequest([
    {
      role: "system",
      content:
        "Identifică firme care ar putea fi clienți sau parteneri " +
        "comerciali pentru criteriul primit. Orice industrie este " +
        "acceptată. Extrage doar nume care apar explicit în surse. " +
        "Nu inventa site-uri, emailuri sau telefoane. " +
        "Directoarele sunt surse de descoperire, nu dovezi de identitate. " +
        "Răspunde exclusiv JSON: " +
        '{"candidates":[{"companyName":"...","country":"...",' +
        '"industry":"...","sourceIndex":0,"businessReason":"...",' +
        '"evidence":"..."}]}. Maximum 5."
    },
    {
      role: "user",
      content: `Criteriu: ${query}\nSurse:\n${JSON.stringify(sources)}`
    }
  ], 1300);

  const parsed = safeJsonParse(text);
  if (!parsed || !Array.isArray(parsed.candidates)) return [];

  return parsed.candidates
    .slice(0, 5)
    .map(candidate => {
      const index = Number(candidate.sourceIndex);

      if (
        !candidate.companyName ||
        !Number.isInteger(index) ||
        index < 0 ||
        index >= results.length
      ) return null;

      const source = results[index];

      if (!nameMatches(
        candidate.companyName,
        `${source.title} ${source.description}`
      )) return null;

      return {
        companyName: cleanText(candidate.companyName, 180),
        country: cleanText(candidate.country, 100),
        industry: cleanText(candidate.industry, 120),
        businessReason: cleanText(candidate.businessReason, 600),
        evidence: cleanText(candidate.evidence, 700),
        discoverySource: source
      };
    })
    .filter(Boolean);
}

function verifyOfficialResult(candidate, results) {
  const discoveryHost = getHost(
    candidate.discoverySource?.url || ""
  );

  const matches = results.filter(result => {
    const host = getHost(result.url);

    if (!host || isDirectoryHost(host)) return false;
    if (discoveryHost && host === discoveryHost) return false;

    return nameMatches(
      candidate.companyName,
      `${result.title} ${result.description} ${host}`
    );
  });

  return matches[0] || null;
}

async function verifyCandidateWebsite(candidate) {
  const query =
    `"${candidate.companyName}" official website ${candidate.country}`;

  const results = await firecrawlSearch(query, 5);
  const match = verifyOfficialResult(candidate, results);

  if (!match) {
    return {
      verified: false,
      reason: "Nu a fost identificat un site propriu suficient de clar."
    };
  }

  let page;

  try {
    page = await firecrawlScrape(match.url);
  } catch (error) {
    return {
      verified: false,
      reason: "Pagina nu a putut fi analizată: " + error.message
    };
  }

  const pageText = `${page.title} ${page.description} ${page.markdown}`;

  if (!nameMatches(candidate.companyName, pageText)) {
    return {
      verified: false,
      reason: "Numele firmei nu a putut fi confirmat în conținutul paginii."
    };
  }

  return {
    verified: true,
    website: match.url,
    sourceUrl: page.url,
    sourceTitle: page.title || match.title,
    sourceEvidence: cleanText(
      `${page.title}. ${page.description}. ${page.markdown}`,
      900
    )
  };
}

async function runProspectEngine(workspace, query) {
  const queries = [
    `${query} companies official websites`,
    `${query} businesses companies`,
    `${query} business directory company names`
  ];

  const allResults = [];
  const errors = [];

  for (const searchQuery of queries) {
    try {
      allResults.push(...await firecrawlSearch(searchQuery));
    } catch (error) {
      errors.push(error.message);
    }
  }

  const results = allResults
    .filter(item => item.url)
    .filter((item, index, array) =>
      array.findIndex(other => other.url === item.url) === index
    )
    .slice(0, 15);

  await saveResearch(workspace, query, results);

  if (!results.length) {
    return [
      `UNIVERSAL PROSPECT ENGINE ${VERSION}`,
      "Rezultate web: 0",
      "Lead-uri salvate: 0",
      ...errors
    ].join("\n");
  }

  const candidates = await extractProspectCandidates(query, results);

  let saved = 0;
  let duplicates = 0;
  let rejected = 0;

  const savedLines = [];
  const rejectedLines = [];

  for (const candidate of candidates) {
    try {
      const verification = await verifyCandidateWebsite(candidate);

      if (!verification.verified) {
        rejected++;
        rejectedLines.push(
          `${candidate.companyName}: ${verification.reason}`
        );
        continue;
      }

      const result = await createLead(workspace, {
        companyName: candidate.companyName,
        country: candidate.country,
        industry: candidate.industry,
        website: verification.website,
        sourceUrl: verification.sourceUrl,
        sourceTitle: verification.sourceTitle,
        sourceEvidence: verification.sourceEvidence,
        discoverySourceUrl: candidate.discoverySource.url,
        discoverySourceTitle: candidate.discoverySource.title,
        opportunityDescription: candidate.businessReason,
        verificationStatus: "WEBSITE_CONTENT_MATCH",
        identityVerified: false,
        contactVerified: false,
        needConfirmed: false
      }, "automatic");

      if (result.duplicate) {
        duplicates++;
      } else {
        saved++;
        savedLines.push(
          `${result.companyName} | ${result.id}`
        );
      }
    } catch (error) {
      rejected++;
      rejectedLines.push(
        `${candidate.companyName}: ${error.message}`
      );
    }
  }

  await saveActivity(workspace, "universal_prospect_engine", {
    query,
    results: results.length,
    candidates: candidates.length,
    saved,
    duplicates,
    rejected
  });

  const lines = [
    `UNIVERSAL PROSPECT ENGINE ${VERSION}`,
    "",
    `Căutări executate: ${queries.length}`,
    `Rezultate web: ${results.length}`,
    `Candidați identificați: ${candidates.length}`,
    `Lead-uri noi salvate: ${saved}`,
    `Duplicate: ${duplicates}`,
    `Candidați respinși: ${rejected}`,
    ""
  ];

  if (savedLines.length) {
    lines.push("LEAD-URI SALVATE:", ...savedLines, "");
  }

  if (rejectedLines.length) {
    lines.push("RESPINȘI:", ...rejectedLines.slice(0, 8), "");
  }

  lines.push(
    "VERIFICARE:",
    "- Site-ul a fost analizat prin Firecrawl.",
    "- Potrivirea numelui pe site nu confirmă juridic identitatea.",
    "- Datele de contact nu sunt confirmate automat.",
    "- Nevoia comercială nu este confirmată automat.",
    "- Lead-urile rămân UNVERIFIED.",
    "- Nu au fost contactate firme."
  );

  return lines.join("\n");
}

// ======================================================
// 9. SALVARE ȘI LISTARE OPORTUNITĂȚI
// ======================================================

async function listOpportunities(workspace) {
  const snapshot = await workspace
    .collection("opportunities")
    .orderBy("createdAt", "desc")
    .limit(20)
    .get();

  if (snapshot.empty) return "Nu există oportunități salvate.";

  return snapshot.docs.map((doc, index) => {
    const item = doc.data();

    return [
      `${index + 1}. ${item.name || "Fără nume"}`,
      `Industrie: ${item.industry || "Nespecificată"}`,
      `Model: ${item.revenueModel || "Nespecificat"}`,
      `Statut: ${item.status || "RESEARCH"}`,
      `ID: ${doc.id}`
    ].join(" | ");
  }).join("\n");
}

// ======================================================
// 10. GOALS
// ======================================================

async function addGoal(workspace, text) {
  const ref = await workspace.collection("goals").add({
    text: cleanText(text, 500),
    status: "active",
    createdAt: admin.firestore.FieldValue.serverTimestamp()
  });

  return `Obiectiv salvat. ID: ${ref.id}`;
}

async function listGoals(workspace) {
  const snapshot = await workspace
    .collection("goals")
    .limit(30)
    .get();

  if (snapshot.empty) return "Nu există obiective salvate.";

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
    `Piață: ${policy.scope}`,
    `Valoare maximă contract: ${policy.maxContractValue} ${policy.currency}`,
    `Cercetare autonomă: ${policy.autonomousResearch ? "DA" : "NU"}`,
    `Descoperire oportunități: ${policy.autonomousOpportunityDiscovery ? "DA" : "NU"}`,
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
    firestore: "NECONFIRMAT",
    groq: "NECONFIRMAT",
    firecrawl: "NECONFIRMAT",
    firecrawlResults: 0,
    crm: "NECONFIRMAT",
    crmReadback: "NECONFIRMAT",
    crmLeads: 0,
    crmSaved: 0,
    crmManual: 0,
    crmAutomatic: 0,
    opportunities: 0,
    errors: []
  };

  try {
    await workspace.get();
    result.firestore = "OK";
  } catch (error) {
    result.firestore = "EROARE";
    result.errors.push("Firestore: " + error.message);
  }

  try {
    const answer = await groqRequest([
      { role: "user", content: "Răspunde numai cu OK." }
    ], 100);

    result.groq = answer.toUpperCase().includes("OK")
      ? "OK"
      : "RĂSPUNS NEAȘTEPTAT";
  } catch (error) {
    result.groq = "EROARE";
    result.errors.push("Groq: " + error.message);
  }

  try {
    const found = await firecrawlSearch("official Firecrawl website");
    result.firecrawlResults = found.length;
    result.firecrawl = found.length ? "OK" : "FĂRĂ REZULTATE";
  } catch (error) {
    result.firecrawl = "EROARE";
    result.errors.push("Firecrawl: " + error.message);
  }

  try {
    await migrateLegacyLeads(workspace);

    const snapshot = await workspace
      .collection("leads")
      .limit(MAX_CRM_SCAN)
      .get();

    result.crm = "OK";
    result.crmReadback = "OK";
    result.crmLeads = snapshot.size;

    for (const doc of snapshot.docs) {
      const data = doc.data();

      if (data.crmStatus === "SAVED") result.crmSaved++;
      if (data.origin === "automatic") result.crmAutomatic++;
      else result.crmManual++;
    }
  } catch (error) {
    result.crm = "EROARE";
    result.crmReadback = "EROARE";
    result.errors.push("CRM: " + error.message);
  }

  try {
    const snapshot = await workspace
      .collection("opportunities")
      .limit(100)
      .get();

    result.opportunities = snapshot.size;
  } catch (error) {
    result.errors.push("Oportunități: " + error.message);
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
    `Oportunități salvate: ${result.opportunities}`,
    "",
    result.errors.length
      ? "ERORI:\n" + result.errors.join("\n")
      : "Verificările executate fără erori raportate."
  ].join("\n");
}

// ======================================================
// 13. SYSTEM PROMPT UNIVERSAL
// ======================================================

async function buildSystemPrompt(workspace) {
  const [memory, policy] = await Promise.all([
    getMemorySummary(workspace),
    getPolicy(workspace)
  ]);

  return [
    `Ești AGENT X ${VERSION}, agent global de dezvoltare a afacerilor.`,
    "Răspunde în limba utilizatorului; implicit română.",
    "Analizează orice industrie și orice piață.",
    "Obiectiv: identificarea și dezvoltarea oportunităților comerciale legale.",
    "Prioritate: modele care pot începe fără investiție inițială sau cu investiție minimă.",
    `Piață: ${policy.scope}.`,
    `Limita contractuală: ${policy.maxContractValue} ${policy.currency}.`,
    "",
    "REGULI:",
    "- Nu inventa surse, firme, persoane, date sau rezultate.",
    "- Separă faptele, ipotezele și estimările.",
    "- Nu prezenta estimările financiare ca profit garantat.",
    "- Nu presupune că o firmă dorește să cumpere ceva fără dovezi.",
    "- Nu pretinde că ai contactat clienți sau ai încheiat contracte.",
    "- Nu face plăți, transferuri, credite sau asumări de datorii.",
    "- Nu accepta contracte în numele utilizatorului.",
    "- Menționează autorizațiile și riscurile legale când sunt relevante.",
    "- Folosește sursele web primite pentru informații actuale.",
    "- Dacă nu ai suficiente date, spune clar ce lipsește.",
    "",
    "AUTONOMIE:",
    `Cercetare: ${policy.autonomousResearch}`,
    `Oportunități: ${policy.autonomousOpportunityDiscovery}`,
    `Lead-uri: ${policy.autonomousLeadDiscovery}`,
    `Pregătire oferte: ${policy.autonomousOfferPreparation}`,
    `Negociere: ${policy.autonomousNegotiation}`,
    `Contactare: ${policy.autonomousOutreach}`,
    `Acceptare contracte: ${policy.autonomousContractAcceptance}`,
    "",
    `MEMORIE:\n${memory || "Nu există încă memorie salvată."}`
  ].join("\n");
}

// ======================================================
// 14. COMMAND HANDLER
// ======================================================

async function handleCommand(workspace, message) {
  const text = message.trim();

  if (/^(diagnostic agent x|testare sistem)$/i.test(text)) {
    const result = await runDiagnostic(workspace);

    return {
      handled: true,
      response: formatDiagnostic(result),
      diagnostic: result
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
        `${lead.industry || "Industrie necunoscută"} | ` +
        `${lead.qualification || "UNVERIFIED"} | ` +
        `${lead.crmStatus || "PENDING_WRITE"} | ${lead.id}`
      );
    }

    return { handled: true, response: lines.join("\n") };
  }

  if (/^\/leads$/i.test(text)) {
    const leads = await listLeads(workspace, 20);

    return {
      handled: true,
      response: leads.length
        ? leads.map((lead, index) =>
            `${index + 1}. ${lead.companyName || lead.name || "Fără nume"} – ` +
            `${lead.industry || "Nespecificată"} – ` +
            `${lead.origin || "manual"} – ${lead.crmStatus || "PENDING_WRITE"}`
          ).join("\n")
        : "CRM: nu există lead-uri."
    };
  }

  if (/^\/opportunities$/i.test(text)) {
    return {
      handled: true,
      response: await listOpportunities(workspace)
    };
  }

  if (text.startsWith("/opportunity ")) {
    const query = cleanText(text.slice(13), 500);

    if (!query) {
      return {
        handled: true,
        response:
          "Exemplu: /opportunity oportunități globale cu investiție inițială zero"
      };
    }

    return {
      handled: true,
      response: await runOpportunityEngine(workspace, query)
    };
  }

  if (text.startsWith("/prospect ")) {
    const query = cleanText(text.slice(10), 500);

    if (!query) {
      return {
        handled: true,
        response:
          "Exemplu: /prospect firme mici din Germania care pot cumpăra servicii digitale"
      };
    }

    return {
      handled: true,
      response: await runProspectEngine(workspace, query)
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
        ? `Lead existent. ID: ${result.id}`
        : [
            "CRM_SAVED: confirmat prin citire Firestore.",
            `Companie: ${result.companyName}`,
            `Document ID: ${result.id}`,
            `Statut: ${result.crmStatus}`,
            `Origine: manual`
          ].join("\n")
    };
  }

  if (text.startsWith("/lead ")) {
    const parts = text.slice(6).split("|").map(x => x.trim());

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

  return { handled: false };
}

// ======================================================
// 15. MAIN API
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

    const commandResult = await handleCommand(workspace, userText);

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
          : {})
      });
    }

    // Căutare web la cerere explicită.
    let webResults = [];
    let webSearchPerformed = false;
    let webSearchError = "";

    const shouldSearchWeb =
      /\b(caut[aă]|cauta|cerceteaz[aă]|verific[aă]|verifica|internet|online|web|site-uri|companii|firme|lead-uri|prospecte|clienți|clienti|concurenți|concurenti|prețuri|preturi|actual|ultimele|astăzi|astazi|today|latest|piață|piata|oportunități|oportunitati|industrie|market)\b/i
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
