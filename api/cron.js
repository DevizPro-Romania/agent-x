
import admin from "firebase-admin";

// ==========================================
// 1. FIREBASE ADMIN
// ==========================================

function getFirebaseAdmin() {
  if (admin.apps.length) return admin.app();

  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;

  if (!raw) {
    throw new Error("Lipsește FIREBASE_SERVICE_ACCOUNT.");
  }

  const serviceAccount = JSON.parse(raw);

  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
  });

  return admin.app();
}

// ==========================================
// 2. GROQ
// ==========================================

async function askGroq(apiKey, prompt) {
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
        messages: [
          {
            role: "system",
            content: `
Ești AGENT X, manager AI pentru dezvoltarea unei afaceri.
Vorbești în limba română.
Analizezi obiectivele și propui pași concreți.
Nu inventezi clienți, venituri, statistici sau rezultate.
Nu pretinzi că ai executat acțiuni externe.
Nu recomanzi cheltuieli fără justificare.
Separi faptele de estimări.
Raportul trebuie să fie practic, clar și concis.
`
          },
          {
            role: "user",
            content: prompt
          }
        ],
        max_completion_tokens: 2500,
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
    throw new Error("Groq a returnat un răspuns invalid.");
  }

  if (!response.ok) {
    throw new Error(data.error?.message || "Eroare Groq.");
  }

  const result = data.choices?.[0]?.message?.content?.trim();

  if (!result) {
    throw new Error("Groq nu a returnat un raport.");
  }

  return result;
}

// ==========================================
// 3. RAPORT ZILNIC
// ==========================================

async function runDailyAgent(app, uid, apiKey) {
  const db = app.firestore();

  const workspaceRef = db
    .collection("agent_x_users")
    .doc(uid)
    .collection("private")
    .doc("workspace");

  const now = new Date();
  const dateKey = now.toISOString().slice(0, 10);

  const runRef = workspaceRef
    .collection("automation_runs")
    .doc(dateKey);

  // Evităm rularea repetată în aceeași zi.

  const alreadyRunning = await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(runRef);

    if (
      snapshot.exists &&
      ["running", "completed"].includes(snapshot.data().status)
    ) {
      return true;
    }

    transaction.set(runRef, {
      status: "running",
      startedAt: admin.firestore.FieldValue.serverTimestamp(),
      date: dateKey
    });

    return false;
  });

  if (alreadyRunning) {
    return {
      uid,
      status: "skipped",
      reason: "Raportul zilei există deja sau este în curs."
    };
  }

  try {
    const workspaceSnapshot = await workspaceRef.get();

    const workspace = workspaceSnapshot.exists
      ? workspaceSnapshot.data()
      : {};

    const goalsSnapshot = await workspaceRef
      .collection("goals")
      .where("status", "==", "active")
      .limit(50)
      .get();

    const goals = goalsSnapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data()
    }));

    const goalsText = goals.length
      ? goals.map(goal =>
          `- ${goal.title} | Progres: ${goal.progress || 0}% | Note: ${goal.notes || "Fără note"}`
        ).join("\n")
      : "Nu există obiective active.";

    const memory =
      typeof workspace.memorySummary === "string"
        ? workspace.memorySummary.slice(0, 1800)
        : "Nu există memorie salvată.";

    const prompt = `
Generează RAPORTUL ZILNIC AGENT X.

Data: ${dateKey}

MEMORIE:
${memory}

OBIECTIVE ACTIVE:
${goalsText}

Analizează situația și livrează:

1. Situația obiectivelor.
2. Care este cea mai importantă prioritate.
3. Maximum 3 acțiuni concrete pentru următoarea zi.
4. Ce informații sau resurse lipsesc.
5. Riscuri și blocaje.
6. O recomandare realistă pentru dezvoltarea afacerii.

Nu pretinde că ai căutat pe internet sau că ai contactat clienți.
Nu inventa rezultate și nu efectua acțiuni externe.
Dacă lipsesc informații, spune clar acest lucru.
`;

    const report = await askGroq(apiKey, prompt);

    await workspaceRef
      .collection("daily_reports")
      .doc(dateKey)
      .set({
        date: dateKey,
        report,
        goalsCount: goals.length,
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      });

    await workspaceRef
      .collection("activity_log")
      .add({
        type: "automatic_daily_report",
        date: dateKey,
        goalsCount: goals.length,
        result: report.slice(0, 1800),
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      });

    await runRef.set({
      status: "completed",
      date: dateKey,
      goalsCount: goals.length,
      completedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });

    return {
      uid,
      status: "completed",
      date: dateKey,
      goalsCount: goals.length
    };

  } catch (error) {
    await runRef.set({
      status: "failed",
      error: error.message,
      failedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });

    throw error;
  }
}

// ==========================================
// 4. ENDPOINT CRON
// ==========================================

export default async function handler(req, res) {
  if (req.method !== "GET") {
    return res.status(405).json({
      error: "Metodă neacceptată."
    });
  }

  const secret = process.env.CRON_SECRET;

  if (
    !secret ||
    req.headers.authorization !== `Bearer ${secret}`
  ) {
    return res.status(401).json({
      error: "Acces neautorizat."
    });
  }

  const apiKey = process.env.GROQ_API_KEY;
  const uid = process.env.AGENT_X_OWNER_UID;

  if (!apiKey || !uid) {
    return res.status(500).json({
      error: "Lipsesc GROQ_API_KEY sau AGENT_X_OWNER_UID."
    });
  }

  try {
    const app = getFirebaseAdmin();

    const result = await runDailyAgent(app, uid, apiKey);

    return res.status(200).json({
      ok: true,
      agent: "AGENT X",
      task: "daily_report",
      result
    });

  } catch (error) {
    console.error("AGENT X CRON ERROR:", error);

    return res.status(500).json({
      ok: false,
      error: "Automatizarea nu a putut fi executată.",
      details: error.message
    });
  }
}
