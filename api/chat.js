
import admin from "firebase-admin";

// ======================================================
// AGENT X 0.9 GLOBAL
// Firebase + Groq + Firecrawl + Cloud Memory
// Business Intelligence + Leads + Autonomy Policy
// ======================================================

const MODEL = "openai/gpt-oss-120b";

const MAX_USER_MESSAGE = 2500;
const MAX_MESSAGES = 12;
const MAX_WEB_RESULTS = 3;
const MAX_WEB_TEXT = 700;
const MAX_MEMORY = 1200;
const MAX_COMPLETION_TOKENS = 1400;

const DEFAULT_POLICY = {
  version: "0.9",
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

function getLastUserMessage(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      return clip(messages[i].content, MAX_USER_MESSAGE);
    }
  }

  return "";
}

function cleanMessages(messages) {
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

function safeJson(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return "{}";
  }
}

// ======================================================
// GROQ AI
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
        max_completion_tokens: maxTokens,
        reasoning_effort: "low",
        temperature: 0.3
      })
    }
  );

  const raw = await response.text();

  let data;

  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error("Groq a returnat un răspuns JSON invalid.");
  }

  if (!response.ok) {
    throw new Error(
      data.error?.message || `Groq HTTP ${response.status}`
    );
  }

  const answer = data.choices?.[0]?.message?.content;

  if (!answer || !String(answer).trim()) {
    throw new Error(
      "Groq nu a returnat text. Încearcă o întrebare mai scurtă."
    );
  }

  return String(answer).trim();
}

// ======================================================
// FIRECRAWL – CĂUTARE INTERNET
// ======================================================

function shouldSearchWeb(message) {
  return /internet|cauta|caută|cerceteaza|cercetează|analizeaza piata|analizează piața|oportunitat|oportunităț|clienti|clienți|firme|concurent|competitor|preturi|prețuri|actual|ultimele|astazi|astăzi|global|piata|piața|lead|prospect/i
    .test(message);
}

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
        query: clip(query, 400),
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

  if (!response.ok) {
    throw new Error(
      data.error || `Firecrawl HTTP ${response.status}`
    );
  }

  const results = (data.data || [])
    .slice(0, MAX_WEB_RESULTS)
    .map(item => ({
      title: clip(item.title, 180),
      url: clip(item.url, 500),
      description: clip(
        item.description || item.markdown || "",
        MAX_WEB_TEXT
      )
    }));

  return {
    success: true,
    results
  };
}

// ======================================================
// FIRESTORE STRUCTURE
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
    query,
    results,
    createdAt: admin.firestore.FieldValue.serverTimestamp()
  });
}

// ======================================================
// CRM – LEAD MANAGEMENT
// ======================================================

async function createLead(workspace, input) {
  const fields = input.split("|").map(x => x.trim());

  const lead = {
    name: clip(fields[0], 150),
    website: clip(fields[1], 500),
    email: clip(fields[2], 200),
    notes: clip(fields.slice(3).join(" | "), 1000),
    status: "new",
    source: "Agent X",
    createdAt: admin.firestore.FieldValue.serverTimestamp()
  };

  if (!lead.name) {
    throw new Error("Numele potențialului client este obligatoriu.");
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
    .orderBy("createdAt", "desc")
    .limit(30)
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
  const snap = await workspace.collection("goals").limit(30).get();

  return snap.docs.map(doc => ({
    id: doc.id,
    ...doc.data()
  }));
}

async function createGoal(workspace, description) {
  const ref = await workspace.collection("goals").add({
    description: clip(description, 500),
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

async function runDiagnostic(db, workspace) {
  const result = {
    firebase: false,
    firestore: false,
    groq: false,
    firecrawl: false
  };

  try {
    getFirebaseAdmin();
    result.firebase = true;
  } catch {}

  try {
    await workspace.get();
    result.firestore = true;
  } catch {}

  try {
    await groqRequest(
      [{ role: "user", content: "Răspunde doar cu OK." }],
      100
    );
    result.groq = true;
  } catch {}

  try {
    if (process.env.FIRECRAWL_API_KEY) {
      const test = await firecrawlSearch("Firecrawl official website");
      result.firecrawl = test.success;
    }
  } catch {}

  return result;
}

// ======================================================
// INSTRUCȚIUNI AGENT X 0.9
// ======================================================

function buildSystemPrompt(policy, memory, webResults, goals, leads) {
  return `
Ești AGENT X 0.9 GLOBAL, un agent AI pentru dezvoltarea
unei afaceri legale și profitabile la nivel internațional.

OBIECTIV:
Identifică oportunități comerciale care pot începe fără
capital inițial și construiește strategii pentru obținerea
primilor clienți și venituri.

REGULI:
1. Nu inventa clienți, firme, adrese, telefoane sau emailuri.
2. Separă informațiile verificate de ipoteze.
3. Nu pretinde că ai contactat pe cineva dacă nu ai făcut-o.
4. Nu pretinde că ai semnat sau acceptat contracte.
5. Nu promite rezultate financiare garantate.
6. Caută soluții legale și respectă regulile aplicabile
   în țara clientului.
7. Prioritizează oportunitățile cu cost inițial zero.
8. Explică riscurile și costurile ascunse.
9. Răspunde în limba utilizatorului.
10. Folosește sursele web furnizate când sunt disponibile.

POLITICA DE AUTONOMIE:
${safeJson(policy)}

LIMITĂ CONTRACTUALĂ CONFIGURATĂ:
${policy.maxContractValue} EUR per contract.

IMPORTANT:
Plafonul financiar nu reprezintă, de unul singur,
un mandat juridic de reprezentare sau semnare.

Până la conectarea serviciilor de email și semnătură
electronică, poți cerceta, analiza, pregăti oferte și
înregistra clienți potențiali, dar nu poți trimite emailuri
și nu poți semna contracte.

Nu efectua plăți, transferuri, împrumuturi, garanții
sau asumări de datorii.

MEMORIE:
${memory || "Nu există încă memorie salvată."}

OBIECTIVE ACTIVE:
${safeJson(goals)}

CLIENȚI POTENȚIALI ÎNREGISTRAȚI:
${safeJson(leads)}

REZULTATE INTERNET:
${safeJson(webResults)}

Când propui o oportunitate comercială, prezintă:
- Ce se vinde.
- Cui se vinde.
- De unde pot fi găsiți clienții.
- Cum se obține primul contract.
- Costul inițial estimat.
- Venitul posibil, fără garanții.
- Riscurile și pașii următori.

Fii practic, concis și orientat spre execuție.
`;
}

// ======================================================
// MEMORIE CLOUD
// ======================================================

async function updateMemory(workspace, oldMemory, conversation) {
  try {
    const prompt = `
Actualizează rezumatul memoriei Agent X.
Păstrează obiectivele, deciziile și informațiile utile.
Nu inventa informații.
Maximum ${MAX_MEMORY} caractere.

Memorie anterioară:
${oldMemory}

Conversație:
${conversation}
`;

    const updated = await groqRequest(
      [
        {
          role: "system",
          content: "Ești un sistem de organizare a memoriei."
        },
        {
          role: "user",
          content: prompt
        }
      ],
      350
    );

    await workspace.set(
      { memorySummary: clip(updated, MAX_MEMORY) },
      { merge: true }
    );
  } catch (error) {
    console.error("Memory update:", error.message);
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

    // VALIDARE MESAJ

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

    // CONFIGURARE

    const policy = await getPolicy(workspace);

    // DIAGNOSTIC

    if (
      lowerMessage.includes("diagnostic agent x") ||
      lowerMessage.includes("testare sistem")
    ) {
      const diagnostic = await runDiagnostic(db, workspace);

      await saveActivity(workspace, "diagnostic", diagnostic);

      return res.status(200).json({
        response:
          "DIAGNOSTIC AGENT X 0.9\n\n" +
          `Firebase: ${diagnostic.firebase ? "OK" : "EROARE"}\n` +
          `Firestore: ${diagnostic.firestore ? "OK" : "EROARE"}\n` +
          `Groq AI: ${diagnostic.groq ? "OK" : "EROARE"}\n` +
          `Firecrawl: ${diagnostic.firecrawl ? "OK" : "NECONFIRMAT"}`,
        diagnostic
      });
    }

    // LISTARE CLIENȚI POTENȚIALI

    if (
      lowerMessage.includes("/leads") ||
      lowerMessage.includes("lista leaduri")
    ) {
      const leads = await listLeads(workspace);

      return res.status(200).json({
        response: leads.length
          ? "Clienți potențiali înregistrați:\n" +
            leads.map((lead, i) =>
              `${i + 1}. ${lead.name} – ${lead.status}`
            ).join("\n")
          : "Nu există încă clienți potențiali înregistrați.",
        leads
      });
    }

    // CREARE CLIENT POTENȚIAL
    // Format: /lead Nume | website | email | note

    if (lowerMessage.startsWith("/lead ")) {
      const lead = await createLead(
        workspace,
        userMessage.slice(6)
      );

      return res.status(200).json({
        response: `Client potențial înregistrat: ${lead.name}.`,
        lead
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
        goals
      });
    }

    // CREARE OBIECTIV

    if (lowerMessage.startsWith("/goal ")) {
      const id = await createGoal(
        workspace,
        userMessage.slice(6)
      );

      return res.status(200).json({
        response: "Obiectivul a fost salvat în memoria cloud.",
        goalId: id
      });
    }

    // POLITICA DE AUTONOMIE

    if (
      lowerMessage.includes("/policy") ||
      lowerMessage.includes("politica de autonomie")
    ) {
      return res.status(200).json({
        response:
          "POLITICA AGENT X 0.9 GLOBAL\n\n" +
          `Acoperire: ${policy.scope}\n` +
          `Plafon contractual configurat: ${policy.maxContractValue} EUR\n` +
          `Cercetare autonomă: ${policy.autonomousResearch}\n` +
          `Descoperire clienți: ${policy.autonomousLeadDiscovery}\n` +
          `Pregătire oferte: ${policy.autonomousOfferPreparation}\n` +
          `Contactare autonomă: ${policy.autonomousOutreach}\n` +
          `Acceptare contracte: ${policy.autonomousContractAcceptance}\n` +
          "Mandat juridic necesar: da.",
        policy
      });
    }

    // MEMORIE ȘI CONTEXT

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

    if (shouldSearchWeb(userMessage)) {
      try {
        const search = await firecrawlSearch(userMessage);

        if (search.success) {
          webResults = search.results;
          webSearchPerformed = true;

          await saveResearch(
            workspace,
            userMessage,
            webResults
          );
        }
      } catch (error) {
        console.error("Firecrawl:", error.message);
      }
    }

    // PROMPT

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

    // RĂSPUNS AI

    const answer = await groqRequest(
      conversation,
      MAX_COMPLETION_TOKENS
    );

    // SALVARE MEMORIE

    await updateMemory(
      workspace,
      memory,
      messages.slice(-4)
        .map(m => `${m.role}: ${m.content}`)
        .join("\n")
    );

    // JURNAL ACTIVITATE

    await saveActivity(workspace, "chat", {
      message: clip(userMessage, 300),
      webSearchPerformed,
      webResultsCount: webResults.length
    });

    return res.status(200).json({
      response: answer,
      agent: "AGENT X 0.9 GLOBAL",
      webSearchPerformed,
      webResultsCount: webResults.length,
      policy: {
        scope: policy.scope,
        maxContractValue: policy.maxContractValue
      }
    });

  } catch (error) {
    console.error("AGENT X 0.9 ERROR:", error);

    return res.status(500).json({
      error: "Agent X a întâmpinat o eroare.",
      details: process.env.NODE_ENV === "development"
        ? error.message
        : undefined
    });
  }
}
