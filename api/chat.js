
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
  } catch (error) {
    console.error("FIREBASE JSON ERROR:", error.message);
    console.error("VALUE START:", JSON.stringify(raw.slice(0, 40)));
    console.error("VALUE END:", JSON.stringify(raw.slice(-40)));

    throw new Error(
      "FIREBASE_SERVICE_ACCOUNT nu este JSON valid."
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
        max_completion_tokens: Math.max(maxTokens, 1200),
        temperature: 0.4
      })
    }
  );

  const data = await response.json();

  console.log("GROQ STATUS:", response.status);

  if (!response.ok) {
    const error = new Error(
      data.error?.message || "Eroare Groq API."
    );
    error.status = response.status;
    throw error;
  }

  const result = data.choices?.[0]?.message?.content?.trim();

  if (!result) {
    console.error("GROQ EMPTY RESPONSE:", JSON.stringify(data));
    throw new Error("Groq nu a returnat text.");
  }

  return result;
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
      message: snapshot.exists
        ? "Firestore accesibil. Workspace existent."
        : "Firestore accesibil. Workspace nou."
    };
  } catch (error) {
    checks.firestore = {
      ok: false,
      message: error.message
    };
  }

  try {
    const result = await groqRequest(
      apiKey,
      [{ role: "user", content: "Răspunde exact cu GROQ_OK." }],
      30
    );

    checks.groq = {
      ok: Boolean(result),
      message: "Groq API a răspuns."
    };
  } catch (error) {
    checks.groq = {
      ok: false,
      message: error.message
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
      ? "Toate verificările au trecut."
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
      error: "GROQ_API_KEY nu este configurată."
    });
  }

  try {
    const authorization = req.headers.authorization || "";

    const token = authorization.startsWith("Bearer ")
      ? authorization.slice(7)
      : "";

    if (!token) {
      return res.status(401).json({
        error: "Trebuie să fii conectat la Agent X."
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

    if (isDiagnosticRequest(lastMessage)) {
      const report = await runDiagnostics(app, uid, apiKey);

      return res.status(200).json({
        reply: diagnosticReply(report),
        agent: "AGENT X",
        diagnostic: report
      });
    }

    const workspaceSnapshot = await workspaceRef.get();

    const workspace = workspaceSnapshot.exists
      ? workspaceSnapshot.data()
      : {};

    const oldMemory =
      typeof workspace.memorySummary === "string"
        ? workspace.memorySummary.slice(0, 1800)
        : "";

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

Vorbești în limba română, clar și practic.

MISIUNE:
Construiești afaceri legale și profitabile împreună cu proprietarul.
Obiectiv financiar pe termen lung: 1.000.000 EUR.

STRATEGIE:
- Cauți oportunități cu investiție zero sau redusă.
- Analizezi costuri, concurență, cerere și riscuri.
- Propui pași concreți și măsurabili.
- Nu promiți câștiguri garantate.

MEMORIE PERSISTENTĂ:
<memorie>
${oldMemory || "Nu există încă memorie salvată."}
</memorie>

REGULI:
- Nu inventa venituri, clienți sau rezultate.
- Nu pretinde că ai executat acțiuni fără confirmare.
- Nu pretinde că ai verificat infrastructura fără diagnostic.
- Nu efectua tranzacții sau plăți fără autorizare.
- Separă faptele de estimări.

Răspunde direct și în română.
`;

    const reply = await groqRequest(
      apiKey,
      [
        { role: "system", content: systemPrompt },
        ...conversation
      ],
      800
    );

    let memorySaved = false;

    try {
      const recentForMemory = conversation
        .slice(-4)
        .map(m => `${m.role}: ${m.content}`)
        .join("\n");

      const memoryPrompt = `
Actualizează memoria persistentă Agent X.

Păstrează obiectivele, proiectele, deciziile confirmate și preferințele.
Nu inventa informații.
Elimină detaliile temporare și repetițiile.
Maximum 1500 de caractere.
Returnează numai rezumatul.

MEMORIE ANTERIOARĂ:
${oldMemory || "Niciuna."}

CONVERSAȚIE:
${recentForMemory}

RĂSPUNS:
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
        error: "Limita temporară Groq a fost atinsă."
      });
    }

    return res.status(500).json({
      error: "Eroare la serviciile Agent X.",
      details: error.message
    });
  }
}
