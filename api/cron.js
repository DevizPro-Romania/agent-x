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
// 2. GROQ - PLANIFICARE AI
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

Vorbești exclusiv în limba română.
Analizezi obiectivele și creezi sarcini concrete.
Nu inventezi clienți, venituri, statistici sau rezultate.
Nu pretinzi că ai executat acțiuni externe.
Nu recomanzi cheltuieli fără justificare.
Separi faptele de estimări.

Răspunzi exclusiv cu un obiect JSON valid.
Nu folosești Markdown sau blocuri de cod.
Structura obligatorie:

{
  "report": "Raportul zilnic complet în limba română",
  "tasks": [
    {
      "title": "Titlul sarcinii",
      "description": "Ce trebuie făcut concret",
      "objective": "Obiectivul asociat",
      "priority": "high",
      "expectedResult": "Rezultatul așteptat"
    }
  ]
}

Generează maximum 3 sarcini.
Prioritatea poate fi high, medium sau low.
Nu inventa resurse disponibile.
Sarcinile trebuie să fie realiste și să nu presupună
că ai acces la conturi sau servicii neconectate.
`
          },
          {
            role: "user",
            content: prompt
          }
        ],
        max_completion_tokens: 4000,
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
    throw new Error("Răspuns invalid primit de la Groq.");
  }

  if (!response.ok) {
    throw new Error(data.error?.message || "Eroare Groq.");
  }

  const content = data.choices?.[0]?.message?.content?.trim();

  if (!content) {
    throw new Error("Groq nu a returnat un plan.");
  }

  let result;

  try {
    result = JSON.parse(content);
  } catch {
    const start = content.indexOf("{");
    const end = content.lastIndexOf("}");

    if (start === -1 || end <= start) {
      throw new Error("AI nu a returnat JSON valid.");
    }

    result = JSON.parse(content.slice(start, end + 1));
  }

  if (
    typeof result.report !== "string" ||
    !Array.isArray(result.tasks)
  ) {
    throw new Error("Structura planului AI este invalidă.");
  }

  return result;
}

// ==========================================
// 3. VALIDARE SARCINI
// ==========================================

function validateTasks(tasks) {
  return tasks.slice(0, 3).map((task, index) => {
    const priorities = ["high", "medium", "low"];

    const title = String(task.title || "").trim();
    const description = String(task.description || "").trim();

    if (!title || !description) {
      throw new Error(
        `Sarcina ${index + 1} nu are titlu sau descriere.`
      );
    }

    const priority = priorities.includes(task.priority)
      ? task.priority
      : "medium";

    return {
      title: title.slice(0, 200),
      description: description.slice(0, 1500),
      objective: String(task.objective || "").slice(0, 500),
      priority,
      expectedResult: String(
        task.expectedResult || ""
      ).slice(0, 1000)
    };
  });
}

// ==========================================
// 4. AGENT ZILNIC
// ==========================================

async function runDailyAgent(app, uid, apiKey) {
  const db = app.firestore();

  const workspaceRef = db
    .collection("agent_x_users")
    .doc(uid)
    .collection("private")
    .doc("workspace");

  const dateKey = new Date().toISOString().slice(0, 10);

  const runRef = workspaceRef
    .collection("automation_runs")
    .doc(dateKey);

  // Protecție împotriva rulărilor duplicate.

  const alreadyRunning = await db.runTransaction(
    async transaction => {
      const snapshot = await transaction.get(runRef);

      if (
        snapshot.exists &&
        ["running", "completed"].includes(
          snapshot.data().status
        )
      ) {
        return true;
      }

      transaction.set(runRef, {
        status: "running",
        startedAt: admin.firestore.FieldValue.serverTimestamp(),
        date: dateKey
      });

      return false;
    }
  );

  if (alreadyRunning) {
    return {
      uid,
      status: "skipped",
      reason: "Automatizarea zilei există deja."
    };
  }

  try {
    // Citim memoria.

    const workspaceSnapshot = await workspaceRef.get();

    const workspace = workspaceSnapshot.exists
      ? workspaceSnapshot.data()
      : {};

    const memory =
      typeof workspace.memorySummary === "string"
        ? workspace.memorySummary.slice(0, 1800)
        : "Nu există memorie salvată.";

    // Citim obiectivele active.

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

    // Citim sarcinile încă neterminate.

    const pendingSnapshot = await workspaceRef
      .collection("agent_tasks")
      .where("status", "in", ["planned", "in_progress"])
      .limit(30)
      .get();

    const pendingTasks = pendingSnapshot.docs.map(doc => ({
      id: doc.id,
      title: doc.data().title,
      status: doc.data().status,
      priority: doc.data().priority
    }));

    const pendingText = pendingTasks.length
      ? pendingTasks.map(task =>
          `- ${task.title} | Stare: ${task.status} | Prioritate: ${task.priority}`
        ).join("\n")
      : "Nu există sarcini în așteptare.";

    // Construim cererea pentru AI.

    const prompt = `
Data: ${dateKey}

MEMORIA AGENTULUI:
${memory}

OBIECTIVE ACTIVE:
${goalsText}

SARCINI NETERMІNATE:
${pendingText}

MISIUNE:

1. Analizează obiectivele și memoria.
2. Verifică sarcinile încă neterminate.
3. Nu crea duplicate inutile.
4. Generează un raport zilnic realist.
5. Creează maximum 3 sarcini noi, concrete și prioritizate.
6. Dacă nu există o sarcină nouă justificată, returnează tasks: [].
7. Nu considera o sarcină terminată doar pentru că ai recomandat-o.
8. Nu pretinde că ai contactat clienți, ai căutat pe internet
   sau ai efectuat plăți.

Raportul trebuie să includă:
- Situația obiectivelor.
- Prioritatea principală.
- Acțiunile recomandate.
- Resursele lipsă.
- Riscurile.
- Recomandarea pentru dezvoltarea afacerii.

Returnează JSON-ul cerut.
`;

    const aiResult = await askGroq(apiKey, prompt);

    const tasks = validateTasks(aiResult.tasks);

    // Salvăm raportul zilnic.

    await workspaceRef
      .collection("daily_reports")
      .doc(dateKey)
      .set({
        date: dateKey,
        report: aiResult.report,
        goalsCount: goals.length,
        tasksCreated: tasks.length,
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      });

    // Salvăm sarcinile separat, în cloud.

    const batch = db.batch();

    tasks.forEach((task, index) => {
      const taskRef = workspaceRef
        .collection("agent_tasks")
        .doc(`${dateKey}_${index + 1}`);

      batch.set(taskRef, {
        ...task,
        status: "planned",
        source: "daily_agent",
        date: dateKey,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      });
    });

    await batch.commit();

    // Jurnal de activitate.

    await workspaceRef
      .collection("activity_log")
      .add({
        type: "automatic_daily_execution_plan",
        date: dateKey,
        goalsCount: goals.length,
        tasksCreated: tasks.length,
        pendingTasksCount: pendingTasks.length,
        result: aiResult.report.slice(0, 1800),
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      });

    // Confirmăm finalizarea ciclului.

    await runRef.set({
      status: "completed",
      date: dateKey,
      goalsCount: goals.length,
      tasksCreated: tasks.length,
      completedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });

    return {
      uid,
      status: "completed",
      date: dateKey,
      goalsCount: goals.length,
      tasksCreated: tasks.length,
      pendingTasksCount: pendingTasks.length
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
// 5. ENDPOINT CRON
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
      task: "daily_execution_planner",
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
