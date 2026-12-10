import admin from "firebase-admin";

// ======================================================
// AGENT X 0.9.6 GLOBAL
// Firebase + Groq + Firecrawl + CRM + Cloud Memory
// ======================================================

const VERSION = "0.9.6";
const MODEL = "openai/gpt-oss-120b";

const MAX_MESSAGES = 8;
const MAX_USER_MESSAGE = 1800;
const MAX_WEB_RESULTS = 5;
const MAX_WEB_TEXT = 650;
const MAX_MEMORY = 1200;
const MAX_COMPLETION_TOKENS = 1800;
const MAX_CRM_SCAN = 100;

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

  const decoded = await admin.auth().verifyIdToken(token);
  return decoded;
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
// 2. UTILS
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
    return new URL(value).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return "";
  }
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
    "the", "and", "for", "with", "from", "company",
    "companies", "group", "services", "solutions",
    "gmbh", "ltd", "limited", "inc", "llc", "srl",
    "sa", "ag", "bv", "oy", "ab", "firma"
  ]);

  return normalizeName(value)
    .split(" ")
    .filter(token => token.length > 2 && !ignored.has(token));
}

function nameMatchesSource(name, sourceText) {
  const nameTokens = meaningfulTokens(name);
  const sourceTokens = new Set(meaningfulTokens(sourceText));

  if (!nameTokens.length) return false;

  const matches = nameTokens.filter(token => sourceTokens.has(token));
  return matches.length >= Math.max(1, Math.ceil(nameTokens.length * 0.6));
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

async function groqRequest(messages, maxTokens = MAX_COMPLETION_TOKENS) {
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
    const detail =
      data?.error?.message ||
      data?.message ||
      `HTTP ${response.status}`;

    throw new Error(`Groq: ${detail}`);
  }

  const choice = data?.choices?.[0];
  const content = extractGroqText(choice?.message);

  console.log("GROQ STATUS:", response.status);
  console.log("GROQ FINISH REASON:", choice?.finish_reason);
  console.log("GROQ CONTENT LENGTH:", content.length);
  console.log("GROQ USAGE:", JSON.stringify(data?.usage || {}));

  if (!content) {
    const finish = choice?.finish_reason || "necunoscut";
    throw new Error(
      `Groq nu a returnat text. finish_reason=${finish}.`
    );
  }

  return content;
}

// ======================================================
// 4. FIRECRAWL – NORMALIZARE REZULTATE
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

  if (
    !list &&
    (payload.url || payload.link || payload.title)
  ) {
    list = [payload];
  }

  if (!Array.isArray(list)) return [];

  return list
    .slice(0, MAX_WEB_RESULTS * 3)
    .map(item => {
      const url = normalizeUrl(
        item?.url ||
        item?.link ||
        item?.sourceURL ||
        item?.sourceUrl ||
        ""
      );

      return {
        title: cleanText(
          item?.title ||
          item?.metadata?.title ||
          item?.name ||
          "",
          250
        ),
        url,
        description: cleanText(
          item?.description ||
          item?.snippet ||
          item?.markdown ||
          item?.content ||
          item?.metadata?.description ||
          "",
          MAX_WEB_TEXT
        )
      };
    })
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
  console.log(
    "FIRECRAWL RESPONSE KEYS:",
    Object.keys(data || {}).join(",")
  );

  return results;
}

// ======================================================
// 5. FIRESTORE – ACTIVITY, MEMORY, RESEARCH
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
// 6. CRM – CREARE, DEDUPLICARE, MIGRARE
// ======================================================

function prepareLead(input, origin = "manual") {
  const companyName = cleanText(
    input.companyName || input.name || "",
    180
  );

  const website = normalizeUrl(input.website || "");
  const sourceUrl = normalizeUrl(input.sourceUrl || "");

  return {
    companyName,
    country: cleanText(input.country || "", 100),
    registrationNumber: cleanText(input.registrationNumber || "", 100),
    registrationCountry: cleanText(input.registrationCountry || "", 100),
    website,
    email: cleanText(input.email || "", 180),
    phone: cleanText(input.phone || "", 80),
    contactPage: normalizeUrl(input.contactPage || ""),
    needDescription: cleanText(
      input.needDescription || input.notes || "",
      1200
    ),
    serviceProposal: cleanText(input.serviceProposal || "", 800),
    estimatedContractValueEur:
      Number(input.estimatedContractValueEur) || null,

    sourceUrl,
    sourceTitle: cleanText(input.sourceTitle || "", 250),
    sourceEvidence: cleanText(input.sourceEvidence || "", 900),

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
    const oldRegistration = normalizeName(old.registrationNumber);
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

  // Confirmare prin citire după scriere.
  const firstRead = await ref.get();

  if (!firstRead.exists) {
    throw new Error("Lead-ul nu a putut fi confirmat în Firestore.");
  }

  await ref.update({
    crmStatus: "SAVED",
    savedAt: admin.firestore.FieldValue.serverTimestamp()
  });

  // Confirmare finală a statutului.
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

    // Migrare numai pentru documente existente, citibile și cu nume.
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
// 7. PROSPECT ENGINE – EXTRAGERE ȘI VALIDARE
// ======================================================

function buildProspectPrompt(query, results) {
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
        "Ești un analist de prospectare B2B. Extrage companii reale " +
        "numai din sursele furnizate. Nu inventa nume, domenii, " +
        "persoane, emailuri, telefoane, nevoi sau numere de înregistrare. " +
        "Dacă sursa nu dovedește o nevoie, formulează o ipoteză și " +
        "marcheaz-o clar ca neconfirmată. Nu pretinde că ai contactat " +
        "firma. Răspunde exclusiv cu JSON valid în forma: " +
        '{"candidates":[{"companyName":"...","country":"...",' +
        '"sourceIndex":0,"website":"https://...","needHypothesis":"...",' +
        '"evidence":"fragment susținut de sursă","serviceProposal":"..."}]}. ' +
        "Folosește sourceIndex exact din lista primită. Maximum 5 candidați. " +
        "Dacă nu există companii identificabile, returnează candidates: []."
    },
    {
      role: "user",
      content:
        `Criteriu de prospectare: ${clip(query, 500)}\n\n` +
        `Surse:\n${JSON.stringify(sources)}`
    }
  ];
}

function validateProspect(candidate, results, query) {
  const reasons = [];

  const companyName = cleanText(candidate.companyName, 180);
  const sourceIndex = Number(candidate.sourceIndex);

  if (!companyName) {
    reasons.push("nume firmă lipsă");
  }

  if (
    !Number.isInteger(sourceIndex) ||
    sourceIndex < 0 ||
    sourceIndex >= results.length
  ) {
    reasons.push("sourceIndex invalid");
  }

  if (reasons.length) {
    return { valid: false, reasons };
  }

  const source = results[sourceIndex];
  const sourceText = `${source.title} ${source.description}`;

  if (!nameMatchesSource(companyName, sourceText)) {
    reasons.push("numele firmei nu este susținut suficient de sursă");
  }

  const evidence = cleanText(candidate.evidence, 900);

  if (
    evidence &&
    !nameMatchesSource(companyName, `${evidence} ${sourceText}`)
  ) {
    reasons.push("fragmentul de dovadă nu corespunde sursei");
  }

  if (!source.url) {
    reasons.push("sursă fără URL");
  }

  if (reasons.length) {
    return { valid: false, reasons };
  }

  const proposedWebsite = normalizeUrl(candidate.website || "");
  const proposedHost = getHost(proposedWebsite);
  const sourceHost = getHost(source.url);
  const combinedSourceText = sourceText.toLowerCase();

  // Website-ul firmei este acceptat numai dacă domeniul este
  // chiar domeniul sursei sau apare explicit în conținutul sursei.
  let verifiedWebsiteReference = "";

  if (
    proposedWebsite &&
    (
      proposedHost === sourceHost ||
      combinedSourceText.includes(proposedHost)
    )
  ) {
    verifiedWebsiteReference = proposedWebsite;
  }

  return {
    valid: true,
    source,
    lead: {
      companyName,
      country: cleanText(candidate.country || "", 100),
      website: verifiedWebsiteReference,
      sourceUrl: source.url,
      sourceTitle: source.title,
      sourceEvidence: evidence || source.description,
      needDescription: cleanText(
        candidate.needHypothesis ||
        "Nevoia comercială nu este confirmată; necesită verificare.",
        1200
      ),
      serviceProposal: cleanText(candidate.serviceProposal || "", 800),
      identityVerified: false,
      contactVerified: false,
      needConfirmed: false
    }
  };
}

async function extractProspects(query, results) {
  const parsedText = await groqRequest(
    buildProspectPrompt(query, results),
    1500
  );

  const parsed = safeJsonParse(parsedText);

  if (!parsed) {
    console.log("PROSPECT JSON PARSE FAILED:", clip(parsedText, 1000));

    return {
      candidates: [],
      rejected: [{ reason: "răspunsul AI nu a fost JSON valid" }]
    };
  }

  const rawCandidates = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed.candidates)
      ? parsed.candidates
      : [];

  const candidates = [];
  const rejected = [];

  for (const candidate of rawCandidates.slice(0, 10)) {
    const validation = validateProspect(candidate, results, query);

    if (!validation.valid) {
      rejected.push({
        companyName: clip(candidate?.companyName || "", 120),
        reason: validation.reasons.join("; ")
      });
      continue;
    }

    candidates.push(validation.lead);
  }

  console.log("PROSPECT AI CANDIDATES:", rawCandidates.length);
  console.log("PROSPECT VALID CANDIDATES:", candidates.length);
  console.log("PROSPECT REJECTED:", JSON.stringify(rejected));

  return { candidates, rejected };
}

async function runProspectEngine(workspace, query) {
  const queries = [
    `${query} companies businesses official website`,
    `${query} companies business needs services`,
    `${query} companies contact official website`
  ];

  const allResults = [];
  const searchErrors = [];

  for (const searchQuery of queries) {
    try {
      const results = await firecrawlSearch(searchQuery);
      allResults.push(...results);
    } catch (error) {
      searchErrors.push(error.message);
      console.error("PROSPECT SEARCH ERROR:", error.message);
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
    return {
      text:
        "REAL LEAD ENGINE 0.9.6\n" +
        "Căutări executate: 3\n" +
        "Rezultate web: 0\n" +
        "Candidați extrași: 0\n" +
        "Lead-uri noi salvate: 0\n\n" +
        "Nu am obținut rezultate web. " +
        searchErrors.join(" | "),
      stats: {
        searches: 3,
        results: 0,
        extracted: 0,
        saved: 0,
        duplicates: 0
      }
    };
  }

  const extraction = await extractProspects(query, uniqueResults);

  let saved = 0;
  let duplicates = 0;
  const saveErrors = [];

  for (const candidate of extraction.candidates) {
    try {
      const result = await createLead(
        workspace,
        candidate,
        "automatic"
      );

      if (result.duplicate) {
        duplicates++;
      } else {
        saved++;
      }
    } catch (error) {
      saveErrors.push(
        `${candidate.companyName}: ${error.message}`
      );
    }
  }

  await saveActivity(workspace, "prospect_engine", {
    query,
    results: uniqueResults.length,
    extracted: extraction.candidates.length,
    saved,
    duplicates,
    rejected: extraction.rejected.length
  });

  const rejectionLines = extraction.rejected
    .slice(0, 5)
    .map(item =>
      `- ${item.companyName || "Candidat"}: ${item.reason}`
    );

  const sourceLines = uniqueResults
    .slice(0, 5)
    .map((item, index) =>
      `${index + 1}. ${item.title || "Sursă web"}\n${item.url}`
    );

  const output = [
    "REAL LEAD ENGINE 0.9.6",
    `Căutări executate: 3`,
    `Rezultate web: ${uniqueResults.length}`,
    `Candidați extrași: ${extraction.candidates.length}`,
    `Lead-uri noi salvate: ${saved}`,
    `Duplicate: ${duplicates}`,
    `Candidați respinși: ${extraction.rejected.length}`,
    "",
    "SURSE WEB:",
    ...sourceLines,
    "",
    "VALIDARE:",
    "Toți candidații salvați automat au calificarea UNVERIFIED.",
    "O sursă web nu confirmă automat identitatea, datele de contact sau nevoia comercială."
  ];

  if (rejectionLines.length) {
    output.push("", "MOTIVE DE RESPINGERE:", ...rejectionLines);
  }

  if (saveErrors.length) {
    output.push(
      "",
      "ERORI LA SALVARE:",
      ...saveErrors.slice(0, 5)
    );
  }

  if (!extraction.candidates.length) {
    output.push(
      "",
      "Nu au fost salvate firme noi. Verifică sursele de mai sus; " +
      "motorul nu va transforma automat orice rezultat web într-un client."
    );
  }

  return {
    text: output.join("\n"),
    stats: {
      searches: 3,
      results: uniqueResults.length,
      extracted: extraction.candidates.length,
      saved,
      duplicates,
      rejected: extraction.rejected.length
    }
  };
}

// ======================================================
// 8. GOALS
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

  if (snapshot.empty) return "Nu există obiective salvate.";

  return snapshot.docs.map((doc, index) => {
    const data = doc.data();
    return `${index + 1}. ${data.text || "(fără text)"} – ${data.status || "activ"}`;
  }).join("\n");
}

// ======================================================
// 9. POLICY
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
    "Acțiunile financiare și asumarea de obligații sunt interzise."
  ].join("\n");
}

// ======================================================
// 10. DIAGNOSTIC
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
    const results = await firecrawlSearch("official Firecrawl website");
    result.firecrawlResults = results.length;
    result.firecrawl = results.length ? "OK" : "FĂRĂ REZULTATE";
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
// 11. SYSTEM PROMPT
// ======================================================

async function buildSystemPrompt(workspace) {
  const [memory, policy] = await Promise.all([
    getMemorySummary(workspace),
    getPolicy(workspace)
  ]);

  return [
    `Ești AGENT X ${VERSION}, agent AI pentru dezvoltarea unei afaceri.`,
    "Răspunde în limba utilizatorului; implicit română.",
    "Obiectiv: dezvoltarea legală a unei afaceri, cu investiție inițială minimă.",
    `Piață: ${policy.scope}.`,
    `Limita maximă contractuală configurată: ${policy.maxContractValue} ${policy.currency}.`,
    "",
    "REGULI OBLIGATORII:",
    "- Nu inventa firme, persoane, site-uri, emailuri, telefoane sau rezultate.",
    "- Nu declara o companie verificată dacă sursele nu confirmă acest lucru.",
    "- Separă faptele confirmate de ipoteze și estimări.",
    "- Nu afirma că ai trimis mesaje, ai sunat sau ai încheiat contracte.",
    "- Pregătirea ofertelor și cercetarea nu înseamnă acceptarea unui contract.",
    "- Nu efectua plăți, transferuri, credite sau asumări de datorii.",
    "- Nu promite rezultate financiare garantate.",
    "- Pentru informații actuale, folosește rezultatele web furnizate în conversație.",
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
// 12. COMMAND HANDLER
// ======================================================

async function handleCommand(workspace, message) {
  const text = message.trim();

  if (/^diagnostic agent x$/i.test(text) || /^testare sistem$/i.test(text)) {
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
    const parts = text.slice(6).split("|").map(item => item.trim());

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
          "Scrie criteriul de prospectare. Exemplu: /prospect firme mici care au nevoie de SEO | Germania"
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
// 13. MAIN API HANDLER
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

    // Comenzi directe: CRM, prospectare, diagnostic, obiective.
    const commandResult = await handleCommand(workspace, userText);

    if (commandResult.handled) {
      await saveActivity(workspace, "command", {
        command: userText.slice(0, 150)
      });

      return res.status(200).json({
        response: commandResult.response,
        agent: `AGENT X ${VERSION} GLOBAL`,
        version: VERSION,
        ...(
          commandResult.diagnostic
            ? { diagnostic: commandResult.diagnostic }
            : {}
        ),
        ...(
          commandResult.prospectStats
            ? { prospectStats: commandResult.prospectStats }
            : {}
        )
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
      ? "\n\nREZULTATE WEB OBȚINUTE PRIN FIRECRAWL:\n" +
        webResults.map((item, index) =>
          `${index + 1}. ${item.title}\n` +
          `URL: ${item.url}\n` +
          `Descriere: ${item.description}`
        ).join("\n\n") +
        "\n\nFolosește aceste surse. Nu inventa informații care nu apar în ele."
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

    // Memoria se actualizează separat; eșecul ei nu blochează răspunsul.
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
