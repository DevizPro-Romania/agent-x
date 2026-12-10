
import admin from "firebase-admin";

// ======================================================
// AGENT X 0.9.5 GLOBAL
// REAL LEAD ENGINE + FIREBASE + GROQ + FIRECRAWL + CRM
// ======================================================

const VERSION = "0.9.5";
const MODEL = "openai/gpt-oss-120b";

const MAX_USER_MESSAGE = 1400;
const MAX_MESSAGES = 8;
const MAX_WEB_RESULTS = 5;
const MAX_WEB_TEXT = 900;
const MAX_MEMORY = 1000;
const MAX_COMPLETION_TOKENS = 2048;
const MAX_PROSPECTS_PER_RUN = 5;

const DEFAULT_POLICY = {
  version: VERSION,
  scope: "GLOBAL",
  currency: "EUR",
  maxContractValue: 100000,
  autonomousResearch: true,
  autonomousLeadDiscovery: true,
  autonomousOfferPreparation: true,
  autonomousNegotiation: true,
  autonomousOutreach: false,
  autonomousContractAcceptance: false,
  requiresLegalMandate: true,
  prohibitedActions: [
    "credite",
    "imprumuturi",
    "transferuri bancare",
    "plati",
    "garantii personale",
    "asumarea de datorii",
    "contracte cu clauze neobisnuite"
  ]
};

// ======================================================
// FIREBASE ADMIN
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
  } catch {
    throw new Error("FIREBASE_SERVICE_ACCOUNT nu conține JSON valid.");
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

// ======================================================
// UTILITARE
// ======================================================

function clip(value, max) {
  return String(value ?? "").slice(0, max);
}

function safeJson(value, max = 2500) {
  try {
    return clip(JSON.stringify(value), max);
  } catch {
    return "{}";
  }
}

function cleanMessages(messages) {
  if (!Array.isArray(messages)) return [];

  return messages
    .filter(m =>
      m &&
      ["user", "assistant"].includes(m.role) &&
      typeof m.content === "string"
    )
    .slice(-MAX_MESSAGES)
    .map(m => ({
      role: m.role,
      content: clip(m.content, MAX_USER_MESSAGE)
    }));
}

function getLastUserMessage(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") {
      return messages[i].content;
    }
  }

  return "";
}

function extractText(content) {
  if (typeof content === "string") {
    return content.trim();
  }

  if (Array.isArray(content)) {
    return content
      .map(item =>
        typeof item === "string"
          ? item
          : item?.text || ""
      )
      .join("\n")
      .trim();
  }

  return "";
}

function validUrl(value) {
  try {
    const url = new URL(String(value));

    return (
      ["http:", "https:"].includes(url.protocol) &&
      Boolean(url.hostname)
    );
  } catch {
    return false;
  }
}

function normalizeWebsite(value) {
  if (!value) return "";

  try {
    const url = new URL(
      value.startsWith("http") ? value : `https://${value}`
    );

    return url.hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

function normalizeText(value) {
  return String(value || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function parseJsonFromAI(text) {
  const cleaned = String(text || "")
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();

  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");

    if (start >= 0 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }

    throw new Error("AI nu a returnat JSON valid.");
  }
}

// ======================================================
// GROQ AI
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
        Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: MODEL,
        messages,
        max_completion_tokens: maxTokens,
        reasoning_effort: "low",
        temperature: 0.2
      })
    }
  );

  const raw = await response.text();

  let data;

  try {
    data = JSON.parse(raw);
  } catch {
    console.error("GROQ INVALID JSON:", raw.slice(0, 500));
    throw new Error("Groq a returnat JSON invalid.");
  }

  if (!response.ok) {
    console.error(
      "GROQ API ERROR:",
      safeJson(data.error || data, 1000)
    );

    throw new Error(
      data.error?.message || `Groq HTTP ${response.status}`
    );
  }

  const choice = data.choices?.[0];
  const answer = extractText(choice?.message?.content);
  const finishReason = choice?.finish_reason || "unknown";

  console.log("GROQ STATUS:", response.status);
  console.log("GROQ FINISH:", finishReason);
  console.log("GROQ CONTENT LENGTH:", answer.length);

  if (answer) return answer;

  throw new Error(
    `Groq nu a returnat text. finish_reason=${finishReason}`
  );
}

// ======================================================
// FIRECRAWL - NORMALIZARE REZULTATE
// ======================================================

function normalizeFirecrawlResults(data) {
  if (!data || typeof data !== "object") return [];

  const candidates = [
    data.data,
    data.results,
    data.web,
    data.organic,
    data.searchResults,
    data.data?.web,
    data.data?.results,
    data.data?.organic,
    data.data?.items,
    data.data?.searchResults
  ];

  let items = candidates.find(Array.isArray);

  if (
    !items &&
    data.data &&
    typeof data.data === "object" &&
    (data.data.url || data.data.title)
  ) {
    items = [data.data];
  }

  if (!items && (data.url || data.title)) {
    items = [data];
  }

  if (!items) {
    console.error(
      "FIRECRAWL UNKNOWN STRUCTURE:",
      safeJson(Object.keys(data), 700)
    );
    return [];
  }

  return items
    .slice(0, MAX_WEB_RESULTS)
    .map(item => ({
      title: clip(
        item.title || item.metadata?.title || "Fără titlu",
        180
      ),
      url: clip(
        item.url ||
        item.link ||
        item.metadata?.sourceURL ||
        item.metadata?.url ||
        "",
        500
      ),
      description: clip(
        item.description ||
        item.snippet ||
        item.markdown ||
        item.content ||
        item.text ||
        "",
        MAX_WEB_TEXT
      )
    }))
    .filter(item => validUrl(item.url));
}

// ======================================================
// FIRECRAWL SEARCH
// ======================================================

async function firecrawlSearch(query, limit = MAX_WEB_RESULTS) {
  if (!process.env.FIRECRAWL_API_KEY) {
    throw new Error("FIRECRAWL_API_KEY lipsește.");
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
        query: clip(query, 350),
        limit: Math.min(limit, MAX_WEB_RESULTS)
      })
    }
  );

  const raw = await response.text();

  let data;

  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error("Răspuns Firecrawl invalid.");
  }

  console.log("FIRECRAWL STATUS:", response.status);

  if (!response.ok || data.success === false) {
    throw new Error(
      data.error?.message ||
      data.error ||
      `Firecrawl HTTP ${response.status}`
    );
  }

  const results = normalizeFirecrawlResults(data);

  console.log("FIRECRAWL RESULTS:", results.length);

  return {
    success: true,
    results,
    resultCount: results.length
  };
}

// ======================================================
// FIRESTORE WORKSPACE
// ======================================================

function getWorkspace(db, uid) {
  return db
    .collection("agent_x_users")
    .doc(uid)
    .collection("private")
    .doc("workspace");
}

async function getPolicy(workspace) {
  const ref = workspace.collection("settings").doc("autonomy");
  const snap = await ref.get();

  if (!snap.exists) {
    await ref.set(DEFAULT_POLICY);
    return DEFAULT_POLICY;
  }

  return {
    ...DEFAULT_POLICY,
    ...snap.data()
  };
}

async function saveActivity(workspace, action, details = {}) {
  await workspace.collection("activity_log").add({
    action,
    details,
    createdAt: admin.firestore.FieldValue.serverTimestamp()
  });
}

async function saveResearch(workspace, query, results) {
  await workspace.collection("research").add({
    query: clip(query, 350),
    results,
    createdAt: admin.firestore.FieldValue.serverTimestamp()
  });
}

// ======================================================
// CRM - LEAD-URI ȘI DEDUPLICARE
// ======================================================

function getLeadCollection(workspace) {
  return workspace.collection("leads");
}

function parseLeadInput(input) {
  const raw = input.trim();

  if (raw.startsWith("{")) {
    try {
      return JSON.parse(raw);
    } catch {
      throw new Error("JSON-ul lead-ului nu este valid.");
    }
  }

  const fields = raw.split("|").map(x => x.trim());

  return {
    companyName: fields[0],
    website: fields[1] || "",
    email: fields[2] || "",
    notes: fields.slice(3).join(" | ")
  };
}

function prepareLead(input, options = {}) {
  const companyName = clip(
    input.companyName || input.name || "",
    180
  ).trim();

  if (!companyName) {
    throw new Error("Numele companiei este obligatoriu.");
  }

  const website = clip(input.website || "", 350).trim();

  const sourceUrls = Array.isArray(input.sourceUrls)
    ? input.sourceUrls
        .filter(validUrl)
        .slice(0, 10)
        .map(url => clip(url, 500))
    : [];

  const sourceIdentity = validUrl(input.sourceIdentity)
    ? clip(input.sourceIdentity, 500)
    : "";

  const sourceContact = validUrl(input.sourceContact)
    ? clip(input.sourceContact, 500)
    : "";

  const sourceNeed = validUrl(input.sourceNeed)
    ? clip(input.sourceNeed, 500)
    : "";

  // Versiunea 0.9.5 nu acordă automat calificarea
  // doar pentru că un model sau utilizator trimite true.
  // Candidații găsiți prin căutare rămân neverificați.

  return {
    companyName,
    country: clip(input.country || "", 100),

    registrationNumber: clip(
      input.registrationNumber || "",
      100
    ),

    registrationCountry: clip(
      input.registrationCountry || "",
      80
    ),

    website,
    websiteKey: normalizeWebsite(website),

    email: clip(input.email || "", 180),
    phone: clip(input.phone || "", 60),
    contactPage: validUrl(input.contactPage)
      ? clip(input.contactPage, 500)
      : "",

    needDescription: clip(
      input.needDescription || input.need || "",
      800
    ),

    needStatus: options.discovered
      ? "HYPOTHESIS"
      : "UNCONFIRMED",

    serviceProposal: clip(
      input.serviceProposal || "",
      800
    ),

    estimatedContractValueEur:
      Number.isFinite(Number(input.estimatedContractValueEur)) &&
      input.estimatedContractValueEur !== null &&
      input.estimatedContractValueEur !== ""
        ? Math.max(0, Number(input.estimatedContractValueEur))
        : null,

    identityVerified: false,
    contactVerified: false,
    needConfirmed: false,

    verification: {
      identity: "NOT_VERIFIED",
      contact: "NOT_VERIFIED",
      need: "NOT_VERIFIED"
    },

    sourceIdentity,
    sourceContact,
    sourceNeed,
    sourceUrls,

    qualificationStatus: "UNVERIFIED",
    crmStatus: "PENDING_WRITE",

    notes: clip(input.notes || "", 1200),

    discoveryMethod: options.discovered
      ? "FIRECRAWL_SEARCH"
      : "MANUAL_ENTRY",

    source: "Agent X",
    schemaVersion: VERSION
  };
}

async function findDuplicateLead(collection, lead) {
  if (lead.websiteKey) {
    const byWebsite = await collection
      .where("websiteKey", "==", lead.websiteKey)
      .limit(1)
      .get();

    if (!byWebsite.empty) {
      return byWebsite.docs[0];
    }
  }

  if (lead.registrationNumber && lead.registrationCountry) {
    const byRegistration = await collection
      .where("registrationNumber", "==", lead.registrationNumber)
      .where("registrationCountry", "==", lead.registrationCountry)
      .limit(1)
      .get();

    if (!byRegistration.empty) {
      return byRegistration.docs[0];
    }
  }

  return null;
}

async function createLead(workspace, input, options = {}) {
  const collection = getLeadCollection(workspace);
  const lead = prepareLead(input, options);

  const duplicate = await findDuplicateLead(collection, lead);

  if (duplicate) {
    return {
      saved: false,
      duplicate: true,
      id: duplicate.id,
      lead: duplicate.data()
    };
  }

  const ref = collection.doc();

  const record = {
    ...lead,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp()
  };

  await ref.set(record);

  // Prima citire după scriere.
  const firstRead = await ref.get();

  if (!firstRead.exists) {
    throw new Error(
      "CRM: documentul nu există după operația de scriere."
    );
  }

  // Corectăm statutul în baza de date.
  await ref.update({
    crmStatus: "SAVED",
    updatedAt: admin.firestore.FieldValue.serverTimestamp()
  });

  // A doua citire confirmă și statutul final.
  const finalRead = await ref.get();

  if (
    !finalRead.exists ||
    finalRead.data()?.crmStatus !== "SAVED" ||
    finalRead.data()?.companyName !== lead.companyName
  ) {
    throw new Error(
      "CRM: citirea finală nu a confirmat salvarea."
    );
  }

  await saveActivity(workspace, "lead_created", {
    leadId: ref.id,
    companyName: lead.companyName,
    qualificationStatus: "UNVERIFIED",
    crmStatus: "SAVED",
    discoveryMethod: lead.discoveryMethod
  });

  return {
    saved: true,
    duplicate: false,
    id: ref.id,
    crmStatus: "SAVED",
    qualificationStatus: "UNVERIFIED",
    lead: finalRead.data()
  };
}

async function listLeads(workspace, limit = 30) {
  const snap = await getLeadCollection(workspace)
    .orderBy("createdAt", "desc")
    .limit(limit)
    .get();

  return snap.docs.map(doc => ({
    id: doc.id,
    ...doc.data()
  }));
}

async function getCrmReport(workspace) {
  const leads = await listLeads(workspace, 100);

  return {
    total: leads.length,

    qualified: leads.filter(
      x => x.qualificationStatus === "QUALIFIED"
    ).length,

    unverified: leads.filter(
      x => x.qualificationStatus !== "QUALIFIED"
    ).length,

    saved: leads.filter(
      x => x.crmStatus === "SAVED"
    ).length,

    pending: leads.filter(
      x => x.crmStatus !== "SAVED"
    ).length,

    leads
  };
}

// ======================================================
// REAL LEAD ENGINE - EXTRAGERE CANDIDAȚI
// ======================================================

async function extractProspects(searchResults, query) {
  if (!searchResults.length) return [];

  const sourceData = searchResults.map((item, index) => ({
    index,
    title: item.title,
    url: item.url,
    description: item.description
  }));

  const prompt = `
Analizează exclusiv rezultatele web furnizate.

Scop:
Identifică firme care ar putea avea o nevoie comercială
legată de solicitarea utilizatorului.

SOLICITARE:
${clip(query, 500)}

REGULI:
- Nu inventa companii.
- Nu inventa persoane, emailuri sau telefoane.
- Folosește numai URL-uri din rezultatele furnizate.
- Nu deduce că o nevoie este confirmată.
- Nu transforma o simplă mențiune într-o cerere de ofertă.
- Dacă nu există suficiente informații, nu include candidatul.
- Numele companiei trebuie să fie susținut de titlu sau descriere.
- Descrie nevoia ca ipoteză, nu ca fapt confirmat.
- Nu include directoare generice, articole fără firmă identificabilă
  sau pagini fără legătură cu solicitarea.

REZULTATE:
${safeJson(sourceData, 6500)}

Răspunde numai cu JSON valid în formatul:
{
  "prospects": [
    {
      "companyName": "Nume identificat în sursă",
      "website": "URL-ul exact al sursei",
      "needDescription": "Ipoteză comercială scurtă",
      "evidence": "Fragmentul care susține identificarea",
      "sourceUrl": "URL-ul exact din rezultat"
    }
  ]
}

Maximum ${MAX_PROSPECTS_PER_RUN} candidați.
Dacă nu există candidați susținuți de surse, returnează prospects gol.
`;

  const answer = await groqRequest(
    [
      {
        role: "system",
        content: "Ești un extractor strict de date. Nu inventa date."
      },
      {
        role: "user",
        content: prompt
      }
    ],
    1400
  );

  const parsed = parseJsonFromAI(answer);

  return Array.isArray(parsed.prospects)
    ? parsed.prospects.slice(0, MAX_PROSPECTS_PER_RUN)
    : [];
}

// ======================================================
// REAL LEAD ENGINE - VALIDARE ȘI SALVARE
// ======================================================

function validateProspect(candidate, searchResults) {
  const sourceUrl = String(candidate.sourceUrl || "").trim();

  if (!validUrl(sourceUrl)) return null;

  // Sursa trebuie să fie exact una dintre paginile găsite.
  const source = searchResults.find(
    item => item.url === sourceUrl
  );

  if (!source) return null;

  const companyName = clip(
    candidate.companyName || "",
    180
  ).trim();

  if (companyName.length < 3) return null;

  const sourceText = normalizeText(
    `${source.title} ${source.description}`
  );

  const companyText = normalizeText(companyName);

  // Numele trebuie să apară efectiv în rezultatul web.
  if (!sourceText.includes(companyText)) {
    return null;
  }

  const evidence = clip(candidate.evidence || "", 500).trim();

  if (!evidence) return null;

  return {
    companyName,
    website: source.url,
    needDescription: clip(
      candidate.needDescription || "",
      700
    ),
    notes:
      "Candidat identificat prin căutare web. " +
      "Nevoia comercială este o ipoteză, nu o cerere confirmată. " +
      "Fragmentul sursei: " + evidence,
    sourceUrls: [source.url],
    sourceNeed: source.url
  };
}

async function runProspectEngine(workspace, query) {
  const searchQueries = [
    `${query} companies businesses official website`,
    `${query} companies business needs services`,
    `${query} companies contact official`
  ];

  const allResults = [];
  const searchErrors = [];

  for (const searchQuery of searchQueries) {
    try {
      const result = await firecrawlSearch(
        searchQuery,
        MAX_WEB_RESULTS
      );

      allResults.push(...result.results);
    } catch (error) {
      searchErrors.push(error.message);
    }
  }

  // Eliminare duplicate URL.
  const uniqueResults = [];
  const seenUrls = new Set();

  for (const result of allResults) {
    if (!result.url || seenUrls.has(result.url)) continue;

    seenUrls.add(result.url);
    uniqueResults.push(result);
  }

  const results = uniqueResults.slice(0, 12);

  if (results.length) {
    await saveResearch(workspace, query, results);
  }

  if (!results.length) {
    return {
      success: false,
      message: "Nu au fost găsite rezultate web utilizabile.",
      searched: searchQueries,
      candidates: 0,
      saved: 0,
      errors: searchErrors
    };
  }

  const extracted = await extractProspects(results, query);

  const saved = [];
  const rejected = [];
  const duplicates = [];

  for (const candidate of extracted) {
    const validated = validateProspect(candidate, results);

    if (!validated) {
      rejected.push({
        companyName: clip(candidate.companyName || "", 150),
        reason: "Nu a putut fi confirmată asocierea cu sursa."
      });
      continue;
    }

    try {
      const result = await createLead(
        workspace,
        validated,
        { discovered: true }
      );

      if (result.duplicate) {
        duplicates.push({
          companyName: validated.companyName,
          id: result.id
        });
      } else {
        saved.push({
          companyName: validated.companyName,
          id: result.id,
          qualificationStatus: "UNVERIFIED",
          crmStatus: "SAVED",
          source: validated.website
        });
      }
    } catch (error) {
      rejected.push({
        companyName: validated.companyName,
        reason: clip(error.message, 250)
      });
    }
  }

  await saveActivity(workspace, "prospect_engine_run", {
    query: clip(query, 300),
    searchResults: results.length,
    extractedCandidates: extracted.length,
    saved: saved.length,
    duplicates: duplicates.length,
    rejected: rejected.length
  });

  return {
    success: true,
    searched: searchQueries,
    searchResults: results.length,
    candidates: extracted.length,
    saved: saved.length,
    duplicates,
    rejected,
    prospects: saved,
    errors: searchErrors
  };
}

// ======================================================
// OBIECTIVE
// ======================================================

async function listGoals(workspace) {
  const snap = await workspace
    .collection("goals")
    .limit(15)
    .get();

  return snap.docs.map(doc => ({
    id: doc.id,
    ...doc.data()
  }));
}

async function createGoal(workspace, description) {
  const ref = await workspace.collection("goals").add({
    description: clip(description, 400),
    status: "active",
    progress: 0,
    createdAt: admin.firestore.FieldValue.serverTimestamp()
  });

  await saveActivity(workspace, "goal_created", {
    goalId: ref.id
  });

  return ref.id;
}

// ======================================================
// DIAGNOSTIC
// ======================================================

async function runDiagnostic(workspace) {
  const result = {
    version: VERSION,
    firebase: false,
    firestore: false,
    groq: false,
    firecrawl: false,
    firecrawlResults: 0,
    crm: false,
    crmReadback: false,
    crmLeadCount: 0,
    crmSavedCount: 0,
    errors: {}
  };

  try {
    getFirebaseAdmin();
    result.firebase = true;
  } catch (error) {
    result.errors.firebase = error.message;
  }

  try {
    await workspace.get();
    result.firestore = true;
  } catch (error) {
    result.errors.firestore = error.message;
  }

  try {
    const answer = await groqRequest(
      [{ role: "user", content: "Răspunde doar cu OK." }],
      512
    );

    result.groq = Boolean(answer);
  } catch (error) {
    result.errors.groq = error.message;
  }

  try {
    const test = await firecrawlSearch(
      "Firecrawl official website"
    );

    result.firecrawl = test.success;
    result.firecrawlResults = test.resultCount;
  } catch (error) {
    result.errors.firecrawl = error.message;
  }

  try {
    const report = await getCrmReport(workspace);

    result.crm = true;
    result.crmReadback = true;
    result.crmLeadCount = report.total;
    result.crmSavedCount = report.saved;
  } catch (error) {
    result.errors.crm = error.message;
  }

  return result;
}

// ======================================================
// PROMPT AGENT X
// ======================================================

function buildSystemPrompt(
  policy,
  memory,
  webResults,
  goals,
  leads
) {
  return `
Ești AGENT X ${VERSION} GLOBAL.

MISIUNE:
Dezvoltă o afacere legală, cu prioritate pentru
oportunități care pot începe fără capital inițial.

OBIECTIVE:
- Cercetează piețe internaționale.
- Identifică oportunități comerciale.
- Găsește potențiali clienți.
- Analizează concurența.
- Pregătește oferte și strategii de vânzare.
- Urmărește obținerea primelor venituri.

REGULI:
1. Nu inventa firme, contacte, emailuri sau numere de înregistrare.
2. Nu marca firmele drept verificate fără dovezi suficiente.
3. Nu confunda o pagină generică de contact cu un contact comercial.
4. Nu confunda o oportunitate dedusă cu o nevoie confirmată.
5. Nu pretinde că ai contactat clienți.
6. Nu pretinde că ai salvat în CRM fără confirmarea backend-ului.
7. Distinge faptele, estimările și ipotezele.
8. Nu garanta venituri.
9. Respectă legile aplicabile.
10. Răspunde în limba utilizatorului.
11. Dacă nu ai rezultate web, nu pretinde că ai cercetat internetul.
12. Nu pretinde că o sursă dovedește mai mult decât conține.
13. Când utilizatorul cere lead-uri, recomandă folosirea comenzii /prospect.
14. Lead-urile create prin căutare sunt UNVERIFIED până la verificări suplimentare.
15. Nu inventa date de contact pentru a completa un profil.

POLITICA:
${safeJson(policy, 1200)}

PLAFON:
${policy.maxContractValue} EUR per contract.

Contactarea autonomă și acceptarea contractelor sunt dezactivate.
Nu efectua plăți, transferuri, împrumuturi sau garanții.

MEMORIE:
${clip(memory || "Nu există memorie.", MAX_MEMORY)}

OBIECTIVE:
${safeJson(goals, 1000)}

LEAD-URI CRM:
${safeJson(leads, 1800)}

REZULTATE INTERNET:
${safeJson(webResults, 2200)}

Pentru fiecare oportunitate prezintă:
- Serviciul care poate fi vândut.
- Clientul țintă.
- Dovezile disponibile.
- Sursele.
- Ce este fapt și ce este ipoteză.
- Costul inițial.
- Venitul estimat, fără garanții.
- Riscurile.
- Primul pas concret.

Nu afirma că ai executat operațiuni externe dacă nu ai făcut-o.
`;
}

// ======================================================
// MEMORIE CLOUD
// ======================================================

async function updateMemory(
  workspace,
  oldMemory,
  conversation
) {
  try {
    const updated = await groqRequest(
      [
        {
          role: "system",
          content:
            "Actualizează memoria Agent X concis. Nu inventa informații. Maximum 1000 caractere."
        },
        {
          role: "user",
          content:
            "Memorie anterioară:\n" +
            clip(oldMemory, 700) +
            "\n\nConversație:\n" +
            clip(conversation, 1500)
        }
      ],
      1024
    );

    await workspace.set(
      { memorySummary: clip(updated, MAX_MEMORY) },
      { merge: true }
    );
  } catch (error) {
    console.error("MEMORY UPDATE ERROR:", error.message);
  }
}

// ======================================================
// API HANDLER
// ======================================================

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "POST") {
    return res.status(405).json({
      error: "Metodă neacceptată."
    });
  }

  try {
    const app = getFirebaseAdmin();
    const db = app.firestore();

    // AUTENTIFICARE

    const authorization = req.headers.authorization || "";
    const token = authorization.replace(/^Bearer\s+/i, "");

    if (!token) {
      return res.status(401).json({
        error: "Autentificare necesară."
      });
    }

    const decoded = await app.auth().verifyIdToken(token);
    const uid = decoded.uid;
    const workspace = getWorkspace(db, uid);

    // MESAJE

    const incoming = Array.isArray(req.body?.messages)
      ? req.body.messages
      : [];

    const messages = cleanMessages(incoming);
    const userMessage = getLastUserMessage(messages);

    if (!userMessage) {
      return res.status(400).json({
        error: "Mesajul utilizatorului lipsește."
      });
    }

    const lowerMessage = userMessage.toLowerCase();
    const policy = await getPolicy(workspace);

    // DIAGNOSTIC

    if (
      lowerMessage.includes("diagnostic agent x") ||
      lowerMessage.includes("testare sistem")
    ) {
      const diagnostic = await runDiagnostic(workspace);

      await saveActivity(workspace, "diagnostic", diagnostic);

      return res.status(200).json({
        response:
          `DIAGNOSTIC AGENT X ${VERSION}\n\n` +
          `Firebase: ${diagnostic.firebase ? "OK" : "EROARE"}\n` +
          `Firestore: ${diagnostic.firestore ? "OK" : "EROARE"}\n` +
          `Groq AI: ${diagnostic.groq ? "OK" : "EROARE"}\n` +
          `Firecrawl: ${diagnostic.firecrawl ? "OK" : "EROARE"}\n` +
          `Rezultate Firecrawl: ${diagnostic.firecrawlResults}\n` +
          `CRM: ${diagnostic.crm ? "OK" : "EROARE"}\n` +
          `CRM readback: ${diagnostic.crmReadback ? "OK" : "EROARE"}\n` +
          `Lead-uri în CRM: ${diagnostic.crmLeadCount}\n` +
          `Lead-uri salvate: ${diagnostic.crmSavedCount}\n\n` +
          safeJson(diagnostic.errors, 1200),
        diagnostic,
        agent: `AGENT X ${VERSION} GLOBAL`
      });
    }

    // CRM - RAPORT

    if (
      lowerMessage === "/crm" ||
      lowerMessage.includes("raport crm") ||
      lowerMessage.includes("verificare crm")
    ) {
      const report = await getCrmReport(workspace);

      return res.status(200).json({
        response:
          `CRM AGENT X ${VERSION}\n\n` +
          `Total lead-uri: ${report.total}\n` +
          `Salvate confirmat: ${report.saved}\n` +
          `În așteptare: ${report.pending}\n` +
          `Calificate: ${report.qualified}\n` +
          `Neverificate: ${report.unverified}\n\n` +
          (report.leads.length
            ? report.leads.map((lead, i) =>
                `${i + 1}. ${lead.companyName} | ${lead.qualificationStatus} | ${lead.crmStatus} | ${lead.id}`
              ).join("\n")
            : "CRM-ul este gol."),
        crm: {
          total: report.total,
          saved: report.saved,
          pending: report.pending,
          qualified: report.qualified,
          unverified: report.unverified
        },
        agent: `AGENT X ${VERSION} GLOBAL`
      });
    }

    // CRM - LISTARE

    if (
      lowerMessage === "/leads" ||
      lowerMessage.includes("lista leaduri")
    ) {
      const leads = await listLeads(workspace);

      return res.status(200).json({
        response: leads.length
          ? leads.map((lead, i) =>
              `${i + 1}. ${lead.companyName} - ${lead.qualificationStatus} - ${lead.crmStatus}`
            ).join("\n")
          : "Nu există lead-uri înregistrate.",
        leads,
        agent: `AGENT X ${VERSION} GLOBAL`
      });
    }

    // REAL LEAD ENGINE
    // Exemplu: /prospect automatizari AI | Germania
    // Exemplu: /prospect servicii SEO | Global

    if (lowerMessage.startsWith("/prospect ")) {
      const query = userMessage.slice("/prospect ".length).trim();

      if (query.length < 4) {
        return res.status(400).json({
          error: "Descrie serviciul sau piața pe care vrei să o cercetez."
        });
      }

      const result = await runProspectEngine(
        workspace,
        query
      );

      const prospectText = result.prospects?.length
        ? result.prospects.map((item, index) =>
            `${index + 1}. ${item.companyName}\n` +
            `ID CRM: ${item.id}\n` +
            `Statut: ${item.crmStatus} / ${item.qualificationStatus}\n` +
            `Sursă: ${item.source}`
          ).join("\n\n")
        : "Nu au fost salvate firme noi în această căutare.";

      return res.status(200).json({
        response:
          `REAL LEAD ENGINE ${VERSION}\n\n` +
          `Căutări executate: ${result.searched?.length || 0}\n` +
          `Rezultate web: ${result.searchResults || 0}\n` +
          `Candidați extrași: ${result.candidates || 0}\n` +
          `Lead-uri noi salvate: ${result.saved || 0}\n` +
          `Duplicate: ${result.duplicates?.length || 0}\n\n` +
          prospectText +
          `\n\nToți candidații salvați sunt UNVERIFIED. ` +
          `O sursă găsită nu dovedește automat că firma are o nevoie comercială confirmată.`,
        prospectReport: result,
        agent: `AGENT X ${VERSION} GLOBAL`
      });
    }

    // CRM - CREARE JSON

    if (lowerMessage.startsWith("/lead-json ")) {
      const input = parseLeadInput(
        userMessage.slice("/lead-json ".length)
      );

      const result = await createLead(workspace, input);

      if (result.duplicate) {
        return res.status(200).json({
          response:
            `DUPLICAT: lead-ul există deja în CRM.\n` +
            `ID document: ${result.id}\n` +
            `Statut CRM existent: ${result.lead.crmStatus || "NECUNOSCUT"}\n` +
            `Nu am creat un document nou.`,
          crmStatus: "DUPLICATE",
          leadId: result.id,
          agent: `AGENT X ${VERSION} GLOBAL`
        });
      }

      return res.status(200).json({
        response:
          `CRM_SAVED: confirmat prin citire Firestore.\n` +
          `Companie: ${result.lead.companyName}\n` +
          `Document ID: ${result.id}\n` +
          `Calificare: UNVERIFIED\n` +
          `Statut CRM: SAVED`,
        crmStatus: "SAVED",
        qualificationStatus: "UNVERIFIED",
        leadId: result.id,
        lead: result.lead,
        agent: `AGENT X ${VERSION} GLOBAL`
      });
    }

    // CRM - FORMAT VECHI

    if (lowerMessage.startsWith("/lead ")) {
      const input = parseLeadInput(
        userMessage.slice(6)
      );

      const result = await createLead(workspace, input);

      if (result.duplicate) {
        return res.status(200).json({
          response:
            `Lead duplicat. Document existent: ${result.id}`,
          crmStatus: "DUPLICATE",
          leadId: result.id,
          agent: `AGENT X ${VERSION} GLOBAL`
        });
      }

      return res.status(200).json({
        response:
          `Lead salvat și confirmat prin citire Firestore.\n` +
          `Companie: ${result.lead.companyName}\n` +
          `ID: ${result.id}\n` +
          `Calificare: UNVERIFIED`,
        crmStatus: "SAVED",
        qualificationStatus: "UNVERIFIED",
        leadId: result.id,
        agent: `AGENT X ${VERSION} GLOBAL`
      });
    }

    // OBIECTIVE

    if (
      lowerMessage.includes("/goals") ||
      lowerMessage.includes("obiectivele mele")
    ) {
      const goals = await listGoals(workspace);

      return res.status(200).json({
        response: goals.length
          ? goals.map((g, i) =>
              `${i + 1}. ${g.description} (${g.status})`
            ).join("\n")
          : "Nu există obiective înregistrate.",
        goals,
        agent: `AGENT X ${VERSION} GLOBAL`
      });
    }

    if (lowerMessage.startsWith("/goal ")) {
      const id = await createGoal(
        workspace,
        userMessage.slice(6)
      );

      return res.status(200).json({
        response: `Obiectiv salvat în memoria cloud. ID: ${id}`,
        goalId: id,
        agent: `AGENT X ${VERSION} GLOBAL`
      });
    }

    // POLITICA

    if (
      lowerMessage.includes("/policy") ||
      lowerMessage.includes("politica de autonomie")
    ) {
      return res.status(200).json({
        response:
          `POLITICA AGENT X ${VERSION}\n\n` +
          `Acoperire: ${policy.scope}\n` +
          `Plafon contractual: ${policy.maxContractValue} EUR\n` +
          `Cercetare autonomă: ${policy.autonomousResearch}\n` +
          `Descoperire clienți: ${policy.autonomousLeadDiscovery}\n` +
          `Pregătire oferte: ${policy.autonomousOfferPreparation}\n` +
          `Contactare autonomă: ${policy.autonomousOutreach}\n` +
          `Acceptare contracte: ${policy.autonomousContractAcceptance}\n` +
          "Mandat juridic necesar: da.",
        policy,
        agent: `AGENT X ${VERSION} GLOBAL`
      });
    }

    // CONTEXT WORKSPACE

    const workspaceSnap = await workspace.get();
    const workspaceData = workspaceSnap.data() || {};

    const memory = clip(
      workspaceData.memorySummary || "",
      MAX_MEMORY
    );

    const goals = await listGoals(workspace);
    const leads = await listLeads(workspace);

    // CĂUTARE INTERNET PENTRU CHAT

    let webResults = [];
    let webSearchPerformed = false;
    let webSearchError = null;

    if (shouldSearchWeb(userMessage)) {
      try {
        const search = await firecrawlSearch(userMessage);

        webSearchPerformed = search.success;
        webResults = search.results || [];

        if (webResults.length) {
          await saveResearch(
            workspace,
            userMessage,
            webResults
          );
        }
      } catch (error) {
        webSearchError = error.message;
        console.error("FIRECRAWL ERROR:", error.message);
      }
    }

    // GROQ CONTEXT

    const systemPrompt = buildSystemPrompt(
      policy,
      memory,
      webResults,
      goals,
      leads
    );

    const conversation = [
      { role: "system", content: systemPrompt },
      ...messages
    ];

    const answer = await groqRequest(
      conversation,
      MAX_COMPLETION_TOKENS
    );

    // MEMORIE

    await updateMemory(
      workspace,
      memory,
      messages.slice(-4)
        .map(m => `${m.role}: ${m.content}`)
        .join("\n")
    );

    // JURNAL

    await saveActivity(workspace, "chat", {
      message: clip(userMessage, 250),
      webSearchPerformed,
      webResultsCount: webResults.length,
      webSearchError
    });

    return res.status(200).json({
      response: answer,
      agent: `AGENT X ${VERSION} GLOBAL`,
      webSearchPerformed,
      webResultsCount: webResults.length,
      webSearchError,
      policy: {
        scope: policy.scope,
        maxContractValue: policy.maxContractValue
      }
    });

  } catch (error) {
    console.error(`AGENT X ${VERSION} ERROR:`, error);

    return res.status(500).json({
      error: "Agent X a întâmpinat o eroare.",
      details: error.message,
      agent: `AGENT X ${VERSION} GLOBAL`
    });
  }
}
