
import admin from "firebase-admin";

// ======================================================
// AGENT X 0.9.4 GLOBAL
// Firebase + Groq + Firecrawl + Verified CRM + Cloud Memory
// ======================================================

const VERSION = "0.9.4";
const MODEL = "openai/gpt-oss-120b";

const MAX_USER_MESSAGE = 1400;
const MAX_MESSAGES = 8;
const MAX_WEB_RESULTS = 3;
const MAX_WEB_TEXT = 450;
const MAX_MEMORY = 1000;
const MAX_COMPLETION_TOKENS = 2048;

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
    return ["http:", "https:"].includes(url.protocol);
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
  const message = choice?.message || {};
  const answer = extractText(message.content);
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
// DETECTARE CĂUTARE INTERNET
// ======================================================

function shouldSearchWeb(message) {
  return /internet|cauta|caută|cerceteaza|cercetează|analizeaza piata|analizează piața|oportunitat|oportunităț|clienti|clienți|firme|concurent|competitor|preturi|prețuri|actual|ultimele|astazi|astăzi|global|piata|piața|lead|prospect|research|market|competitori|companii/i
    .test(message);
}

// ======================================================
// FIRECRAWL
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
        150
      ),
      url: clip(
        item.url ||
        item.link ||
        item.metadata?.sourceURL ||
        item.metadata?.url ||
        "",
        350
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
    .filter(item => item.url || item.description);
}

async function firecrawlSearch(query) {
  if (!process.env.FIRECRAWL_API_KEY) {
    return {
      success: false,
      results: [],
      error: "FIRECRAWL_API_KEY lipsește."
    };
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
        query: clip(query, 300),
        limit: MAX_WEB_RESULTS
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
    query: clip(query, 300),
    results,
    createdAt: admin.firestore.FieldValue.serverTimestamp()
  });
}

// ======================================================
// CRM 0.9.4
// Toate lead-urile rămân în workspace-ul utilizatorului.
// ======================================================

function getLeadCollection(workspace) {
  return workspace.collection("leads");
}

function parseLeadInput(input) {
  const raw = input.trim();

  // Format JSON:
  // /lead-json {"companyName":"Firma","website":"https://..."}
  if (raw.startsWith("{")) {
    try {
      return JSON.parse(raw);
    } catch {
      throw new Error("JSON-ul lead-ului nu este valid.");
    }
  }

  // Compatibilitate cu vechiul format:
  // /lead Nume | website | email | note
  const fields = raw.split("|").map(x => x.trim());

  return {
    companyName: fields[0],
    website: fields[1] || "",
    email: fields[2] || "",
    notes: fields.slice(3).join(" | "),
    identityVerified: false,
    contactVerified: false,
    needConfirmed: false,
    sourceUrls: []
  };
}

function prepareLead(input) {
  const companyName = clip(
    input.companyName || input.name || "",
    180
  ).trim();

  if (!companyName) {
    throw new Error("Numele companiei este obligatoriu.");
  }

  const website = clip(input.website || "", 350).trim();
  const email = clip(input.email || "", 180).trim();

  const sourceUrls = Array.isArray(input.sourceUrls)
    ? input.sourceUrls
        .filter(validUrl)
        .slice(0, 10)
        .map(url => clip(url, 500))
    : [];

  const identityVerified = input.identityVerified === true;
  const contactVerified = input.contactVerified === true;
  const needConfirmed = input.needConfirmed === true;

  const sourceIdentity = validUrl(input.sourceIdentity)
    ? clip(input.sourceIdentity, 500)
    : "";

  const sourceContact = validUrl(input.sourceContact)
    ? clip(input.sourceContact, 500)
    : "";

  const sourceNeed = validUrl(input.sourceNeed)
    ? clip(input.sourceNeed, 500)
    : "";

  // Calificarea nu este decisă de AI.
  // Toate cele trei verificări și sursele corespunzătoare
  // trebuie furnizate explicit.
  const qualified =
    identityVerified &&
    contactVerified &&
    needConfirmed &&
    Boolean(sourceIdentity) &&
    Boolean(sourceContact) &&
    Boolean(sourceNeed);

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
    email,
    phone: clip(input.phone || "", 60),
    contactPage: clip(input.contactPage || "", 500),

    needDescription: clip(
      input.needDescription || input.need || "",
      800
    ),

    serviceProposal: clip(
      input.serviceProposal || "",
      800
    ),

    estimatedContractValueEur:
      Number.isFinite(Number(input.estimatedContractValueEur))
        ? Math.max(0, Number(input.estimatedContractValueEur))
        : null,

    identityVerified,
    contactVerified,
    needConfirmed,

    verification: {
      identity: identityVerified,
      contact: contactVerified,
      need: needConfirmed
    },

    sourceIdentity,
    sourceContact,
    sourceNeed,
    sourceUrls,

    qualificationStatus: qualified
      ? "QUALIFIED"
      : "UNVERIFIED",

    crmStatus: "PENDING_WRITE",

    notes: clip(input.notes || "", 1200),

    source: "Agent X",
    schemaVersion: VERSION
  };
}

async function findDuplicateLead(collection, lead) {
  const websiteKey = normalizeWebsite(lead.website);

  if (websiteKey) {
    const byWebsite = await collection
      .where("websiteKey", "==", websiteKey)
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

async function createLead(workspace, input) {
  const collection = getLeadCollection(workspace);
  const lead = prepareLead(input);

  lead.websiteKey = normalizeWebsite(lead.website);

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

  // CITIRE ÎNAPOI: confirmăm documentul real.
  const savedSnapshot = await ref.get();

  if (!savedSnapshot.exists) {
    throw new Error(
      "Scrierea CRM nu a putut fi confirmată prin citire."
    );
  }

  const savedData = savedSnapshot.data();

  await saveActivity(workspace, "lead_created", {
    leadId: ref.id,
    companyName: lead.companyName,
    qualificationStatus: lead.qualificationStatus,
    crmStatus: "SAVED"
  });

  return {
    saved: true,
    duplicate: false,
    id: ref.id,
    crmStatus: "SAVED",
    qualificationStatus: lead.qualificationStatus,
    lead: savedData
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
      x => x.qualificationStatus === "UNVERIFIED"
    ).length,
    leads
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

REGULI OBLIGATORII:
1. Nu inventa firme, contacte, emailuri sau numere de înregistrare.
2. Nu marca o companie verificată fără dovezi.
3. Nu confunda o pagină generică de contact cu un contact comercial.
4. Nu confunda o oportunitate dedusă cu o nevoie confirmată.
5. Nu pretinde că ai contactat clienți.
6. Nu pretinde că ai salvat în CRM fără confirmare de la backend.
7. Distinge faptele, estimările și ipotezele.
8. Nu garanta venituri.
9. Respectă legile aplicabile.
10. Răspunde în limba utilizatorului.
11. Dacă nu ai rezultate web, nu pretinde că ai cercetat internetul.
12. Nu pretinde că o sursă dovedește mai mult decât conține.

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
${safeJson(webResults, 1800)}

Pentru fiecare oportunitate, prezintă:
- Serviciul care poate fi vândut.
- Clientul țintă.
- Dovezile disponibile.
- Sursele.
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

    // AUTENTIFICARE FIREBASE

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
          `Lead-uri în CRM: ${diagnostic.crmLeadCount}\n\n` +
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
          `Calificate: ${report.qualified}\n` +
          `Neverificate: ${report.unverified}\n\n` +
          (report.leads.length
            ? report.leads.map((lead, i) =>
                `${i + 1}. ${lead.companyName} | ${lead.qualificationStatus} | ${lead.id}`
              ).join("\n")
            : "CRM-ul este gol."),
        crm: {
          total: report.total,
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

    // CRM - CREARE JSON
    // /lead-json {"companyName":"Firma","website":"https://firma.ro"}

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
          `Calificare: ${result.qualificationStatus}\n` +
          `Statut CRM: ${result.crmStatus}`,
        crmStatus: "SAVED",
        qualificationStatus: result.qualificationStatus,
        leadId: result.id,
        lead: result.lead,
        agent: `AGENT X ${VERSION} GLOBAL`
      });
    }

    // CRM - CREARE FORMAT VECHI
    // /lead Nume | website | email | note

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
          `Lead salvat și verificat prin citire Firestore.\n` +
          `Companie: ${result.lead.companyName}\n` +
          `ID: ${result.id}\n` +
          `Calificare: ${result.qualificationStatus}`,
        crmStatus: "SAVED",
        qualificationStatus: result.qualificationStatus,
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

    // CĂUTARE INTERNET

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

        console.log(
          "AGENT X WEB:",
          safeJson({
            success: search.success,
            results: webResults.length
          }, 500)
        );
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
