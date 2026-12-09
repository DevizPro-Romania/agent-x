
import admin from "firebase-admin";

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
    throw new Error(
      "FIREBASE_SERVICE_ACCOUNT nu conține JSON valid. Verifică formatul și caracterele \\n din private_key."
    );
  }

  if (
    !serviceAccount.project_id ||
    !serviceAccount.client_email ||
    !serviceAccount.private_key
  ) {
    throw new Error("Datele Firebase Service Account sunt incomplete.");
  }

  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
  });

  return admin.app();
}

async function groqRequest(apiKey, messages, maxTokens = 800) {
  const response = await fetch(
    "https://api.groq.com/openai/v1/chat/completions",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model: "openai/gpt-oss-120b",
        messages,
        max_completion_tokens: maxTokens,
        temperature: 0.4
      })
    }
  );

  const data = await response.json();

  if (!response.ok) {
    const error = new Error(
      data.error?.message || "Eroare Groq API."
    );
    error.status = response.status;
    throw error;
  }

  return data.choices?.[0]?.message?.content?.trim() || "";
}

function isDiagnosticRequest(message) {
  return /verific[aă].*(firebase|conexiunea|sistemul|starea sistemului)|diagnostic.*(sistem|firebase)|status.*(sistem|firebase)|starea sistemului/i.test(message);
}

async function runDiagnostics(app, uid, apiKey) {
  const checks = {};

  checks.firebaseAdmin = {
    ok: Boolean(app),
    message: "Firebase Admin inițializat."
  };

  checks.authentication = {
    ok: Boolean(uid),
    message: "Token Firebase verificat."
  };

  try {
    const snapshot = await app.firestore()
      .collection("agent_x_users")
      .doc(uid)
      .collection("private")
      .doc("workspace")
      .get();

    checks.firestore = {
      ok: true,
      message: "Firestore accesibil. Workspace " +
        (snapshot.exists ? "existent." : "încă nu există.")
    };
  } catch (error) {
    checks.firestore = {
      ok: false,
      message: "Eroare la citirea Firestore: " + error.message
    };
  }

  try {
    const result = await groqRequest(
      apiKey,
      [
        {
          role: "user",
          content: "Răspunde exact cu: GROQ_OK"
        }
      ],
      30
    );

    checks.groq = {
      ok: Boolean(result),
      message: result
        ? "Groq API a răspuns corect."
        : "Groq API nu a returnat un răspuns."
    };
  } catch (error) {
    checks.groq = {
      ok: false,
      message: "Groq indisponibil: " + error.message
    };
  }

  const allOk = Object.values(checks).every(
    check => check.ok
  );

  return {
    status: allOk ? "operational" : "degraded",
    checkedAt: new Date().toISOString(),
    checks
  };
}

function diagnosticReply(report) {
  const names = {
    firebaseAdmin: "Firebase Admin",
    authentication: "Autentificare",
    firestore: "Firestore",
    groq: "Groq AI"
  };

  const lines = Object.entries(report.checks).map(
    ([key, check]) =>
      `${check.ok ? "✅" : "❌"} ${names[key]}: ${check.message}`
  );

  return [
    "DIAGNOSTIC AGENT X",
    "",
    ...lines,
    "",
    report.status === "operational"
      ? "Toate verificările au trecut. Sistemul este operațional."
      : "Există componente care necesită verificare.",
    "",
    "Verificare: " + report.checkedAt
  ].join("\n");
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({
      error: "Metodă neacceptată."
    });
  }

  const apiKey = process.env.GROQ_API_KEY;

  if (!apiKey) {
    return res.status(500).json({
      error: "Cheia GROQ_API_KEY nu este configurată."
    });
  }

  try {
    const authorization = req.headers.authorization || "";
    const token = authorization.startsWith("Bearer ")
      ? authorization.slice(7)
      : "";

    if (!token) {
      return res.status(401).json({
        error: "Trebuie să fii conectat la contul Agent X."
      });
    }

    const app = getFirebaseAdmin();
    const decodedToken = await app.auth().verifyIdToken(token);
    const uid = decodedToken.uid;

    const workspaceRef = app.firestore()
      .collection("agent_x_users")
      .doc(uid)
      .collection("private")
      .doc("workspace");

    const { messages } = req.body || {};

    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({
        error: "Nu există mesaje."
      });
    }

    const validMessages = messages.filter(m =>
      m &&
      ["user", "assistant"].includes(m.role) &&
      typeof m.content === "string"
    );

    if (
      !validMessages.length ||
      validMessages[validMessages.length - 1].role !== "user"
    ) {
      return res.status(400).json({
        error: "Mesaj invalid."
      });
    }

    const lastMessage =
      validMessages[validMessages.length - 1].content.trim();

    // Diagnostic real, fără răspuns inventat de model.
    if (isDiagnosticRequest(lastMessage)) {
      const report = await runDiagnostics(app, uid, apiKey);

      return res.status(200).json({
        reply: diagnosticReply(report),
        agent: "AGENT X",
        diagnostic: report
      });
    }

    // Citim memoria persistentă.
    const workspaceSnapshot = await workspaceRef.get();

    const workspace = workspaceSnapshot.exists
      ? workspaceSnapshot.data()
      : {};

    const oldMemory =
      typeof workspace.memorySummary === "string"
        ? workspace.memorySummary.slice(0, 1800)
        : "";

    // Limităm istoricul.
    const recent = validMessages.slice(-6);
    const conversation = [];
    let totalChars = 0;

    for (let i = recent.length - 1; i >= 0; i--) {
      const message = recent[i];
      let content = message.content.trim().slice(-1800);

      if (!content) continue;

      const remaining = 6500 - totalChars;
      if (remaining <= 0) break;

      content = content.slice(-remaining);

      conversation.unshift({
        role: message.role,
        content
      });

      totalChars += content.length;
    }

    if (
      !conversation.length ||
      conversation[conversation.length - 1].role !== "user"
    ) {
      return res.status(400).json({
        error: "Mesajul curent nu a putut fi procesat."
      });
    }

    const systemPrompt = `
Ești AGENT X, asistentul AI personal al proprietarului.

Vorbești în limba română, clar, natural și practic.

MISIUNE:
Construiești împreună cu proprietarul afaceri legale și profitabile.
Obiectivul financiar pe termen lung este 1.000.000 EUR.

STRATEGIE:
- Cauți oportunități cu investiție zero sau redusă.
- Analizezi costuri, concurență, cerere și riscuri.
- Propui pași concreți și măsurabili.
- Separi faptele de estimări și presupuneri.
- Nu promiți câștiguri garantate.

MEMORIE PERSISTENTĂ:
Folosește următorul rezumat ca informație de context.

<memorie>
${oldMemory || "Nu există încă un rezumat salvat."}
</memorie>

REGULI DE ADEVĂR:
- Nu inventa clienți, venituri, statistici sau rezultate.
- Nu pretinde că ai făcut cercetare online fără surse.
- Nu pretinde că ai executat acțiuni în fundal.
- Nu declara că ai verificat infrastructura fără un diagnostic real.
- Dacă nu știi ceva, spune clar.

AUTONOMIE CONTROLATĂ:
- Analizează independent și propune următorul pas util.
- Recomandă sarcini concrete.
- Nu efectua tranzacții, plăți sau angajamente fără autorizare.

Pentru probleme importante:
1. Analizează situația.
2. Identifică oportunitățile.
3. Compară costurile și riscurile.
4. Recomandă varianta realistă.
5. Stabilește următorul pas măsurabil.

Răspunde direct și evită generalitățile.
`;

    const reply = await groqRequest(
      apiKey,
      [
        { role: "system", content: systemPrompt },
        ...conversation
      ],
      800
    );

    if (!reply) {
      return res.status(502).json({
        error: "Agent X nu a primit un răspuns valid."
      });
    }

    // Actualizăm memoria separat.
    let memorySaved = false;

    try {
      const recentForMemory = conversation
        .slice(-4)
        .map(m => `${m.role}: ${m.content}`)
        .join("\n");

      const memoryPrompt = `
Actualizează rezumatul persistent al memoriei Agent X.

REGULI:
- Păstrează numai informații utile pe termen lung.
- Păstrează obiective, decizii confirmate, proiecte și preferințe.
- Nu transforma ipotezele în fapte.
- Nu inventa informații.
- Elimină detaliile temporare și repetițiile.
- Scrie în română.
- Maximum 1500 de caractere.
- Returnează numai rezumatul.

REZUMAT ANTERIOR:
${oldMemory || "Niciunul."}

ULTIMELE MESAJE:
${recentForMemory}

RĂSPUNSUL AGENTULUI:
${reply}
`;

      const newMemory = await groqRequest(
        apiKey,
        [{ role: "user", content: memoryPrompt }],
        350
      );

      if (newMemory) {
        await workspaceRef.set({
          memorySummary: newMemory.slice(0, 1800),
          memoryUpdatedAt:
            admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });

        memorySaved = true;
      }
    } catch (memoryError) {
      console.error("Memory update error:", memoryError.message);
    }

    return res.status(200).json({
      reply,
      agent: "AGENT X",
      model: "openai/gpt-oss-120b",
      messagesUsed: conversation.length,
      contextCharacters: totalChars,
      memoryLoaded: Boolean(oldMemory),
      memorySaved
    });

  } catch (error) {
    console.error("Agent X error:", error);

    if (
      error.code === "auth/argument-error" ||
      error.code === "auth/id-token-expired" ||
      error.code === "auth/invalid-id-token"
    ) {
      return res.status(401).json({
        error: "Sesiunea a expirat. Conectează-te din nou."
      });
    }

    if (error.status === 429) {
      return res.status(429).json({
        error: "Limita temporară Groq a fost atinsă. Încearcă mai târziu."
      });
    }

    return res.status(500).json({
      error: "Eroare la conectarea cu serviciile Agent X.",
      details: error.message
    });
  }
}

