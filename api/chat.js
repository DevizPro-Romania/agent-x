
import admin from "firebase-admin";

// ======================================================
// AGENT X 0.9.2 GLOBAL
// Firebase + Groq + Firecrawl + CRM + Cloud Memory
// ======================================================

const MODEL = "openai/gpt-oss-120b";

const MAX_USER_MESSAGE = 1400;
const MAX_MESSAGES = 8;
const MAX_WEB_RESULTS = 3;
const MAX_WEB_TEXT = 450;
const MAX_MEMORY = 1000;
const MAX_COMPLETION_TOKENS = 2048;

const DEFAULT_POLICY = {
  version: "0.9.2",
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
  return String(value || "").slice(0, max);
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
      .map(item => {
        if (typeof item === "string") return item;
        return item?.text || "";
      })
      .join("\n")
      .trim();
  }

  return "";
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
        "Authorization": `Bearer ${process.env.GROQ_API_KEY}`,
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
    throw new Error("Groq a returnat un răspuns JSON invalid.");
  }

  console.log("GROQ STATUS:", response.status);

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

  console.log("GROQ FINISH REASON:", finishReason);
  console.log(
    "GROQ COMPLETION TOKENS:",
    data.usage?.completion_tokens ?? "unknown"
  );
  console.log(
    "GROQ PROMPT TOKENS:",
    data.usage?.prompt_tokens ?? "unknown"
  );
  console.log("GROQ CONTENT LENGTH:", answer.length);
  console.log(
    "GROQ REASONING PRESENT:",
    Boolean(message.reasoning)
  );

  if (answer) {
    return answer;
  }

  console.error(
    "GROQ EMPTY CONTENT:",
    safeJson({
      finishReason,
      usage: data.usage,
      reasoningPresent: Boolean(message.reasoning),
      messageKeys: Object.keys(message)
    }, 1000)
  );

  if (finishReason === "length") {
    throw new Error(
      "Groq a epuizat limita de tokenuri înainte să termine răspunsul."
    );
  }

  throw new Error(
    `Groq a răspuns HTTP 200, dar fără text final. finish_reason=${finishReason}.`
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
// FIRECRAWL - NORMALIZARE REZULTATE
// ======================================================

function normalizeFirecrawlResults(data) {
  if (!data || typeof data !== "object") {
    return [];
  }

  // Firecrawl poate returna rezultatele în mai multe structuri.
  const possibleArrays = [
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

  let items = null;

  for (const candidate of possibleArrays) {
    if (Array.isArray(candidate)) {
      items = candidate;
      break;
    }
  }

  // Unele răspunsuri pot conține un singur rezultat.
  if (
    !items &&
    data.data &&
    typeof data.data === "object" &&
    !Array.isArray(data.data) &&
    (data.data.url || data.data.title)
  ) {
    items = [data.data];
  }

  if (
    !items &&
    (data.url || data.title)
  ) {
    items = [data];
  }

  if (!items) {
    console.error(
      "FIRECRAWL UNKNOWN RESPONSE STRUCTURE:",
      safeJson({
        topLevelKeys: Object.keys(data),
        dataType: typeof data.data,
        dataKeys:
          data.data && typeof data.data === "object"
            ? Object.keys(data.data)
            : []
      }, 1200)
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

// ======================================================
// FIRECRAWL - CĂUTARE INTERNET
// ======================================================

async function firecrawlSearch(query) {
  if (!process.env.FIRECRAWL_API_KEY) {
    return {
      success: false,
      results: [],
      error: "FIRECRAWL_API_KEY nu este configurată."
    };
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
    console.error(
      "FIRECRAWL INVALID JSON:",
      raw.slice(0, 700)
    );

    throw new Error("Răspuns Firecrawl invalid.");
  }

  console.log("FIRECRAWL HTTP STATUS:", response.status);
  console.log(
    "FIRECRAWL RESPONSE KEYS:",
    safeJson(Object.keys(data || {}), 500)
  );

  if (!response.ok) {
    console.error(
      "FIRECRAWL API ERROR:",
      safeJson(data, 1000)
    );

    throw new Error(
      data.error?.message ||
      data.error ||
      `Firecrawl HTTP ${response.status}`
    );
  }

  if (data.success === false) {
    throw new Error(
      data.error || "Firecrawl a raportat o căutare nereușită."
    );
  }

  const results = normalizeFirecrawlResults(data);

  console.log(
    "FIRECRAWL RESULTS COUNT:",
    results.length
  );

  return {
    success: true,
    results,
    resultCount: results.length,
    responseKeys: Object.keys(data || {})
  };
}

// ======================================================
// FIRESTORE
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
// CRM - LEADS
// ======================================================

async function createLead(workspace, input) {
  const fields = input.split("|").map(x => x.trim());

  const lead = {
    name: clip(fields[0], 150),
    website: clip(fields[1], 350),
    email: clip(fields[2], 180),
    notes: clip(fields.slice(3).join(" | "), 700),
    status: "new",
    source: "Agent X",
    createdAt: admin.firestore.FieldValue.serverTimestamp()
  };

  if (!lead.name) {
    throw new Error("Numele clientului este obligatoriu.");
  }

  const ref = await workspace.collection("leads").add(lead);

  await saveActivity(workspace, "lead_created", {
    leadId: ref.id,
    name: lead.name
  });

  return {
    id: ref.id,
    ...lead
  };
}

async function listLeads(workspace) {
  const snap = await workspace
    .collection("leads")
    .limit(15)
    .get();

  return snap.docs.map(doc => ({
    id: doc.id,
    ...doc.data()
  }));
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
// DIAGNOSTIC COMPLET
// ======================================================

async function runDiagnostic(workspace) {
  const result = {
    version: "0.9.2",
    firebase: false,
    firestore: false,
    groq: false,
    firecrawl: false,
    firecrawlResults: 0,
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
      [{
        role: "user",
        content: "Răspunde doar cu OK."
      }],
      512
    );

    result.groq = Boolean(answer);
  } catch (error) {
    result.errors.groq = error.message;
  }

  try {
    if (process.env.FIRECRAWL_API_KEY) {
      const test = await firecrawlSearch(
        "Firecrawl official website"
      );

      result.firecrawl = test.success;
      result.firecrawlResults = test.resultCount || 0;

      if (!test.results.length) {
        result.errors.firecrawl =
          "Conexiune HTTP reușită, dar nu au fost extrase rezultate.";
      }
    } else {
      result.errors.firecrawl =
        "Cheia FIRECRAWL_API_KEY lipsește.";
    }
  } catch (error) {
    result.errors.firecrawl = error.message;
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
Ești AGENT X 0.9.2 GLOBAL.

MISIUNE:
Dezvoltă o afacere legală, cu prioritate pentru oportunități
care pot începe fără investiție inițială.

OBIECTIVE:
- Cercetează piețe internaționale.
- Identifică oportunități comerciale.
- Găsește potențiali clienți.
- Analizează concurența.
- Pregătește oferte și strategii de vânzare.
- Urmărește obținerea primelor venituri.

REGULI:
1. Nu inventa firme, contacte, emailuri sau rezultate.
2. Nu pretinde că ai contactat clienți dacă nu ai făcut-o.
3. Nu pretinde că ai semnat contracte.
4. Distinge faptele verificate de estimări.
5. Nu garanta venituri.
6. Respectă legile țării în care se desfășoară activitatea.
7. Răspunde în limba utilizatorului.
8. Fii practic și orientat spre rezultate.
9. Când există rezultate de internet, folosește-le și indică sursele.
10. Dacă nu există rezultate de internet, nu pretinde că ai făcut cercetare.

POLITICA:
${safeJson(policy, 1200)}

PLAFON CONFIGURAT:
${policy.maxContractValue} EUR per contract.

Acest plafon nu reprezintă automat mandat juridic
de reprezentare sau semnare.

Contactarea autonomă și acceptarea contractelor sunt
dezactivate până la configurarea integrărilor și
a mandatului legal necesar.

Nu efectua plăți, transferuri, împrumuturi sau garanții.

MEMORIE:
${clip(memory || "Nu există memorie.", MAX_MEMORY)}

OBIECTIVE:
${safeJson(goals, 1000)}

CLIENȚI POTENȚIALI:
${safeJson(leads, 1200)}

REZULTATE INTERNET:
${safeJson(webResults, 1800)}

Pentru fiecare oportunitate, explică:
- Ce se vinde.
- Cui se vinde.
- Cum găsim clienții.
- Cum obținem primul contract.
- Costul inițial estimat.
- Venitul posibil, fără garanții.
- Riscurile și următorii pași.

Nu pretinde că ai executat acțiuni externe.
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
          "DIAGNOSTIC AGENT X 0.9.2\n\n" +
          `Firebase: ${diagnostic.firebase ? "OK" : "EROARE"}\n` +
          `Firestore: ${diagnostic.firestore ? "OK" : "EROARE"}\n` +
          `Groq AI: ${diagnostic.groq ? "OK" : "EROARE"}\n` +
          `Firecrawl: ${diagnostic.firecrawl ? "OK" : "NECONFIRMAT"}\n` +
          `Rezultate Firecrawl: ${diagnostic.firecrawlResults}\n\n` +
          safeJson(diagnostic.errors, 1200),
        diagnostic,
        agent: "AGENT X 0.9.2 GLOBAL"
      });
    }

    // LISTARE LEADS

    if (
      lowerMessage.includes("/leads") ||
      lowerMessage.includes("lista leaduri")
    ) {
      const leads = await listLeads(workspace);

      return res.status(200).json({
        response: leads.length
          ? leads.map((lead, i) =>
              `${i + 1}. ${lead.name} - ${lead.status}`
            ).join("\n")
          : "Nu există clienți potențiali înregistrați.",
        leads,
        agent: "AGENT X 0.9.2 GLOBAL"
      });
    }

    // CREARE LEAD
    // /lead Nume | website | email | note

    if (lowerMessage.startsWith("/lead ")) {
      const lead = await createLead(
        workspace,
        userMessage.slice(6)
      );

      return res.status(200).json({
        response: `Client potențial înregistrat: ${lead.name}.`,
        lead,
        agent: "AGENT X 0.9.2 GLOBAL"
      });
    }

    // LISTARE OBIECTIVE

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
        agent: "AGENT X 0.9.2 GLOBAL"
      });
    }

    // CREARE OBIECTIV

    if (lowerMessage.startsWith("/goal ")) {
      const id = await createGoal(
        workspace,
        userMessage.slice(6)
      );

      return res.status(200).json({
        response: "Obiectiv salvat în memoria cloud.",
        goalId: id,
        agent: "AGENT X 0.9.2 GLOBAL"
      });
    }

    // POLITICA

    if (
      lowerMessage.includes("/policy") ||
      lowerMessage.includes("politica de autonomie")
    ) {
      return res.status(200).json({
        response:
          "POLITICA AGENT X 0.9.2 GLOBAL\n\n" +
          `Acoperire: ${policy.scope}\n` +
          `Plafon contractual: ${policy.maxContractValue} EUR\n` +
          `Cercetare autonomă: ${policy.autonomousResearch}\n` +
          `Descoperire clienți: ${policy.autonomousLeadDiscovery}\n` +
          `Pregătire oferte: ${policy.autonomousOfferPreparation}\n` +
          `Contactare autonomă: ${policy.autonomousOutreach}\n` +
          `Acceptare contracte: ${policy.autonomousContractAcceptance}\n` +
          "Mandat juridic necesar: da.",
        policy,
        agent: "AGENT X 0.9.2 GLOBAL"
      });
    }

    // DATE WORKSPACE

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

        if (webResults.length > 0) {
          await saveResearch(
            workspace,
            userMessage,
            webResults
          );
        }

        console.log(
          "AGENT X WEB SEARCH:",
          safeJson({
            success: search.success,
            results: webResults.length
          }, 500)
        );

      } catch (error) {
        webSearchError = error.message;

        console.error(
          "FIRECRAWL ERROR:",
          error.message
        );
      }
    }

    // CONTEXT AI

    const systemPrompt = buildSystemPrompt(
      policy,
      memory,
      webResults,
      goals,
      leads
    );

    const conversation = [
      {
        role: "system",
        content: systemPrompt
      },
      ...messages
    ];

    // RĂSPUNS PRINCIPAL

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

    // RĂSPUNS API

    return res.status(200).json({
      response: answer,
      agent: "AGENT X 0.9.2 GLOBAL",
      webSearchPerformed,
      webResultsCount: webResults.length,
      webSearchError,
      policy: {
        scope: policy.scope,
        maxContractValue: policy.maxContractValue
      }
    });

  } catch (error) {
    console.error("AGENT X 0.9.2 ERROR:", error);

    return res.status(500).json({
      error: "Agent X a întâmpinat o eroare.",
      details: error.message,
      agent: "AGENT X 0.9.2 GLOBAL"
    });
  }
}
